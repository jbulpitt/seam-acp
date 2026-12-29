import type Database from "better-sqlite3";
import type { SubmissionEvidence } from "../../agents/submission-evidence.js";
import type { RemoteRecoveryBinding, RemoteRecoveryResult } from "@seam/adapters";
import { reportBatchPrompt, type DispatchResult, type DispatchSpec } from "./types.js";
import type { TurnStatusSnapshot } from "../status-panel.js";
import { compareExecutionIdentity, executionIdentity, onlySelectionChanged, parseExecutionIdentity, type IdentityComparison } from "./execution-identity.js";
import { deliveryChunkNonce, deliveryNonce, type DurableDeliveryPayload } from "./delivery-proof.js";
import { isProcessOwner, processOwner, provenDead, type ProcessOwner } from "./process-owner.js";
import { isAwaitingReauth, REAUTH_WAITING_PREFIX, REAUTH_CHECKING_TEXT, REAUTH_COMPLETED_PREFIX, REAUTH_COMPLETED_TEXT, REAUTH_PROVEN_REPLY_TEXT } from "./recovery-story.js";

export interface ReplyAudio {
  requestKey: string;
  acpSessionId: string;
  state: "preparing" | "prepared" | "failed" | "delivered";
  file?: { dataBase64: string; filename: string; mimeType: string };
  error?: string;
  messageId?: string;
}

/**
 * The truthful terminal reason for a completion whose onward delivery was
 * INTENTIONALLY skipped, or `null` when delivery is still owed (#419).
 *
 * Matches completionRoute's intentional no-delivery cases, not transport proof.
 */
export function suppressedOnwardDeliveryReason(
  outcome: Pick<DispatchResult, "suppressedOnward" | "inlinedReportBack" | "reportBack" | "returnTo" | "chainId"> & Partial<Pick<DispatchResult, "target" | "targetPlatform" | "returnToPlatform">>
): string | null {
  if (outcome.inlinedReportBack) {
    return "onward delivery suppressed: report-back was inlined onto the card; transport never started";
  }
  if (outcome.suppressedOnward) {
    return "onward delivery suppressed: completion superseded before transport started";
  }
  if (!outcome.chainId && outcome.reportBack === false) {
    return "onward delivery suppressed: reportBack=false; transport never started";
  }
  if (!outcome.chainId && outcome.returnTo && outcome.returnTo === outcome.target && outcome.returnToPlatform === outcome.targetPlatform) {
    return "onward delivery suppressed: output is already in the worker thread; transport never started";
  }
  return null;
}

function recordedOwner(raw: string | undefined): ProcessOwner | null {
  try {
    const value: unknown = raw ? JSON.parse(raw) : null;
    return isProcessOwner(value) ? value : null;
  } catch { return null; }
}

export const inboundAttemptId = (messageId: string): string => `inbound-${messageId}`;

/**
 * An active claim never reached session/prompt, and a later attempt on the
 * same target has since completed. Nothing was sent (#559). Not the
 * prompted-block reason: that one is a prompt that already started.
 */
export const UNSTARTED_SUPERSEDED_REASON =
  "settled without prompting: a later attempt on this target completed";

/** Stored cancel reason when a person's newer message takes a turn's place; its card reads Interrupted. */
export const REPLACED_BY_NEWER_MESSAGE_REASON = "replaced by a newer message";

/** Terminal cancellation chosen by the operator action that replaced the ACP
 * conversation. It records why recovery is no longer owed without claiming
 * that any output was delivered. */
export const OPERATOR_SESSION_REPLACED_REASON =
  "cancelled because an operator replaced the bound ACP session";

/** A bound migrate_self has switched, so it runs as its migration target, not as claimed.
 * `effort` covers a target that names none. */
export function runningIdentity(a: TurnAttempt, effort?: string): string {
  const moved = a.acpSessionId ? a.spec.migration : undefined;
  const claimed = moved && parseExecutionIdentity(a.identity);
  if (!moved || !claimed) return a.identity;
  return executionIdentity({ ...claimed, agent: moved.agent, model: moved.model,
    effort: (!moved.inheritSelection && moved.effort) || effort });
}

/** A sign-in click asks for this turn now, so it runs with the folder, model and
 * effort saved since. Its conversation can't follow to another agent or host. */
export function signInClickAccepts(a: Pick<TurnAttempt, "stalledReason">, drift: IdentityComparison): boolean {
  return a.stalledReason === REAUTH_COMPLETED_TEXT
    && (drift.match || ["cwd", "model", "effort"].includes(drift.field));
}

export interface SettledUnstartedAttempt {
  target: string;
  settledId: string;
  laterId: string;
}

export const UNSETTLED_COMPLETION_MAX_AGE_MS = 60 * 60 * 1000;

/** A logical dispatch has many process attempts, but only one terminal winner.
 * This is ownership metadata for the existing queue, not a second queue/outbox.
 * Specs/outcomes are private: never log this row or expose it in diagnostics.
 */
export interface TurnAttempt {
  id: string;
  generation: number;
  ownerBoot: string;
  state: "pending" | "active" | "suspended" | "completed" | "cancelled";
  identity: string;
  spec: DispatchSpec;
  acpSessionId: string | null;
  promptStarted: boolean;
  outcome: DispatchResult | null;
  runtimeOwner: ProcessOwner | null;
  /** Absent means unobserved (including old adapters), never proof of health. */
  stdoutFallback?: { count: number; reasons: Record<string, number>; lastUtc: string };
  submissions?: Array<SubmissionEvidence & { generation: number }>;
  remoteRecovery?: RemoteRecoveryBinding & { generation: number };
  automaticReauthProof?: string | null;
  providerIdentity: string | null;
  source: "dispatch" | "inbound" | "schedule";
  /** The one Discord status card owned by this logical attempt. It survives
   * generation changes so restart recovery edits the admission artifact
   * instead of posting a second card. */
  statusCard: { channelId: string; messageId: string } | null;
  statusCardState?: { status: TurnStatusSnapshot; gifMessageId?: string } | null;
  deliveryDone: boolean;
  deliveryProtocol: boolean;
  deliveryNonce: string | null;
  deliveryChannel: string | null;
  deliveryPayload: DurableDeliveryPayload | null;
  replyAudio?: ReplyAudio;
  deliveryStartedUtc: string | null;
  deliveryAbandonedReason: string | null;
  deliveryUncertainReason: string | null;
  updatedUtc: string;
  /** Durable evidence of a retained attempt. Safe recorded-session continuation
   * may reclaim it automatically; only a recorded new prompt submission clears
   * this evidence. Unresolved safety failures remain quarantined. */
  stalledUtc: string | null;
  stalledReason: string | null;
  resumeLookupFailure?: { firstFailedUtc: string; cause: string; reason: string | null; waiting: boolean };
  stallNoticeUtc: string | null;
  /** Reason paired with the last delivered notice. Unlike the active stall
   * reason, this survives a reclaim so an identical boot refusal deduplicates. */
  stallNoticeReason: string | null;
}

/**
 * Why a refusal happened, in the only three flavours that exist (#333).
 *
 * These are not severities. They are different EVENTS that happened to share
 * one exception type, and collapsing them is what made every restart look like
 * it stranded work:
 *
 * - `shutdown`   — this process is going down. The next boot picks the work up.
 *                  Nothing is wrong and nothing is owed to an operator.
 * - `superseded` — somebody else owns this work now: a newer generation, the
 *                  winning writer of the outcome row, a live previous owner, or
 *                  a fenced channel queue. The work is still being done, just
 *                  not here. Also nothing is owed to an operator.
 * - `retryable`  — boot recovery failed before prompt submission in a way that
 *                  may clear without operator action. The watcher retries this
 *                  exact recorded session with a bounded backoff.
 * - `defect`     — a resume cannot safely proceed and no other actor is going
 *                  to finish it. This is the ONLY class that deserves a durable
 *                  quarantine and a human-facing notice.
 */
export type SuspensionClass = "shutdown" | "superseded" | "retryable" | "defect";

export interface StreamHandoff {
  from: number;
  fences: { after: number; key: string }[];
  submissionId?: string;
  text?: string;
  /** Chunks of `text` that Seam wrote for resource links. */
  links?: string[];
  /** Last output frame behind `text`. */
  seq?: number | null;
}

// A turn started before the handoff existed has none yet.
const STREAM_HANDOFF = `COALESCE(stream_handoff_json, '{"from":0,"fences":[]}')`;

/** Every recorded send is proven unsent, so a resume must send the original. */
const NEVER_SENT = `json_array_length(runtime_json, '$.submissions') > 0
  AND json_extract(runtime_json, '$.remoteRecovery') IS NULL
  AND json_extract(runtime_json, '$.stdoutFallback') IS NULL
  AND (generation <= 1 OR EXISTS (SELECT 1 FROM json_each(runtime_json, '$.submissions')
    WHERE json_extract(value, '$.generation') < turn_attempts.generation OR json_extract(value, '$.original')))
  AND NOT EXISTS (SELECT 1 FROM json_each(runtime_json, '$.submissions')
    WHERE json_extract(value, '$.outcome') IS NOT 'not_sent' OR json_extract(value, '$.outputGap'))`;

/** Not a worker failure. Callers must retain the logical job and emit nothing
 * onward. Also fences obsolete callbacks after a replacement/cancel winner. */
export class DispatchSuspendedError extends Error {
  /**
   * Private so a silent refusal cannot be constructed at all (#333).
   *
   * Before this, 60 of 65 throw sites passed no reason, every one of them
   * surfaced as the same "stalled after restart" notice, and the distribution
   * of what actually fires was unmeasurable. `reason` and `suspension` are
   * therefore mandatory, and the only way in is one of the factories
   * below — which forces the author to name the class at the throw site, where
   * the condition is still in view. Deleting the `private` here re-opens the
   * silent path and nothing else would catch it.
   */
  private constructor(
    readonly dispatchId: string,
    /** WHY, in operator terms — e.g. "thread switched from codex to claude". */
    readonly reason: string,
    readonly suspension: SuspensionClass,
    cause?: unknown,
  ) {
    super(suspension === "defect" ? reason : "dispatch attempt no longer owns execution",
      cause === undefined ? undefined : { cause });
    this.name = "DispatchSuspendedError";
    if (!reason.trim()) throw new Error("DispatchSuspendedError requires a non-empty reason");
  }

  /** This process is shutting down; the next boot owns the work. */
  static shutdown(dispatchId: string, reason: string): DispatchSuspendedError {
    return new DispatchSuspendedError(dispatchId, reason, "shutdown");
  }

  /** Another owner/generation/fence has the work. It is not lost. */
  static superseded(dispatchId: string, reason: string): DispatchSuspendedError {
    return new DispatchSuspendedError(dispatchId, reason, "superseded");
  }

  /** Boot recovery failed before any prompt, and may be tried again safely. */
  static retryable(dispatchId: string, reason: string, cause?: unknown): DispatchSuspendedError {
    return new DispatchSuspendedError(dispatchId, reason, "retryable", cause);
  }

  /** A resume cannot safely proceed and nobody else will finish it. */
  static defect(dispatchId: string, reason: string, cause?: unknown): DispatchSuspendedError {
    return new DispatchSuspendedError(dispatchId, reason, "defect", cause);
  }

  /**
   * Re-raise an inner refusal without flattening it.
   *
   * Thirteen sites wrapped a store write in `catch { throw new
   * DispatchSuspendedError(spec.id) }`. Every one of those writes
   * (`bind`/`startPrompt`/`bindRuntime`/`complete`) already throws a CLASSIFIED
   * refusal, so the catch was discarding the one piece of information worth
   * keeping. Anything else coming out of a store write is a real fault, and a
   * real fault during a resume is a defect.
   */
  static from(err: unknown, dispatchId: string, context: string): DispatchSuspendedError {
    if (err instanceof DispatchSuspendedError) return err;
    const detail = err instanceof Error ? err.message : String(err);
    return DispatchSuspendedError.defect(dispatchId, `${context}: ${detail}`);
  }
}

interface TurnAttemptRow {
  id: string; generation: number; owner_boot: string; state: TurnAttempt["state"];
  identity: string; spec_json: string; acp_session_id: string | null;
  prompt_started: number; outcome_json: string | null; runtime_json: string | null; provider_identity: string | null;
  source: TurnAttempt["source"]; delivery_done: number; delivery_protocol: number; updated_utc: string;
  delivery_nonce: string | null; delivery_channel: string | null;
  delivery_payload_json: string | null; delivery_started_utc: string | null;
  delivery_abandoned_reason: string | null; delivery_uncertain_reason: string | null;
  stalled_utc: string | null; stalled_reason: string | null;
  stall_notice_utc: string | null; stall_notice_reason: string | null;
  status_card_channel: string | null; status_card_message: string | null; status_card_state_json: string | null;
  reply_audio_json: string | null; automatic_reauth_proof: string | null;
  resume_lookup_json: string | null;
}

/** What a `/seam workflows` row needs from a finished turn. */
export type CompletedWorkflowAttempt = Pick<TurnAttempt, "id" | "source" | "acpSessionId" | "updatedUtc"
  | "deliveryDone" | "deliveryChannel" | "deliveryAbandonedReason" | "deliveryUncertainReason">
  & { spec: Pick<DispatchSpec, "target" | "correlationId"> };

type Settlement = { leaveOfflineReply: true };

export class TurnAttemptStore {
  /** Per claim not yet running, the attempts settled since it was last known not superseded. */
  private readonly settledSinceClaim = new Map<string, Set<string>>();
  private readonly settledListeners = new Set<(id: string, settlement?: Settlement) => void>();
  onSettled(listener: (id: string, settlement?: Settlement) => void): () => void {
    this.settledListeners.add(listener);
    return () => { this.settledListeners.delete(listener); };
  }
  private settled(id: string, changed: boolean, settlement?: Settlement): boolean {
    if (changed) {
      for (const since of this.settledSinceClaim.values()) since.add(id);
      for (const listener of this.settledListeners) {
        if (settlement) listener(id, settlement);
        else listener(id);
      }
    }
    return changed;
  }
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS turn_attempts (
      id TEXT PRIMARY KEY, generation INTEGER NOT NULL, owner_boot TEXT NOT NULL,
      state TEXT NOT NULL, identity TEXT NOT NULL, spec_json TEXT NOT NULL,
      acp_session_id TEXT, prompt_started INTEGER NOT NULL DEFAULT 0,
      outcome_json TEXT, runtime_json TEXT, provider_identity TEXT, updated_utc TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS idx_turn_attempt_owner ON turn_attempts(owner_boot, state);
    -- #302: attempts are many-to-one with sessions (two of the five stalls on
    -- 2026-09-10 shared 624a55a4), so "which work belongs to this session" was
    -- a table scan.
    CREATE INDEX IF NOT EXISTS idx_turn_attempt_acp_session ON turn_attempts(acp_session_id);
    CREATE TABLE IF NOT EXISTS turn_attempt_owners (id TEXT PRIMARY KEY, process_json TEXT NOT NULL);
    -- Which turn a process last served and what it was started with, once its link was released (#1302).
    CREATE TABLE IF NOT EXISTS released_slots (location TEXT NOT NULL, slot INTEGER NOT NULL,
      acp_session_id TEXT NOT NULL, attempt_id TEXT NOT NULL, identity TEXT,
      PRIMARY KEY (location, slot, acp_session_id));`);
    for (const ddl of [
      "ALTER TABLE turn_attempts ADD COLUMN source TEXT NOT NULL DEFAULT 'dispatch'",
      "ALTER TABLE turn_attempts ADD COLUMN delivery_done INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE turn_attempts ADD COLUMN delivery_protocol INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE turn_attempts ADD COLUMN delivery_nonce TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN delivery_channel TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN delivery_payload_json TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN delivery_started_utc TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN delivery_abandoned_reason TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN delivery_uncertain_reason TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN stalled_utc TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN stalled_reason TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN stall_notice_utc TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN stall_notice_reason TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN status_card_channel TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN status_card_message TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN status_card_state_json TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN reply_audio_json TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN automatic_reauth_proof TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN resume_lookup_json TEXT",
      "ALTER TABLE turn_attempts ADD COLUMN stream_handoff_json TEXT",
      "ALTER TABLE released_slots ADD COLUMN identity TEXT",
    ]) {
      try { db.exec(ddl); } catch (err) {
        if (!(err instanceof Error) || !err.message.includes("duplicate column name")) throw err;
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_turn_attempt_state_id ON turn_attempts(state,id);
      CREATE INDEX IF NOT EXISTS idx_turn_attempt_unsettled ON turn_attempts(state,updated_utc,id)
      WHERE state='completed' AND delivery_done=0
        AND delivery_abandoned_reason IS NULL AND delivery_uncertain_reason IS NULL;`);
  }

  registerOwner(id: string): void {
    this.db.prepare("INSERT OR IGNORE INTO turn_attempt_owners VALUES (?,?)")
      .run(id, JSON.stringify(processOwner()));
  }

  /** Commit ingress before acknowledging its file. Existing execution always
   * wins over a duplicate producer's spec; no identity is invented at ingress. */
  admit(spec: DispatchSpec): TurnAttempt {
    this.db.prepare(`INSERT OR IGNORE INTO turn_attempts
      (id,generation,owner_boot,state,identity,spec_json,updated_utc,source,delivery_protocol)
      VALUES (?,0,'','pending','',?,?,'dispatch',1)`)
      .run(spec.id, JSON.stringify(spec), new Date().toISOString());
    return this.get(spec.id)!;
  }

  /** A non-provider callback/setup failure can settle an admitted job before
   * execution claims it. Never overwrite a provider-owned generation. */
  completePending(id: string, outcome: DispatchResult): boolean {
    return this.settled(id, this.db.prepare(`UPDATE turn_attempts SET state='completed', outcome_json=?,
      delivery_abandoned_reason=COALESCE(delivery_abandoned_reason, ?), updated_utc=?
      WHERE id=? AND state='pending'`)
      .run(JSON.stringify(outcome), suppressedOnwardDeliveryReason(outcome), new Date().toISOString(), id).changes === 1);
  }

  /** Put waiting report-backs into the leader's turn. One transaction, so after
   *  a crash either the leader carries their prompts or each still runs alone. */
  batchReports(leaderId: string, memberIds: readonly string[]): TurnAttempt | null {
    return this.db.transaction(() => {
      const leader = this.get(leaderId);
      if (leader?.state !== "pending" || leader.spec.reportBatch) return null;
      const members = memberIds.map(id => this.get(id))
        .filter((a): a is TurnAttempt => a?.state === "pending" && !a.spec.batchedInto);
      if (members.length === 0) return null;
      const write = this.db.prepare("UPDATE turn_attempts SET spec_json=?, updated_utc=? WHERE id=?");
      const now = new Date().toISOString();
      write.run(JSON.stringify({ ...leader.spec, reportBatch: members.map(a => a.id),
        prompt: reportBatchPrompt([leader, ...members].map(a => a.spec.prompt)) }), now, leaderId);
      for (const member of members) {
        write.run(JSON.stringify({ ...member.spec, batchedInto: leaderId }), now, member.id);
      }
      return this.get(leaderId);
    }).immediate();
  }

  /** Report-backs still waiting on the leader's turn. */
  batchedWith(leaderId: string): TurnAttempt[] {
    return this.readSelected(this.db.prepare(`SELECT id FROM turn_attempts
      WHERE state='pending' AND json_extract(spec_json, '$.batchedInto')=? ORDER BY id`)
      .all(leaderId) as { id: string }[]);
  }

  /** The leader never received the prompt: this report runs on its own again. */
  unbatch(id: string): void {
    this.db.prepare(`UPDATE turn_attempts SET spec_json=json_remove(spec_json, '$.batchedInto'), updated_utc=?
      WHERE id=? AND state='pending'`).run(new Date().toISOString(), id);
  }

  retireDeadOwners(): number {
    const owners = this.db.prepare("SELECT id,process_json FROM turn_attempt_owners").all() as { id: string; process_json: string }[];
    let n = 0;
    for (const owner of owners) {
      const p = recordedOwner(owner.process_json);
      if (p && provenDead(p)) n += this.suspendBoot(owner.id);
    }
    return n;
  }

  get(id: string): TurnAttempt | null {
    const row = this.db.prepare("SELECT * FROM turn_attempts WHERE id = ?").get(id) as TurnAttemptRow | undefined;
    return row ? this.decode(row) : null;
  }

  /** One operation's diagnostic input, without reading historical outcomes per target. */
  readQueueDiagnostics(onUnreadable: (id: string, err: unknown) => void): {
    nonterminal: TurnAttempt[]; unsettled: TurnAttempt[];
  } {
    const read = (sql: string): TurnAttempt[] => {
      const attempts: TurnAttempt[] = [];
      for (const row of this.db.prepare(sql).all() as TurnAttemptRow[]) {
        try { attempts.push(this.decode(row)); }
        catch (err) { onUnreadable(row.id, err); }
      }
      return attempts;
    };
    return {
      nonterminal: read(`SELECT * FROM turn_attempts
        WHERE state IN ('pending','active','suspended') ORDER BY state,id`),
      unsettled: read(`SELECT * FROM turn_attempts WHERE state='completed' AND delivery_done=0
        AND delivery_abandoned_reason IS NULL AND delivery_uncertain_reason IS NULL ORDER BY updated_utc,id`),
    };
  }

  private decode(row: TurnAttemptRow): TurnAttempt {
    const runtime = row?.runtime_json ? JSON.parse(row.runtime_json) : null;
    // Remote runtimes can have telemetry but no local process owner. Recognize
    // only that new exact shape; do not turn malformed legacy ownership into
    // permission to reclaim (provenDead must still reject unknown ownership).
    const evidenceOnly = runtime && typeof runtime === "object"
      && Object.keys(runtime).length > 0
      && Object.keys(runtime).every(key => key === "stdoutFallback" || key === "submissions" || key === "remoteRecovery");
    return {
      id: row.id, generation: row.generation, ownerBoot: row.owner_boot,
      state: row.state, identity: row.identity, spec: JSON.parse(row.spec_json),
      acpSessionId: row.acp_session_id, promptStarted: row.prompt_started === 1,
      outcome: row.outcome_json ? JSON.parse(row.outcome_json) : null,
      runtimeOwner: evidenceOnly ? null : runtime,
      stdoutFallback: runtime?.stdoutFallback,
      submissions: runtime?.submissions,
      remoteRecovery: runtime?.remoteRecovery,
      automaticReauthProof: row.automatic_reauth_proof ?? null,
      providerIdentity: row.provider_identity,
      source: row.source,
      statusCard: row.status_card_channel && row.status_card_message
        ? { channelId: row.status_card_channel, messageId: row.status_card_message }
        : null,
      statusCardState: row.status_card_state_json ? JSON.parse(row.status_card_state_json) : null,
      deliveryDone: row.delivery_done === 1,
      deliveryProtocol: row.delivery_protocol === 1,
      deliveryNonce: row.delivery_nonce,
      deliveryChannel: row.delivery_channel,
      deliveryPayload: row.delivery_payload_json ? JSON.parse(row.delivery_payload_json) : null,
      replyAudio: row.reply_audio_json ? JSON.parse(row.reply_audio_json) : undefined,
      deliveryStartedUtc: row.delivery_started_utc,
      deliveryAbandonedReason: row.delivery_abandoned_reason,
      deliveryUncertainReason: row.delivery_uncertain_reason,
      updatedUtc: row.updated_utc,
      stalledUtc: row.stalled_utc,
      stalledReason: row.stalled_reason,
      resumeLookupFailure: row.resume_lookup_json ? JSON.parse(row.resume_lookup_json) : undefined,
      stallNoticeUtc: row.stall_notice_utc,
      stallNoticeReason: row.stall_notice_reason,
    };
  }

  claim(spec: DispatchSpec, identity: string, ownerBoot: string, source: TurnAttempt["source"] = "dispatch", operatorResume = false,
    selectionMayChange = false): TurnAttempt {
    const claimed = this.db.transaction(() => {
      const old = this.get(spec.id);
      if (old?.state === "suspended" && isAwaitingReauth(old.stalledReason)) {
        throw DispatchSuspendedError.defect(spec.id, old.stalledReason);
      }
      if (old && old.generation === 0 && (old.state === "pending" || old.state === "suspended") && old.source === source) {
        this.db.prepare(`UPDATE turn_attempts SET generation=1, owner_boot=?, state='active',
          identity=?, stalled_reason=NULL, resume_lookup_json=?,
          stall_notice_reason=CASE WHEN stall_notice_utc IS NOT NULL
            THEN COALESCE(stall_notice_reason, stalled_reason) ELSE stall_notice_reason END,
          updated_utc=? WHERE id=? AND generation=0 AND state IN ('pending','suspended')`)
          .run(ownerBoot, identity, source === "schedule" && !operatorResume && old.resumeLookupFailure?.waiting
            ? JSON.stringify(old.resumeLookupFailure) : null, new Date().toISOString(), spec.id);
      } else if (old) {
        // Two different events wore one throw: a live attempt somebody else is
        // still running, and an id whose recorded origin disagrees with the
        // caller's. The first resolves itself; the second never will.
        if (old.state !== "suspended") {
          throw DispatchSuspendedError.superseded(spec.id,
            `attempt is ${old.state}, not suspended; another owner still holds it`);
        }
        if (old.source !== source) {
          throw DispatchSuspendedError.defect(spec.id,
            `attempt was recorded by ${old.source} and cannot be claimed as ${source}`);
        }
        // Compare the recorded selection field by field so a refusal can name
        // the field. The previous opaque digest also folded in rotating
        // credentials and provider env values, so an unrelated token refresh
        // stranded the attempt permanently (#302).
        const recorded = runningIdentity(old, parseExecutionIdentity(identity)?.effort);
        const drift = compareExecutionIdentity(recorded, identity, {
          promptStarted: old.promptStarted,
          acpSessionId: old.acpSessionId,
        });
        if (!operatorResume && !drift.match && !signInClickAccepts(old, drift)
          && !(selectionMayChange && onlySelectionChanged(recorded, identity))) {
          throw DispatchSuspendedError.defect(spec.id, drift.reason);
        }
        // `startPrompt` only sets prompt_started when a session id is already
        // recorded, so this pairing cannot occur. If it ever does we recorded
        // that we prompted without recording where the work went, and replaying
        // could duplicate work the model already did — refuse loudly instead.
        if (old.promptStarted && !old.acpSessionId) {
          throw DispatchSuspendedError.defect(spec.id, "attempt recorded a started prompt with no session id");
        }
        const owner = this.db.prepare("SELECT process_json FROM turn_attempt_owners WHERE id=?")
          .get(old.ownerBoot) as { process_json: string } | undefined;
        // Suspension alone is not proof of death. Missing/corrupt registration
        // must retain ownership, including same-boot operator recovery.
        const p = recordedOwner(owner?.process_json);
        // These two used to be one condition, but they are opposite events: a
        // LIVE previous owner is still doing the work (superseded), while an
        // unreadable owner row means nobody can ever prove it exited, which
        // only an operator can settle (defect).
        if (!p) {
          throw DispatchSuspendedError.defect(spec.id,
            "owner registration is missing or unreadable; the previous owner cannot be proven exited");
        }
        if (old.ownerBoot !== ownerBoot && !provenDead(p)) {
          throw DispatchSuspendedError.superseded(spec.id,
            `attempt is still owned by live boot ${old.ownerBoot}`);
        }
        if (old.runtimeOwner && !provenDead(old.runtimeOwner)) {
          throw DispatchSuspendedError.superseded(spec.id,
            "the previous provider process for this attempt is still running");
        }
        this.db.prepare(`UPDATE turn_attempts SET generation=generation+1,
          owner_boot=?, identity=?, spec_json=?, state='active', stalled_reason=NULL, resume_lookup_json=?,
          stall_notice_reason=CASE WHEN stall_notice_utc IS NOT NULL
            THEN COALESCE(stall_notice_reason, stalled_reason) ELSE stall_notice_reason END,
          updated_utc=? WHERE id=? AND state='suspended'`)
          .run(ownerBoot, operatorResume || !drift.match ? identity : old.identity,
            JSON.stringify(operatorResume ? spec : old.spec),
            source === "schedule" && !operatorResume && old.resumeLookupFailure?.waiting
              ? JSON.stringify(old.resumeLookupFailure) : null, new Date().toISOString(), spec.id);
      } else {
        this.db.prepare(`INSERT INTO turn_attempts
          (id,generation,owner_boot,state,identity,spec_json,updated_utc,source,delivery_protocol)
          VALUES (?,1,?,'active',?,?,?,?,1)`)
          .run(spec.id, ownerBoot, identity, JSON.stringify(spec), new Date().toISOString(), source);
      }
      return this.get(spec.id)!;
    }).immediate();
    // Nothing already recorded can have finished after this claim.
    this.settledSinceClaim.set(claimed.id, new Set());
    return claimed;
  }

  isCurrent(a: TurnAttempt): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM turn_attempts
      WHERE id=? AND generation=? AND owner_boot=? AND state='active'`)
      .get(a.id, a.generation, a.ownerBoot));
  }

  /** Admission and resume reuse the card unless its edit failed. */
  bindStatusCard(
    a: TurnAttempt,
    ref: { channelId: string; messageId: string },
    replaces?: { channelId: string; messageId: string }
  ): void {
    if (!ref.channelId || !ref.messageId) {
      throw DispatchSuspendedError.defect(a.id, "status card reference is incomplete");
    }
    const current = this.get(a.id);
    if (current?.statusCard) {
      if (current.statusCard.channelId !== ref.channelId ||
          current.statusCard.messageId !== ref.messageId) {
        if (!replaces || current.statusCard.channelId !== replaces.channelId ||
            current.statusCard.messageId !== replaces.messageId) {
          throw DispatchSuspendedError.defect(a.id,
            "attempt is already bound to a different status card");
        }
        const n = this.db.prepare(`UPDATE turn_attempts SET status_card_channel=?, status_card_message=?
          WHERE id=? AND generation=? AND owner_boot=? AND state='active'
            AND status_card_channel=? AND status_card_message=?`)
          .run(ref.channelId, ref.messageId, a.id, a.generation, a.ownerBoot,
            replaces.channelId, replaces.messageId).changes;
        if (n !== 1) throw this.notCurrent(a, "status card");
        a.statusCard = { ...ref };
        return;
      }
      a.statusCard = current.statusCard;
      return;
    }
    const n = this.db.prepare(`UPDATE turn_attempts
      SET status_card_channel=?, status_card_message=?
      WHERE id=? AND generation=? AND owner_boot=? AND state IN ('pending','active')
        AND status_card_channel IS NULL AND status_card_message IS NULL`)
      .run(ref.channelId, ref.messageId, a.id, a.generation, a.ownerBoot).changes;
    if (n !== 1) throw this.notCurrent(a, "status card");
    a.statusCard = { ...ref };
  }

  /** The card was deleted: nothing is left to repaint. */
  forgetStatusCard(id: string): void {
    this.db.prepare(`UPDATE turn_attempts SET status_card_channel=NULL, status_card_message=NULL
      WHERE id=? AND state='completed'`).run(id);
  }

  saveStatusCardState(a: TurnAttempt, status: TurnStatusSnapshot, gifMessageId?: string): void {
    const gifId = gifMessageId ?? this.get(a.id)?.statusCardState?.gifMessageId;
    const state = { status, ...(gifId ? { gifMessageId: gifId } : {}) };
    this.db.prepare(`UPDATE turn_attempts SET status_card_state_json=?
      WHERE id=? AND generation=? AND owner_boot=? AND status_card_message IS NOT NULL`)
      .run(JSON.stringify(state), a.id, a.generation, a.ownerBoot);
  }

  recordReplyAudio(a: TurnAttempt, audio: ReplyAudio): boolean {
    return this.db.prepare(`UPDATE turn_attempts SET reply_audio_json=?
      WHERE id=? AND generation=? AND owner_boot=? AND acp_session_id=? AND state IN ('active','suspended')`)
      .run(JSON.stringify(audio), a.id, a.generation, a.ownerBoot, audio.acpSessionId).changes === 1;
  }

  markReplyAudioDelivered(id: string, requestKey: string, messageId: string): void {
    this.db.prepare(`UPDATE turn_attempts SET reply_audio_json=json_set(reply_audio_json,'$.state','delivered','$.messageId',?)
      WHERE id=? AND state='completed' AND json_extract(reply_audio_json,'$.requestKey')=?`)
      .run(messageId, id, requestKey);
  }

  bindReplyAudioMessage(id: string, requestKey: string, messageId: string): void {
    this.db.prepare(`UPDATE turn_attempts SET reply_audio_json=json_set(reply_audio_json,'$.messageId',?)
      WHERE id=? AND state='completed' AND json_extract(reply_audio_json,'$.requestKey')=?`)
      .run(messageId, id, requestKey);
  }

  bindRuntime(a: TurnAttempt, pid: number | undefined, providerIdentity?: string): void {
    this.assertCurrent(a);
    const owner = pid ? processOwner(pid) : null;
    const { stdoutFallback, submissions, remoteRecovery } = this.get(a.id)!;
    this.db.prepare("UPDATE turn_attempts SET runtime_json=?, provider_identity=? WHERE id=? AND generation=? AND owner_boot=? AND state='active'")
      .run(owner || stdoutFallback || submissions || remoteRecovery ? JSON.stringify({ ...owner,
        ...(stdoutFallback ? { stdoutFallback } : {}), ...(submissions ? { submissions } : {}),
        ...(remoteRecovery ? { remoteRecovery } : {}) }) : null,
        providerIdentity ?? null, a.id, a.generation, a.ownerBoot);
  }

  /** #545: retain observed degradation in the existing runtime evidence, not
   * a second receipt/outcome store. Completion and runtime rebinding preserve
   * it. Only this active generation may add observations; stale callbacks must
   * not attribute an old provider's fallback to a replacement's execution. */
  recordStdoutFallback(a: TurnAttempt, code: string): boolean {
    const current = this.get(a.id);
    if (!current) return false;
    const prior = current.stdoutFallback;
    const stdoutFallback = {
      count: (prior?.count ?? 0) + 1,
      reasons: { ...prior?.reasons, [code]: (prior?.reasons[code] ?? 0) + 1 },
      lastUtc: new Date().toISOString(),
    };
    return this.db.prepare(`UPDATE turn_attempts SET runtime_json=?
      WHERE id=? AND generation=? AND owner_boot=? AND state='active'`)
      .run(JSON.stringify({ ...current.runtimeOwner, stdoutFallback,
        ...(current.submissions ? { submissions: current.submissions } : {}),
        ...(current.remoteRecovery ? { remoteRecovery: current.remoteRecovery } : {}) }), a.id, a.generation, a.ownerBoot).changes === 1;
  }

  /** #536: extend the existing receipt, never a second synchronized ledger.
   * A stale callback or older snapshot may not replace a newer submission or
   * generation. No delivery proof, progress stamp, or retry policy is changed. */
  recordSubmission(a: TurnAttempt, evidence: SubmissionEvidence): boolean {
    return this.db.transaction(() => {
      // Ownership belongs to the fenced UPDATE below, not another precheck.
      const current = this.get(a.id);
      const submissions = [...(current?.submissions ?? [])];
      const index = submissions.findIndex(entry => entry.id === evidence.id);
      if (index >= 0 && (submissions[index]!.generation !== a.generation
        || submissions[index]!.revision >= evidence.revision)) return false;
      // The gap is the controller's observation; the runtime's snapshots lack it.
      const entry = { ...evidence, generation: a.generation,
        ...(submissions[index]?.outputGap ? { outputGap: true as const } : {}) };
      if (index < 0) submissions.push(entry); else submissions[index] = entry;
      return this.db.prepare(`UPDATE turn_attempts SET runtime_json=?
        WHERE id=? AND generation=? AND owner_boot=? AND state='active'`)
        .run(JSON.stringify({ ...current?.runtimeOwner,
          ...(current?.stdoutFallback ? { stdoutFallback: current.stdoutFallback } : {}), submissions,
          ...(current?.remoteRecovery ? { remoteRecovery: current.remoteRecovery } : {}) }),
        a.id, a.generation, a.ownerBoot).changes === 1;
    })();
  }

  recordAgentExit(id: string, submissionId: string, exit: NonNullable<SubmissionEvidence["agentExit"]>): void {
    this.db.prepare(`UPDATE turn_attempts SET runtime_json=json_set(runtime_json,
        (SELECT '$.submissions[' || key || '].agentExit' FROM json_each(runtime_json, '$.submissions')
          WHERE json_extract(value, '$.id')=?), json(?))
      WHERE id=? AND EXISTS (SELECT 1 FROM json_each(runtime_json, '$.submissions')
        WHERE json_extract(value, '$.id')=?)`).run(submissionId, JSON.stringify(exit), id, submissionId);
  }

  /** Mark the latest send as missing output. */
  markOutputGap(id: string): void {
    this.db.prepare(`UPDATE turn_attempts SET runtime_json=json_set(runtime_json, '$.submissions[#-1].outputGap', json('true'))
      WHERE id=? AND json_array_length(runtime_json, '$.submissions') > 0`).run(id);
  }

  /** #467: delegation is durable before the original prompt bytes are sent.
   * Once present, boot recovery may adopt output but must never submit again. */
  recordRemoteRecovery(a: TurnAttempt, binding: RemoteRecoveryBinding): boolean {
    const current = this.get(a.id);
    if (!current) return false;
    const remoteRecovery = { ...binding, generation: a.generation };
    return this.db.prepare(`UPDATE turn_attempts SET runtime_json=?
      WHERE id=? AND generation=? AND owner_boot=? AND state='active'`)
      .run(JSON.stringify({ ...current.runtimeOwner,
        ...(current.stdoutFallback ? { stdoutFallback: current.stdoutFallback } : {}),
        ...(current.submissions ? { submissions: current.submissions } : {}),
        remoteRecovery }), a.id, a.generation, a.ownerBoot).changes === 1;
  }

  /** Release a bridge-acknowledged pre-write arm or terminal auth failure. */
  releaseRemoteRecovery(a: TurnAttempt, binding: RemoteRecoveryBinding): boolean {
    const released = this.db.prepare(`UPDATE turn_attempts
      SET runtime_json=json_remove(runtime_json, '$.remoteRecovery')
      WHERE id=? AND generation=? AND owner_boot=? AND state='active'
        AND json_extract(runtime_json, '$.remoteRecovery.submissionId')=?
        AND json_extract(runtime_json, '$.remoteRecovery.acpSessionId')=?
        AND json_extract(runtime_json, '$.remoteRecovery.location')=?
        AND json_extract(runtime_json, '$.remoteRecovery.slot')=?
        AND json_extract(runtime_json, '$.remoteRecovery.delegatedUtc')=?`)
      .run(a.id, a.generation, a.ownerBoot, binding.submissionId,
        binding.acpSessionId, binding.location, binding.slot, binding.delegatedUtc).changes === 1;
    if (released) this.recordKeptProcess(a.id, binding);
    return released;
  }

  private recordKeptProcess(attemptId: string, binding: RemoteRecoveryBinding): void {
    // Copied now: a later claim writes the settings the turn continues with.
    this.db.prepare(`INSERT OR REPLACE INTO released_slots (location, slot, acp_session_id, attempt_id, identity)
      SELECT ?, ?, ?, id, identity FROM turn_attempts WHERE id=?`)
      .run(binding.location, binding.slot, binding.acpSessionId, attemptId);
  }

  keptItsProcess(attemptId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM released_slots WHERE attempt_id=?").get(attemptId);
  }

  findReleasedSlot(location: string, slot: number, acpSessionId: string): TurnAttempt | null {
    const row = this.db.prepare("SELECT attempt_id, identity FROM released_slots WHERE location=? AND slot=? AND acp_session_id=?")
      .get(location, slot, acpSessionId) as { attempt_id: string; identity: string | null } | undefined;
    const attempt = row ? this.get(row.attempt_id) : null;
    return attempt && { ...attempt, identity: row!.identity ?? attempt.identity };
  }

  /** Release a suspended owner after disarm or loss, preserving continuation facts.
   * `neverReceived`: the owner proved the delegated prompt did not reach it. */
  releaseLostRemoteRecovery(a: TurnAttempt, binding: RemoteRecoveryBinding, neverReceived = false): boolean {
    return this.db.transaction(() => {
      const current = this.get(a.id);
      if (current?.stalledReason?.startsWith(REAUTH_COMPLETED_PREFIX) && !this.canConfirmReauth(a.id)) return false;
      const released = this.db.prepare(`UPDATE turn_attempts
      SET runtime_json=NULLIF(json_remove(runtime_json, '$.remoteRecovery'), '{}'), updated_utc=?
      WHERE id=? AND generation=? AND state='suspended'
        AND COALESCE(stalled_reason, '') NOT LIKE ?
        AND COALESCE(stalled_reason, '') NOT LIKE ?
        AND json_extract(runtime_json, '$.remoteRecovery.submissionId')=?
        AND json_extract(runtime_json, '$.remoteRecovery.slot')=?`)
      .run(new Date().toISOString(), a.id, a.generation, `${REAUTH_WAITING_PREFIX}%`,
        `${REAUTH_CHECKING_TEXT}%`, binding.submissionId, binding.slot).changes === 1;
      // A sign-in park handed back here keeps its process too.
      if (released && current?.stalledReason?.startsWith(REAUTH_COMPLETED_PREFIX)) this.recordKeptProcess(a.id, binding);
      if (released && neverReceived) {
        this.db.prepare(`UPDATE turn_attempts SET runtime_json=json_set(runtime_json,
            (SELECT '$.submissions[' || key || '].outcome' FROM json_each(runtime_json, '$.submissions')
              WHERE json_extract(value, '$.id')=?), 'not_sent')
          WHERE id=? AND EXISTS (SELECT 1 FROM json_each(runtime_json, '$.submissions')
            WHERE json_extract(value, '$.id')=?)`).run(binding.submissionId, a.id, binding.submissionId);
        this.db.prepare(`UPDATE turn_attempts SET prompt_started=0 WHERE id=? AND ${NEVER_SENT}`).run(a.id);
      }
      return released;
    }).immediate();
  }

  /** Require a recorded provider message, not a wrapper-only completion. */
  successfulReauthProof(held: TurnAttempt, proofId?: string): string | null {
    if (held.automaticReauthProof || !isAwaitingReauth(held.stalledReason) || !held.stalledUtc) return null;
    const parkedUtc = held.stalledUtc;
    const target = parseExecutionIdentity(held.identity);
    const agent = held.spec.migration?.agent ?? target?.agent;
    if (!agent || !target?.location) return null;
    const rows = this.db.prepare(`SELECT * FROM turn_attempts WHERE state='completed'
      AND prompt_started=1 AND json_extract(outcome_json, '$.status')='completed'
      AND json_extract(outcome_json, '$.finishedUtc') > ? ${proofId ? "AND id=?" : ""}
      ORDER BY updated_utc DESC`)
      .all(...(proofId ? [held.stalledUtc, proofId] : [held.stalledUtc])) as TurnAttemptRow[];
    for (const row of rows) {
      const proof = this.decode(row), identity = parseExecutionIdentity(runningIdentity(proof));
      if (proof.id === held.id || proof.outcome?.error || proof.outcome?.workerError
        || identity?.agent !== agent || identity?.location !== target.location) continue;
      if (proof.submissions?.some(entry => entry.generation === proof.generation
        && entry.outcome === "completed" && entry.rpcInvokedUtc && entry.rpcInvokedUtc > parkedUtc
        && entry.providerMessage?.state === "accepted" && entry.providerMessage.observations > 0
        && entry.providerMessage.lastId)) return proof.id;
    }
    return null;
  }

  /** Spend the proof and record acceptance atomically, including after restart. */
  claimReauthProof(held: TurnAttempt, proofId: string): boolean {
    return this.db.transaction(() => {
      const current = this.get(held.id);
      if (!current || current.generation !== held.generation || current.state !== "suspended"
        || current.stalledReason !== held.stalledReason || !this.canConfirmReauth(held.id)
        || this.successfulReauthProof(current, proofId) !== proofId) return false;
      return this.db.prepare(`UPDATE turn_attempts SET automatic_reauth_proof=?,
        stalled_reason=?, updated_utc=?,
        stall_notice_utc=CASE WHEN COALESCE(stall_notice_reason, stalled_reason) IS ? THEN stall_notice_utc ELSE NULL END
        WHERE id=? AND generation=? AND state='suspended' AND automatic_reauth_proof IS NULL`)
        .run(proofId, REAUTH_PROVEN_REPLY_TEXT, new Date().toISOString(), REAUTH_PROVEN_REPLY_TEXT,
          held.id, held.generation).changes === 1;
    }).immediate();
  }

  /** Sign-in cannot select an older submitted task from a shared session. */
  canConfirmReauth(id: string): boolean {
    const current = this.get(id);
    const binding = current?.remoteRecovery;
    if (!current?.promptStarted) return true;
    const identity = parseExecutionIdentity(runningIdentity(current));
    if (!current.acpSessionId) return true;
    // Intent time is recorded at submission, unlike later settlement/reconciliation.
    const firstSubmission = (attempt: TurnAttempt): number | undefined => {
      const times = (attempt.submissions ?? []).filter(entry => entry.acpSessionId === attempt.acpSessionId
        && entry.outcome !== "not_sent").map(entry => Date.parse(entry.intendedUtc)).filter(Number.isFinite);
      return times.length ? Math.min(...times) : undefined;
    };
    const started = firstSubmission(current);
    const peers = this.db.prepare(`SELECT * FROM turn_attempts
      WHERE acp_session_id=? AND id<>? AND prompt_started=1`)
      .all(current.acpSessionId, id) as TurnAttemptRow[];
    return !peers.some(row => {
      const peer = this.decode(row);
      const other = parseExecutionIdentity(runningIdentity(peer));
      const peerBinding = peer.remoteRecovery;
      const sameSession = identity && other
        ? other.agent === identity.agent && other.location === identity.location
        : binding && peerBinding && peerBinding.location === binding.location
          && peerBinding.slot === binding.slot && peerBinding.acpSessionId === binding.acpSessionId;
      if (!sameSession) return false;
      if (peer.state === "active" || peer.state === "suspended") return true;
      const receipts = peer.submissions?.filter(entry => entry.acpSessionId === peer.acpSessionId);
      if (receipts?.length && receipts.every(entry => entry.outcome === "not_sent")) return false;
      const peerStarted = firstSubmission(peer);
      // A terminal row's last update bounds its settlement, not its submission order.
      if (peerStarted === undefined && started !== undefined && Date.parse(peer.updatedUtc) < started) return false;
      return started === undefined || peerStarted === undefined || peerStarted >= started;
    });
  }

  /** Adopt a bridge-completed result without claiming or prompting again. */
  adoptRemoteResult(a: TurnAttempt, result: RemoteRecoveryResult, outcome: DispatchResult,
    suffix?: { channel: string; texts: readonly string[] }): boolean {
    const binding = a.remoteRecovery;
    if (!binding || binding.submissionId !== result.submissionId
      || binding.acpSessionId !== result.acpSessionId
      || binding.generation !== a.generation) return false;
    return this.completeWithDelivery(a, suffix, () => this.db.prepare(`UPDATE turn_attempts SET state='completed', outcome_json=?,
      delivery_abandoned_reason=COALESCE(delivery_abandoned_reason, ?), updated_utc=?
      WHERE id=? AND generation=? AND state='suspended' AND json_extract(runtime_json,'$.remoteRecovery.submissionId')=?`)
      .run(JSON.stringify(outcome), suppressedOnwardDeliveryReason(outcome), new Date().toISOString(),
        a.id, a.generation, binding.submissionId).changes === 1);
  }

  assertCurrent(a: TurnAttempt): void {
    if (!this.isCurrent(a)) throw this.notCurrent(a, "attempt");
  }

  /**
   * Name why a generation-guarded write matched no row.
   *
   * `WHERE generation=? AND owner_boot=? AND state='active'` failing is almost
   * always "someone newer owns this", which is normal and silent. It is only a
   * defect when the row is gone entirely — that means the attempt this code is
   * holding never existed or was deleted underneath it, which no other actor
   * is going to resolve. Callers that add extra WHERE terms check those first.
   */
  private notCurrent(a: TurnAttempt, what: string): DispatchSuspendedError {
    const row = this.get(a.id);
    if (!row) return DispatchSuspendedError.defect(a.id, `${what} row no longer exists`);
    if (row.generation !== a.generation) {
      return DispatchSuspendedError.superseded(a.id,
        `generation ${a.generation} was replaced by generation ${row.generation}`);
    }
    if (row.ownerBoot !== a.ownerBoot) {
      return DispatchSuspendedError.superseded(a.id, `attempt was reclaimed by boot ${row.ownerBoot}`);
    }
    return DispatchSuspendedError.superseded(a.id, `attempt is ${row.state}, no longer active`);
  }

  /** A migrate_self manifest that never ran may move to a fresh session. */
  bind(a: TurnAttempt, sessionId: string): void {
    if (!sessionId) throw new Error("cannot bind an empty ACP session");
    const n = this.db.prepare(`UPDATE turn_attempts SET acp_session_id=?, updated_utc=?
      WHERE id=? AND generation=? AND owner_boot=? AND state='active'
      AND (acp_session_id IS NULL OR acp_session_id=? OR prompt_started=0)`)
      .run(sessionId, new Date().toISOString(), a.id, a.generation, a.ownerBoot, sessionId).changes;
    if (n !== 1) {
      // The extra WHERE term is a session-id conflict, and that is a different
      // event from losing the generation: it means this attempt is already
      // pointed at another conversation and rebinding would silently move it.
      const row = this.get(a.id);
      if (row?.acpSessionId && row.acpSessionId !== sessionId) {
        throw DispatchSuspendedError.defect(a.id,
          "attempt is already bound to a different ACP session");
      }
      throw this.notCurrent(a, "attempt");
    }
    a.acpSessionId = sessionId;
  }

  /** Whether any turn has sent a prompt to this ACP session. */
  sessionPrompted(sessionId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM turn_attempts WHERE acp_session_id=? AND prompt_started=1 LIMIT 1")
      .get(sessionId);
  }

  /** Written immediately BEFORE prompt submission. A crash in that tiny gap is
   * ambiguous; continuation is safe, replay of the original task is not.
   * Returns true when nothing had been sent before, so this send is the original. */
  startPrompt(a: TurnAttempt): boolean {
    const original = !a.promptStarted;
    const n = this.db.prepare(`UPDATE turn_attempts SET prompt_started=1,
      stalled_utc=NULL, stalled_reason=NULL, stall_notice_utc=NULL,
      stall_notice_reason=NULL, updated_utc=?
      WHERE id=? AND generation=? AND owner_boot=? AND state='active' AND acp_session_id IS NOT NULL`)
      .run(new Date().toISOString(), a.id, a.generation, a.ownerBoot).changes;
    if (n !== 1) {
      // Same split as `bind`: no session id is a defect, because prompting
      // without one is exactly the state #302 refuses to replay from.
      const row = this.get(a.id);
      if (row && !row.acpSessionId) {
        throw DispatchSuspendedError.defect(a.id,
          "cannot record a started prompt before an ACP session id is bound");
      }
      throw this.notCurrent(a, "attempt");
    }
    a.promptStarted = true;
    return original;
  }

  complete(a: TurnAttempt, outcome: DispatchResult, suffix?: { channel: string; texts: readonly string[] }): boolean {
    // #419: settle the delivery disposition in the SAME write that records the
    // completion. Suppressing onward delivery and settling its disposition used
    // to be unconnected, so a card-click whose report-back was inlined landed as
    // `completed` with `delivery_done=0` and no reason — which
    // `isDeliveryDispositionTerminal` treats as outstanding forever, poisoning
    // queue diagnostics. #426 established these receipts do NOT gate admission.
    //
    // It is one statement rather than a follow-up call on purpose: any gap
    // between "completed" and "settled" is the same hole, just narrower, and a
    // crash inside it leaves exactly the row this fixes.
    //
    // `COALESCE` so an existing reason is never overwritten, and note what is
    // NOT set: `delivery_done` stays 0. This is a terminal DISPOSITION, not
    // transport proof — `isDeliveryProven` must keep reading false, or retained
    // output becomes deletable on the strength of a delivery that never ran.
    return this.completeWithDelivery(a, suffix, () => this.db.prepare(`UPDATE turn_attempts SET state='completed', outcome_json=?,
      delivery_abandoned_reason=COALESCE(delivery_abandoned_reason, ?), updated_utc=?
      WHERE id=? AND generation=? AND owner_boot=? AND state='active'`)
      .run(
        JSON.stringify(outcome),
        suppressedOnwardDeliveryReason(outcome),
        new Date().toISOString(),
        a.id, a.generation, a.ownerBoot
      ).changes === 1);
  }

  /** A completion and its still-unsent suffix become visible together. */
  private completeWithDelivery(a: TurnAttempt, suffix: { channel: string; texts: readonly string[] } | undefined,
    complete: () => boolean): boolean {
    const changed = suffix?.texts.length ? this.db.transaction(() => {
      if (!complete()) return false;
      for (const part of suffix.texts) this.prepareStreamDelivery(a, suffix.channel, part);
      return true;
    })() : complete();
    return this.settled(a.id, changed);
  }

  /**
   * Completed attempts with no delivery disposition at all (#419).
   *
   * Exposed separately from retained work in `/seam workflows`. `markStalled`
   * cannot reach them — it is
   * gated on `state IN ('pending','active','suspended')`, and widening it would
   * rewrite a finished attempt's state to `suspended`, destroying the record
   * that the turn ran and inviting a resume of work already done.
   *
   * So they are surfaced as what they are rather than disguised as stalled.
   * A fresh completion may still owe finalization. Terminal ledger writes settle
   * dispatches; the one-hour reaper bounds missed receipts without changing
   * transport proof or onward recovery. These rows do not gate admission.
   */
  listUnsettledCompletions(target?: string): TurnAttempt[] {
    const rows = target
      ? this.db.prepare(`SELECT id FROM turn_attempts
          WHERE state='completed' AND delivery_done=0
            AND delivery_abandoned_reason IS NULL AND delivery_uncertain_reason IS NULL
            AND json_extract(spec_json, '$.target')=? ORDER BY updated_utc,id`).all(target)
      : this.db.prepare(`SELECT id FROM turn_attempts
          WHERE state='completed' AND delivery_done=0
            AND delivery_abandoned_reason IS NULL AND delivery_uncertain_reason IS NULL
          ORDER BY updated_utc,id`).all();
    return (rows as { id: string }[]).map(({ id }) => this.get(id)!);
  }

  /** #509: the dispatch ledger terminalizes AFTER completion effects (including
   * durable onward claims). Unlike inbound delivery, these renderers do not
   * produce nonce-backed receipts. Record that uncertainty, not delivery proof.
   * Non-provider callbacks terminalize the ledger before completePending, so
   * retain the disposition on their pending row too; execution is not changed.
   * Owners and nonce-backed adopted delivery keep their protocols.
   */
  settleDispatchCompletion(id: string): void {
    this.db.prepare(`UPDATE turn_attempts SET delivery_uncertain_reason=?, updated_utc=?
      WHERE id=? AND source='dispatch' AND state IN ('pending','completed')
        AND (delivery_nonce IS NULL OR json_extract(runtime_json, '$.remoteRecovery') IS NULL)
        AND delivery_done=0 AND delivery_abandoned_reason IS NULL AND delivery_uncertain_reason IS NULL`)
      .run("dispatch completion effects finalized without a nonce-backed transport receipt; output retained",
        new Date().toISOString(), id);
  }

  /** #509: a missed settlement must not live forever (1,403 observed receipts).
   * Age settles only the diagnostic disposition: it does not assert transport,
   * delete output, alter the delegation ledger, or resume quarantined defects.
   * Adopted receipts keep retrying; onward recovery remains ledger-owned.
   */
  reapUnsettledCompletions(nowMs = Date.now()): number {
    return this.db.prepare(`UPDATE turn_attempts SET delivery_uncertain_reason=?, updated_utc=?
      WHERE state='completed' AND delivery_done=0
        AND (delivery_nonce IS NULL OR json_extract(runtime_json, '$.remoteRecovery') IS NULL)
        AND delivery_abandoned_reason IS NULL AND delivery_uncertain_reason IS NULL
        AND updated_utc <= ?`)
      .run("completion disposition timed out after one hour without delivery proof; output retained",
        new Date(nowMs).toISOString(), new Date(nowMs - UNSETTLED_COMPLETION_MAX_AGE_MS).toISOString()).changes;
  }

  /** Extend the existing receipt before a progressive message reaches Discord. */
  prepareStreamDelivery(a: TurnAttempt, channel: string, text: string, retryIndex?: number): { nonce: string; index: number } {
    const current = this.get(a.id);
    if (!current || current.generation !== a.generation || current.ownerBoot !== a.ownerBoot
      || !["active", "suspended", "completed"].includes(current.state) || current.deliveryDone) {
      throw DispatchSuspendedError.superseded(a.id, "the stream no longer owns this attempt");
    }
    const prior = current.deliveryPayload;
    if (current.deliveryNonce && (current.deliveryChannel !== channel || prior?.kind !== "messages" || !prior.stream)) {
      throw new Error(`delivery receipt mismatch for ${a.id}`);
    }
    const texts = prior?.kind === "messages" ? [...prior.texts] : [];
    const delivered = prior?.kind === "messages" ? prior.stream?.delivered ?? 0 : 0;
    const index = retryIndex ?? texts.length;
    if (index === texts.length) texts.push(text);
    else if (texts[index] !== text) throw new Error(`delivery receipt mismatch for ${a.id}`);
    const nonce = current.deliveryNonce ?? deliveryNonce(a.id);
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE turn_attempts SET delivery_nonce=?, delivery_channel=?,
      delivery_payload_json=?, delivery_started_utc=COALESCE(delivery_started_utc, ?), updated_utc=?
      WHERE id=? AND generation=? AND owner_boot=?`)
      .run(nonce, channel, JSON.stringify({ kind: "messages", texts, stream: {
        ...(prior?.kind === "messages" ? prior.stream : undefined), delivered,
      } }),
        now, now, a.id, a.generation, a.ownerBoot);
    return { nonce: deliveryChunkNonce(nonce, index), index };
  }

  /** A new prompt: its streamed parts start at `from`. */
  startStreamHandoff(id: string, from: number): void {
    this.db.prepare("UPDATE turn_attempts SET stream_handoff_json=? WHERE id=?")
      .run(JSON.stringify({ from, fences: [] }), id);
  }

  /** Raw agent text read so far, saved by a stopping controller for the next one. */
  saveStreamText(id: string, submissionId: string, text: string, links: string[], seq?: number): void {
    this.db.prepare(`UPDATE turn_attempts SET stream_handoff_json=json_set(${STREAM_HANDOFF},
      '$.submissionId', ?, '$.text', ?, '$.links', json(?), '$.seq', ?) WHERE id=?`)
      .run(submissionId, text, JSON.stringify(links), seq ?? null, id);
  }

  /** A fence or file already sent; `after` is the number of text parts recorded before it. */
  recordPostedFence(id: string, key: string): void {
    this.db.prepare(`UPDATE turn_attempts SET stream_handoff_json=json_insert(${STREAM_HANDOFF}, '$.fences[#]',
      json_object('after', COALESCE(json_array_length(delivery_payload_json, '$.texts'), 0), 'key', ?))
      WHERE id=?`).run(key, id);
  }

  streamHandoff(id: string): StreamHandoff | undefined {
    const row = this.db.prepare("SELECT stream_handoff_json AS json FROM turn_attempts WHERE id=?")
      .get(id) as { json: string | null } | undefined;
    return row?.json ? JSON.parse(row.json) as StreamHandoff : undefined;
  }

  /** Saved text is used once; a later crash falls back to the final result. */
  dropStreamText(id: string): void {
    this.db.prepare(`UPDATE turn_attempts SET stream_handoff_json=json_remove(stream_handoff_json, '$.text', '$.seq')
      WHERE id=? AND stream_handoff_json IS NOT NULL`).run(id);
  }

  /** Fold acknowledged parts into the prefix once the preceding gap closes. */
  acknowledgeStreamDelivery(a: TurnAttempt, index: number): void {
    const current = this.get(a.id);
    const payload = current?.deliveryPayload;
    if (current?.generation !== a.generation || current.ownerBoot !== a.ownerBoot
      || payload?.kind !== "messages" || !payload.stream || index >= payload.texts.length) return;
    const stream = payload.stream;
    let delivered = stream.delivered;
    if (index < delivered) return;
    const acknowledged = new Set(stream.acknowledged);
    acknowledged.add(index);
    while (acknowledged.delete(delivered)) delivered += 1;
    const { acknowledged: _previous, ...rest } = stream;
    this.db.prepare(`UPDATE turn_attempts SET delivery_payload_json=json_set(delivery_payload_json,'$.stream',json(?))
      WHERE id=? AND generation=? AND owner_boot=?`)
      .run(JSON.stringify({ ...rest, delivered, ...(acknowledged.size ? { acknowledged: [...acknowledged] } : {}) }),
        a.id, a.generation, a.ownerBoot);
  }

  /** Reserve Drive's generated ID before uploading this recorded part. */
  bindStreamDriveFile(a: TurnAttempt, index: number, fileId: string): void {
    const field = `$.stream.driveFileIds."${index}"`;
    const result = this.db.prepare(`UPDATE turn_attempts
      SET delivery_payload_json=json_set(delivery_payload_json, ?, ?)
      WHERE id=? AND generation=? AND owner_boot=? AND delivery_nonce=? AND delivery_done=0
        AND json_extract(delivery_payload_json, '$.stream.delivered') <= ?
        AND json_extract(delivery_payload_json, ?) IS NULL`)
      .run(field, fileId, a.id, a.generation, a.ownerBoot, a.deliveryNonce, index, field);
    if (!result.changes) throw new Error(`could not reserve a Drive ID for delivery part ${index}`);
  }

  continueDelivery(id: string, from: string, destination: string): void {
    this.db.prepare("UPDATE turn_attempts SET delivery_channel=?, updated_utc=? WHERE id=? AND delivery_channel=?")
      .run(destination, new Date().toISOString(), id, from);
  }

  /** A permanent invalid-payload rejection did not consume the planned nonce. */
  discardStreamDelivery(a: TurnAttempt, index: number): void {
    this.db.prepare(`UPDATE turn_attempts
      SET delivery_payload_json=json_remove(delivery_payload_json, ?)
      WHERE id=? AND generation=? AND owner_boot=?
        AND json_array_length(delivery_payload_json, '$.texts')=?
        AND json_extract(delivery_payload_json, '$.stream.delivered')<=?
        AND NOT EXISTS (SELECT 1 FROM json_each(delivery_payload_json,'$.stream.acknowledged') WHERE value=?)`)
      .run(`$.texts[${index}]`, a.id, a.generation, a.ownerBoot, index + 1, index, index);
    this.db.prepare(`UPDATE turn_attempts SET delivery_nonce=NULL, delivery_channel=NULL,
      delivery_payload_json=NULL, delivery_started_utc=NULL
      WHERE id=? AND generation=? AND owner_boot=?
        AND json_array_length(delivery_payload_json, '$.texts')=0`)
      .run(a.id, a.generation, a.ownerBoot);
  }

  /** Record the exact terminal create-message before it can reach Discord. */
  prepareDelivery(
    id: string,
    channel: string,
    payload: DurableDeliveryPayload,
    now = new Date().toISOString()
  ): { nonce: string; startedUtc: string } {
    const current = this.get(id);
    // Protects against attaching delivery proof to unfinished/replaced work;
    // deleting this check lets an obsolete attempt acknowledge a winner.
    if (!current) {
      throw DispatchSuspendedError.defect(id, "no attempt row exists to attach delivery proof to");
    }
    if (current.state !== "completed") {
      throw DispatchSuspendedError.superseded(id,
        `attempt is ${current.state}; only a completed attempt may claim delivery`);
    }
    const nonce = current.deliveryNonce ?? deliveryNonce(id);
    const serialized = JSON.stringify(payload);
    // Protects against replaying a different body under an already-used nonce;
    // deleting this check lets Discord dedup hide payload substitution.
    if (
      current.deliveryNonce &&
      (current.deliveryChannel !== channel || JSON.stringify(current.deliveryPayload) !== serialized)
    ) {
      throw new Error(`delivery receipt mismatch for ${id}`);
    }
    const startedUtc = current.deliveryStartedUtc ?? now;
    this.db.prepare(`UPDATE turn_attempts SET delivery_nonce=?, delivery_channel=?,
      delivery_payload_json=?, delivery_started_utc=?, delivery_abandoned_reason=NULL,
      delivery_uncertain_reason=NULL,
      updated_utc=? WHERE id=? AND state='completed' AND delivery_done=0`)
      .run(nonce, channel, serialized, startedUtc, now, id);
    return { nonce, startedUtc };
  }

  /** Acknowledges only the captured payload; concurrent part ACKs may advance. */
  markDeliveryDone(id: string, expected?: Pick<TurnAttempt, "generation" | "ownerBoot" | "deliveryNonce" | "deliveryPayload">): boolean {
    return this.db.prepare(`UPDATE turn_attempts SET delivery_done=1,
      delivery_abandoned_reason=NULL, delivery_uncertain_reason=NULL,
      updated_utc=? WHERE id=? AND state='completed'
        AND (json_extract(delivery_payload_json, '$.stream.delivered') IS NULL
          OR json_extract(delivery_payload_json, '$.stream.delivered')=json_array_length(delivery_payload_json, '$.texts'))
        AND (? IS NULL OR (generation=? AND owner_boot=? AND delivery_nonce=?
          AND json_remove(delivery_payload_json, '$.stream.delivered', '$.stream.acknowledged', '$.stream.driveFileIds')
            =json_remove(?, '$.stream.delivered', '$.stream.acknowledged', '$.stream.driveFileIds')))`)
      .run(new Date().toISOString(), id, expected?.generation ?? null, expected?.generation ?? null,
        expected?.ownerBoot ?? null, expected?.deliveryNonce ?? null,
        expected ? JSON.stringify(expected.deliveryPayload) : null).changes === 1;
  }

  /** Terminal refusal for a completed payload whose delivery cannot be proven safely. */
  abandonDelivery(id: string, reason: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(`UPDATE turn_attempts SET delivery_abandoned_reason=?,
      delivery_uncertain_reason=NULL, updated_utc=?
      WHERE id=? AND state='completed' AND delivery_done=0 AND delivery_abandoned_reason IS NULL`)
      .run(reason, now, id).changes === 1;
  }

  /** Retain bounded/ambiguous output without calling uncertainty delivery. */
  markDeliveryUncertain(id: string, reason: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(`UPDATE turn_attempts SET delivery_uncertain_reason=?, updated_utc=?
      WHERE id=? AND state='completed' AND delivery_done=0
        AND delivery_abandoned_reason IS NULL AND delivery_uncertain_reason IS NULL`)
      .run(reason, now, id).changes === 1;
  }

  /** Positive transport evidence only; terminal refusal is deliberately false. */
  isDeliveryProven(id: string): boolean {
    const row = this.db.prepare(`SELECT state,delivery_done
      FROM turn_attempts WHERE id=?`).get(id) as
      { state: TurnAttempt["state"]; delivery_done: number } | undefined;
    // Protects terminal refusal/uncertainty from reading as transport proof;
    // deleting the exact receipt check makes retained output deletable.
    return Boolean(row?.state === "completed" && row.delivery_done === 1);
  }

  /** Lifecycle disposition only. Never use this as done-artifact deletion proof. */
  isDeliveryDispositionTerminal(id: string): boolean {
    const row = this.db.prepare(`SELECT state,delivery_done,delivery_abandoned_reason,delivery_uncertain_reason
      FROM turn_attempts WHERE id=?`).get(id) as Pick<TurnAttemptRow,
        "state" | "delivery_done" | "delivery_abandoned_reason" | "delivery_uncertain_reason"> | undefined;
    return Boolean(row && (row.state === "cancelled" || (row.state === "completed"
      && (row.delivery_done === 1 || row.delivery_abandoned_reason || row.delivery_uncertain_reason))));
  }

  /** Preserve quarantine until successful reclaim. A newly determined cause
   * replaces stale diagnostics and earns a new notice; repeated identical
   * observations do not repeatedly notify. */
  markStalled(id: string, reason: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(`UPDATE turn_attempts
      SET state='suspended',
          stalled_utc=COALESCE(stalled_utc,?),
          stall_notice_utc=CASE WHEN COALESCE(stall_notice_reason, stalled_reason) IS ? THEN stall_notice_utc ELSE NULL END,
          stalled_reason=?,
          resume_lookup_json=CASE WHEN ? IS NOT json_extract(resume_lookup_json, '$.cause')
            THEN json_set(resume_lookup_json, '$.waiting', json('false')) ELSE resume_lookup_json END,
          updated_utc=?
      WHERE id=? AND state IN ('pending','active','suspended')
        AND (state != 'suspended' OR stalled_utc IS NULL OR stalled_reason IS NOT ?)`)
      .run(now, reason, reason, reason, now, id, reason).changes === 1;
  }

  recordResumeLookupFailure(a: TurnAttempt, cause: string, now = new Date().toISOString()): TurnAttempt["resumeLookupFailure"] {
    const current = this.get(a.id);
    if (!current || current.state !== "suspended" || current.generation !== a.generation
      || current.ownerBoot !== a.ownerBoot || current.stalledReason !== a.stalledReason) return;
    const failure = { firstFailedUtc: current.resumeLookupFailure?.firstFailedUtc ?? now,
      cause, reason: current.stalledReason, waiting: true };
    const changed = this.db.prepare(`UPDATE turn_attempts SET resume_lookup_json=?
      WHERE id=? AND generation=? AND owner_boot=? AND state='suspended'`)
      .run(JSON.stringify(failure), a.id, a.generation, a.ownerBoot).changes;
    return changed ? failure : undefined;
  }

  resolveResumeLookupFailure(a: TurnAttempt): void {
    this.db.prepare(`UPDATE turn_attempts SET resume_lookup_json=json_set(resume_lookup_json, '$.waiting', json('false'))
      WHERE id=? AND generation=? AND owner_boot=? AND state IN ('active','suspended') AND resume_lookup_json IS NOT NULL`)
      .run(a.id, a.generation, a.ownerBoot);
  }

  /** Boot hydration only; the reconciliation tick uses its in-memory index. */
  listResumeLookupFailures(): TurnAttempt[] {
    return (this.db.prepare(`SELECT * FROM turn_attempts WHERE state='suspended'
      AND json_extract(resume_lookup_json, '$.waiting')=1`).all() as TurnAttemptRow[]).map(row => this.decode(row));
  }

  /** A parked prompt that did no work is still pending. */
  unstartPrompt(id: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(`UPDATE turn_attempts SET prompt_started=0, updated_utc=?
      WHERE id=? AND state='suspended' AND prompt_started=1`)
      .run(now, id).changes === 1;
  }

  markStallNoticeDelivered(id: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(`UPDATE turn_attempts SET stall_notice_utc=?,
      stall_notice_reason=stalled_reason, updated_utc=?
      WHERE id=? AND state='suspended' AND stalled_utc IS NOT NULL AND stall_notice_utc IS NULL`)
      .run(now, now, id).changes === 1;
  }

  listStalled(target?: string): TurnAttempt[] {
    const rows = target
      ? this.db.prepare(`SELECT id FROM turn_attempts
          WHERE state='suspended' AND stalled_utc IS NOT NULL
          AND json_extract(spec_json, '$.target')=? ORDER BY stalled_utc,id`).all(target)
      : this.db.prepare(`SELECT id FROM turn_attempts
          WHERE state='suspended' AND stalled_utc IS NOT NULL ORDER BY stalled_utc,id`).all();
    return (rows as { id: string }[]).map(({ id }) => this.get(id)!);
  }

  /**
   * Read-only dispatch work for one exact target (#530).
   *
   * This query exists so the progress read model can compose durable phase
   * with live runtime ownership in one place. It changes no lifecycle state:
   * in particular, an empty owner_boot on `pending` is ordinary admission and
   * is never reclassified as a dead owner.
   */
  listNonterminalDispatches(
    target: string,
    onUnreadable: (id: string, err: unknown) => void =
      (id, err) => console.error("dispatch: unreadable SQL attempt; progress remains partial", id, err)
  ): TurnAttempt[] {
    const rows = this.db.prepare(`SELECT id FROM turn_attempts
      WHERE source='dispatch' AND state IN ('pending','active','suspended')
        AND json_extract(spec_json, '$.target')=?
      ORDER BY updated_utc,id`).all(target) as { id: string }[];
    const attempts: TurnAttempt[] = [];
    for (const { id } of rows) {
      try {
        const attempt = this.get(id);
        if (attempt) attempts.push(attempt);
      } catch (err) {
        onUnreadable(id, err);
      }
    }
    return attempts;
  }

  /** Synchronous cutoff, before any transport/runtime teardown can reject. */
  /** A prompt whose recorded sends are all `not_sent` never arrived, so it is
   * unstarted and the next boot sends it whole. A later generation also needs an
   * earlier send on record, or this one marked as the original. */
  suspendBoot(ownerBoot: string): number {
    return this.db.prepare(`UPDATE turn_attempts SET state='suspended', updated_utc=?,
      prompt_started=CASE WHEN ${NEVER_SENT} THEN 0 ELSE prompt_started END
      WHERE owner_boot=? AND state='active'`).run(new Date().toISOString(), ownerBoot).changes;
  }

  /** Match executing claims by generation; keep boot-based operator recovery. */
  suspend(id: string, ownerBoot: string, generation?: number): boolean {
    return this.db.prepare(`UPDATE turn_attempts SET state='suspended', updated_utc=?,
      prompt_started=CASE WHEN ${NEVER_SENT} THEN 0 ELSE prompt_started END
      WHERE id=? AND owner_boot=? AND state='active' AND (? IS NULL OR generation=?)`)
      .run(new Date().toISOString(), id, ownerBoot, generation ?? null, generation ?? null).changes === 1;
  }

  /** Settle only live-queue claims proven superseded by a later completion.
   * Independent workers share a delivery target, not the target's session. */
  settleSupersededUnstartedAttempts(target?: string): SettledUnstartedAttempt[] {
    const settled: SettledUnstartedAttempt[] = [];
    const unstarted = this.list("active").filter(a => !a.promptStarted && !a.acpSessionId);
    if (target === undefined) {
      const waiting = new Set(unstarted.map(a => a.id));
      for (const id of this.settledSinceClaim.keys()) if (!waiting.has(id)) this.settledSinceClaim.delete(id);
    }
    for (const attempt of unstarted) {
      const key = attempt.spec?.target;
      if (!key || (target !== undefined && key !== target)) continue;
      if (attempt.spec.session === "isolated" || attempt.spec.preset || attempt.spec.agentId) {
        // Never checked, so there is nothing to collect for it.
        this.settledSinceClaim.delete(attempt.id);
        continue;
      }
      // This runs every second and reading all finished turns blocks for 400 ms,
      // so look only at what has settled since the last answer.
      const since = this.settledSinceClaim.get(attempt.id);
      if (since?.size === 0) continue;
      const laterId = this.laterQueueCompletion(key, attempt.id, attempt.updatedUtc, since);
      if (!laterId) {
        this.settledSinceClaim.set(attempt.id, new Set());
        continue;
      }
      if (!this.cancelUnstarted(attempt, UNSTARTED_SUPERSEDED_REASON)) continue;
      settled.push({ target: key, settledId: attempt.id, laterId });
    }
    return settled;
  }

  /**
   * The claim that holds `attempt` is returning before session/prompt.
   * Leaving it active is the #559 strand. Shutdown and retryable still
   * belong to the next boot. A defect stays quarantined. Superseded work
   * was never sent, so it is cancelled rather than replayed. A started
   * prompt or a bound session is unchanged — that is #428.
   */
  releaseUnstartedClaim(
    attempt: TurnAttempt,
    suspension: SuspensionClass,
    reason: string,
  ): "cancelled" | "suspended" | "stalled" | "unchanged" {
    return this.db.transaction(() => {
      const current = this.get(attempt.id);
      if (!current
        || current.generation !== attempt.generation
        || current.ownerBoot !== attempt.ownerBoot
        || current.state !== "active"
        || current.promptStarted
        || current.acpSessionId) return "unchanged";
      if (suspension === "shutdown" || suspension === "retryable") {
        this.suspend(attempt.id, attempt.ownerBoot);
        return "suspended";
      }
      if (suspension === "defect") {
        this.markStalled(attempt.id, reason);
        return "stalled";
      }
      return this.cancelUnstarted(current, reason) ? "cancelled" : "unchanged";
    }).immediate();
  }

  /** A completion whose finished time is after this claim, on the serial queue. */
  private laterQueueCompletion(target: string, id: string, claimedUtc: string,
    among?: ReadonlySet<string>): string | null {
    const row = this.db.prepare(`SELECT id FROM turn_attempts
      WHERE id != ?
        AND state = 'completed'
        AND json_extract(spec_json, '$.target') = ?
        AND COALESCE(json_extract(spec_json, '$.session'), 'live') != 'isolated'
        AND json_extract(spec_json, '$.preset') IS NULL
        AND json_extract(spec_json, '$.agentId') IS NULL
        AND typeof(json_extract(outcome_json, '$.finishedUtc')) = 'text'
        AND json_extract(outcome_json, '$.finishedUtc') > ?
        ${among ? "AND id IN (SELECT value FROM json_each(?))" : ""}
      ORDER BY json_extract(outcome_json, '$.finishedUtc'), id
      LIMIT 1`).get(id, target, claimedUtc, ...(among ? [JSON.stringify([...among])] : [])) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** One statement, so a prompt that starts between the read and the write
   * is not cancelled. `prompt_started=1` cannot match. */
  private cancelUnstarted(attempt: TurnAttempt, reason: string): boolean {
    const finishedUtc = new Date().toISOString();
    const outcome: DispatchResult = {
      id: attempt.id, target: attempt.spec.target, status: "failed", workerStatus: "failed",
      error: reason, suppressedOnward: true,
      kind: attempt.spec.kind, correlationId: attempt.spec.correlationId,
      returnTo: attempt.spec.returnTo, targetPlatform: attempt.spec.targetPlatform, returnToPlatform: attempt.spec.returnToPlatform, reportBack: attempt.spec.reportBack, chainId: attempt.spec.chainId, finishedUtc,
    };
    return this.settled(attempt.id, this.db.prepare(`UPDATE turn_attempts SET state='cancelled', reply_audio_json=NULL, outcome_json=?, updated_utc=?
      WHERE id=? AND generation=? AND state='active' AND prompt_started=0 AND acp_session_id IS NULL`)
      .run(JSON.stringify(outcome), finishedUtc, attempt.id, attempt.generation).changes === 1);
  }

  /** Explicit cancellation may win against suspension, never against captured completion. */
  cancel(id: string, reason = "cancelled by operator", suppressedOnward = true, expectedSuspension?: TurnAttempt, settlement?: Settlement): boolean {
    return this.settled(id, this.db.transaction(() => {
      const a = this.get(id);
      if (!a || (a.state !== "pending" && a.state !== "active" && a.state !== "suspended")) return false;
      if (expectedSuspension && (a.id !== expectedSuspension.id || a.state !== "suspended" || a.generation !== expectedSuspension.generation
        || a.ownerBoot !== expectedSuspension.ownerBoot || a.remoteRecovery || a.runtimeOwner)) return false;
      const outcome: DispatchResult = {
        id, target: a.spec.target, targetPlatform: a.spec.targetPlatform, status: "failed", workerStatus: "failed",
        error: reason, suppressedOnward,
        kind: a.spec.kind, correlationId: a.spec.correlationId,
        returnTo: suppressedOnward ? a.spec.returnTo : a.spec.returnTo ?? a.spec.originThreadRef ?? a.spec.target,
        returnToPlatform: suppressedOnward || a.spec.returnTo ? a.spec.returnToPlatform : a.spec.originPlatform ?? a.spec.targetPlatform,
        reportBack: suppressedOnward ? a.spec.reportBack : true, chainId: a.spec.chainId, finishedUtc: new Date().toISOString(),
      };
      return this.db.prepare(`UPDATE turn_attempts SET state='cancelled', reply_audio_json=NULL, outcome_json=?, updated_utc=?
        WHERE id=? AND state IN ('pending','active','suspended')`)
        .run(JSON.stringify(outcome), outcome.finishedUtc, id).changes === 1;
    }).immediate(), settlement);
  }

  /**
   * Settle only work tied to the exact conversation an operator replaced.
   *
   * #580: broad target-only cancellation would discard a newer session's
   * work; broad ACP-only cancellation could cross threads if an adapter ever
   * reused an id. Both predicates are required. Runtime failures never call
   * this method, so timeout and warm-eviction recovery remain visible.
   */
  settleOperatorSessionReplacement(target: string, acpSessionId: string, settlement?: Settlement): string[] {
    if (!target || !acpSessionId) return [];
    const rows = this.db.prepare(`SELECT id FROM turn_attempts
      WHERE state IN ('pending','active','suspended')
        AND acp_session_id=?
        AND json_extract(spec_json, '$.target')=?
      ORDER BY id`).all(acpSessionId, target) as { id: string }[];
    const settled: string[] = [];
    for (const { id } of rows) {
      // The reset ends the work, not a caller's wait for it: a requested report is still owed.
      const spec = this.get(id)?.spec;
      const owed = Boolean(spec && (spec.chainId || (spec.returnTo && spec.reportBack !== false)));
      if (this.cancel(id, OPERATOR_SESSION_REPLACED_REASON, !owed, undefined, settlement)) settled.push(id);
    }
    return settled;
  }

  /** The session id keeps this to one conversation's rows, which are indexed. */
  findByRemoteSlot(location: string, slot: number, acpSessionId: string, submissionId?: string): TurnAttempt | null {
    const row = this.db.prepare(`SELECT id FROM turn_attempts
      WHERE acp_session_id=?
        AND json_extract(runtime_json, '$.remoteRecovery.location')=?
        AND json_extract(runtime_json, '$.remoteRecovery.slot')=?
        AND (? IS NULL OR json_extract(runtime_json, '$.remoteRecovery.submissionId')=?)
      ORDER BY updated_utc DESC LIMIT 1`)
      .get(acpSessionId, location, slot, submissionId ?? null, submissionId ?? null) as { id: string } | undefined;
    return row ? this.get(row.id) : null;
  }

  /** An unsent arm is abandoned once its turn finished or a later generation took over. */
  hasAbandonedRecoveryArm(target: string, acpSessionId: string, submissionId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM turn_attempts AS attempt
      JOIN json_each(attempt.runtime_json, '$.submissions') AS submission
      WHERE attempt.acp_session_id=?
        AND json_extract(attempt.spec_json, '$.target')=?
        AND json_extract(submission.value, '$.id')=?
        AND json_extract(submission.value, '$.acpSessionId')=attempt.acp_session_id
        AND (json_extract(submission.value, '$.generation')<attempt.generation
          OR (json_extract(submission.value, '$.generation')=attempt.generation
            AND attempt.state IN ('completed','cancelled')))
        AND json_extract(submission.value, '$.phase')='intent'
        AND json_extract(submission.value, '$.outcome')='not_sent'
        AND json_extract(submission.value, '$.acceptance.reason')='rpc_never_invoked'
        AND json_extract(submission.value, '$.rpcInvokedUtc') IS NULL
      LIMIT 1`).get(acpSessionId, target, submissionId) !== undefined;
  }

  /** Suspended turns for `/seam workflows`. */
  listWorkflowAttempts(state: "suspended", target?: string, id?: string): TurnAttempt[] {
    return this.readSelected(this.db.prepare(`SELECT id FROM turn_attempts WHERE state=?
      ${target ? "AND (NOT json_valid(spec_json) OR json_extract(CASE WHEN json_valid(spec_json) THEN spec_json END, '$.target')=?)" : ""}
      ${id ? "AND id=?" : ""}
      ORDER BY id`).all(state, ...(target ? [target] : []), ...(id ? [id] : [])) as { id: string }[]);
  }

  /** Finished turns `/seam workflows` can display; delivered history stays in SQL.
   * Reads only what a row shows: decoding each in full took longer than finding them. */
  listWorkflowCompletions(target?: string, id?: string): CompletedWorkflowAttempt[] {
    const spec = (path: string) => `CASE WHEN json_valid(spec_json) THEN json_extract(spec_json, '${path}') END`;
    const readable = ["runtime_json", "outcome_json", "status_card_state_json", "delivery_payload_json",
      "reply_audio_json", "resume_lookup_json"].map(c => `(${c} IS NULL OR ${c}='' OR json_valid(${c}))`);
    const rows = this.db.prepare(`SELECT id, source, acp_session_id, updated_utc, delivery_done, delivery_channel,
        delivery_abandoned_reason, delivery_uncertain_reason, ${spec("$.target")} AS target,
        ${spec("$.correlationId")} AS correlation_id,
        json_valid(spec_json) AND ${readable.join(" AND ")} AS readable
      FROM turn_attempts WHERE state='completed' AND CASE
        WHEN delivery_abandoned_reason IS NOT NULL THEN delivery_abandoned_reason != ''
        WHEN delivery_uncertain_reason IS NOT NULL THEN delivery_uncertain_reason != ''
        ELSE delivery_done IS NOT 1 END
      ${target ? "AND (NOT json_valid(spec_json) OR json_extract(CASE WHEN json_valid(spec_json) THEN spec_json END, '$.target')=?)" : ""}
      ${id ? "AND id=?" : ""}
      ORDER BY id`).all(...(target ? [target] : []), ...(id ? [id] : [])) as (Pick<TurnAttemptRow,
        "id" | "source" | "acp_session_id" | "updated_utc" | "delivery_done" | "delivery_channel"
        | "delivery_abandoned_reason" | "delivery_uncertain_reason">
        & { target: string; correlation_id: string | null; readable: number })[];
    // A full decode of an unreadable row reports why.
    return rows.flatMap((row): CompletedWorkflowAttempt[] => !row.readable ? this.readSelected([row]) : [{
      id: row.id, source: row.source, acpSessionId: row.acp_session_id, updatedUtc: row.updated_utc,
      deliveryDone: row.delivery_done === 1, deliveryChannel: row.delivery_channel,
      deliveryAbandonedReason: row.delivery_abandoned_reason, deliveryUncertainReason: row.delivery_uncertain_reason,
      spec: { target: row.target, ...(row.correlation_id !== null ? { correlationId: row.correlation_id } : {}) },
    }]);
  }

  /** Completed SQL attempts also suppress obsolete legacy ledger rows. */
  hasWorkflowAttempt(id: string, target?: string): boolean {
    const exists = this.db.prepare(`SELECT 1 FROM turn_attempts WHERE id=? AND state IN ('completed','suspended')
      ${target ? "AND json_valid(spec_json) AND json_extract(CASE WHEN json_valid(spec_json) THEN spec_json END, '$.target')=?" : ""}`)
      .get(id, ...(target ? [target] : []));
    if (!exists) return false;
    // Only overlapping legacy rows need this read; unreadable modern rows did
    // not suppress them in the original inventory either.
    try { return this.get(id) !== null; }
    catch (err) {
      console.error("dispatch: unreadable SQL attempt; other attempts remain available", id, err);
      return false;
    }
  }

  listScheduledOutputCandidates(state: "cancelled" | "completed"): TurnAttempt[] {
    return this.readSelected(this.db.prepare(`SELECT a.id FROM turn_attempts a
      JOIN scheduled_occurrences o ON o.id=a.id
      WHERE a.source='schedule' AND a.state=? AND ${state === "cancelled" ? "o.settled IS NOT 1"
        : `(o.settled IS NOT 1 OR (a.delivery_done IS NOT 1 AND COALESCE(a.delivery_abandoned_reason,'')=''
          AND COALESCE(a.delivery_uncertain_reason,'')=''))`}
      ORDER BY a.id`).all(state) as { id: string }[]);
  }

  /** Finished dispatches whose card never had a final edit acknowledged. */
  listUnpaintedCards(): TurnAttempt[] {
    return this.readSelected(this.db.prepare(`SELECT id FROM turn_attempts
      WHERE source='dispatch' AND state IN ('completed','cancelled') AND status_card_message IS NOT NULL
        AND CASE WHEN json_valid(status_card_state_json)
          THEN json_extract(status_card_state_json,'$.status.input.state') END IN ('Working','Waiting')
      ORDER BY id`).all() as { id: string }[]);
  }

  listInboundOutputCandidates(state: "cancelled" | "completed", unfinished: readonly string[] = []): TurnAttempt[] {
    return this.readSelected(this.db.prepare(`SELECT a.id FROM turn_attempts a
      JOIN inbound_admissions i ON i.message_id=substr(a.id,9)
      WHERE a.source='inbound' AND a.state=? AND ${state === "cancelled"
        ? "(i.state IN ('pending','running') OR a.id IN (SELECT value FROM json_each(?)))"
        : `a.delivery_done IS NOT 1 AND a.outcome_json IS NOT NULL
          AND (NOT json_valid(a.spec_json) OR i.channel_ref=json_extract(CASE WHEN json_valid(a.spec_json) THEN a.spec_json END,'$.target'))`}
      ORDER BY a.id`).all(state, ...(state === "cancelled" ? [JSON.stringify(unfinished)] : [])) as { id: string }[]);
  }

  /** Check the caller's SQL ledger predicate before reading private outcome JSON. */
  listCompletionProjections(needsProjection: (id: string) => boolean,
    onUnreadable: (id: string, err: unknown) => void): TurnAttempt[] {
    const ids = this.db.prepare(`SELECT id FROM turn_attempts
      WHERE source='dispatch' AND state IN ('completed','cancelled')
      ORDER BY CASE state WHEN 'completed' THEN 0 ELSE 1 END,id`).all() as { id: string }[];
    const selected = ids.filter(({ id }) => {
      try { return needsProjection(id); }
      catch (err) { onUnreadable(id, err); return false; }
    });
    return this.readSelected(selected, onUnreadable);
  }

  private readSelected(ids: { id: string }[], onUnreadable: (id: string, err: unknown) => void =
    (id, err) => console.error("dispatch: unreadable SQL attempt; other attempts remain available", id, err)): TurnAttempt[] {
    const attempts: TurnAttempt[] = [];
    for (const { id } of ids) {
      try { const a = this.get(id); if (a) attempts.push(a); }
      catch (err) { onUnreadable(id, err); }
    }
    return attempts;
  }

  list(state: TurnAttempt["state"], onUnreadable?: (id: string, err: unknown) => void): TurnAttempt[] {
    return this.readSelected(this.db.prepare("SELECT id FROM turn_attempts WHERE state=? ORDER BY id")
      .all(state) as { id: string }[], onUnreadable);
  }
}
