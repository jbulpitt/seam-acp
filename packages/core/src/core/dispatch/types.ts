/**
 * Operator-dispatch bridge — on-disk contract.
 *
 * A trusted operator process drops a JSON "dispatch spec" into
 * `<DATA_DIR>/dispatch/pending/`; `DispatchWatcher` picks it up, runs one
 * programmatic turn in the target Discord thread via `Orchestrator.injectTurn`,
 * and writes the captured output to `<DATA_DIR>/dispatch/done/`.
 *
 * Auth is the filesystem: anything that can write to the dispatch dir is
 * operator-trusted by construction. There is deliberately no token here.
 */
import { z } from "zod";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { access, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import type { DelegationKind } from "../types.js";
import { parseDispatchWorker } from "../location.js";
import type { ChannelRef } from "../../platforms/chat-adapter.js";
import type { TurnAuthor } from "../turn-authors.js";

export interface SelfMigrationDispatchTarget {
  agent: string;
  model: string;
  effort?: string;
  previousAgent: string;
  previousModel: string;
  previousSessionId: string;
  inheritSelection?: boolean;
}

/** How the dispatched turn acquires its ACP session — see `InjectTurnOptions`. */
export type DispatchSessionMode = "live" | "isolated";

/** `pending/<id>.json`. The **filename stem is the canonical id** — see
 *  `parseDispatchSpec`. */
export interface DispatchSpec {
  id: string;
  /** Bare thread/Space id to dispatch into (the worker). */
  target: string;
  /** Explicit platform for new cross-platform routes; omitted keeps legacy bare lookup. */
  targetPlatform?: string;
  /** Reply destination may be a topic of a root-bound Chat session. */
  deliveryChannel?: ChannelRef;
  /** Cached parked audio stays with its durable admission until ordinary STT runs. */
  voiceNotes?: {
    speakerLabel: string;
    attachments: Array<{ filename: string; contentType: string; size: number; url: string; voiceSourceUrl?: string; speakerName?: string }>;
  };
  /** Parked files: read from parked storage and written on the agent's host when the turn runs. */
  files?: Array<{ filename: string; storageName: string; storageId: string; authorName?: string }>;
  /** The people whose queued words this turn carries; its permissions are the most limited one's. */
  authors?: TurnAuthor[];
  /** Started by a restricted turn: it runs, and its tool calls are judged, as one. */
  restricted?: boolean;
  prompt: string;
  /** `prompt` is one person's queued slash command: it goes without the preamble if the agent advertises it. */
  agentCommand?: boolean;
  session: DispatchSessionMode;
  /** Run next after the active turn; any session reset waits for this dispatch. */
  interrupt?: { fresh: boolean };
  /** Sole human allowed to answer native async questions. Server-stamped from
   * the requesting turn (or explicitly supplied by the trusted spool operator),
   * never a model tool argument. Frozen with the attempt across restart. */
  responderUserId?: string;
  /** Isolated runs only — a live run inherits the thread's own model/effort. */
  model?: string;
  effort?: string;
  cwd?: string;
  /** Dispatch to a reusable stateless preset worker by name instead of the
   *  target thread's own session — forces an isolated run under the preset's
   *  agent/model/effort/cwd + instructions (cold-start identity). #23. */
  preset?: string;
  /**
   * Host this worker should run on (D10 / #84). `"local"` or omitted ⇒
   * loopback. A bridge id is passed to `markSessionBridge` before spawn.
   * `agentId@location` as a worker target is parsed into this + `agentId`.
   */
  location?: string;
  /** Isolated worker agent when the target is `agentId@location` rather than a preset. */
  agentId?: string;
  correlationId?: string;
  /** When set, after this turn completes the runtime auto-dispatches the
   *  captured output back into this thread (report-back). */
  returnTo?: string;
  returnToPlatform?: string;
  /** Skip report-back delivery only; the worker still settles and shows its result. Default true. */
  reportBack?: boolean;
  /**
   * Card observability (#153). The thread this dispatch's work came FROM, when
   * it is not simply `returnTo`. A handoff's origin IS its `returnTo` (the
   * delegator) unless returnTo overrides delivery; a **report-back** sets it to the
   * worker thread whose output is being delivered, which `returnTo` cannot
   * express (a report-back has no returnTo — it IS the return).
   */
  originThreadRef?: string;
  originPlatform?: string;
  /**
   * Card observability (#153 / #203). The prompt that ORIGINATED this work,
   * when it differs from `prompt` or when `prompt` is the execution body
   * rather than the display text. A report-back's own `prompt` is the worker's
   * wrapped output; a wake/watch stores the raw scheduled prompt here so the
   * card never excerpts generated harness provenance.
   */
  originPrompt?: string;
  /**
   * Generated wake/watch provenance (#203). Folded into the single runtime
   * `<seam-harness>` preamble by `dispatchInjectTurn`. Never used as card
   * excerpt text. Absent on handoff/report-back and on legacy framed specs.
   */
  harnessProvenance?: string[];
  /** Ledger classification; defaults to "handoff". The report-back
   *  re-injection sets "report_back"; a fired wake (#59) sets "wake"; a fired
   *  watch (#60) sets "watch"; an agent-triggered compaction sets "compact";
   *  a parked prompt firing after a remote-bridge reconnect (#88) sets "parked". */
  kind?: DelegationKind;
  /** Internal-only target snapshot for a self-directed post-turn migration. */
  migration?: SelfMigrationDispatchTarget;
  /**
   * migrate_self only (#214). When true, after the staged identity is applied
   * the destination session is rebuilt from Discord history, then `prompt`
   * (the manifest) runs as the next live turn. Default/omitted: the manifest
   * is the replacement session's first prompt and Rebuild is not called.
   */
  rebuild?: boolean;
  /** Trusted human attribution. These three fields are an all-or-nothing tuple
   *  accepted only for the internal `thread_voice` kind. */
  authorId?: string;
  authorName?: string;
  /** V2 console authority; optional only for recoverable legacy V1 artifacts. */
  voiceConsoleId?: string;
  /** V2 immutable binding authority. */
  voiceConsoleBindingId?: string;
  /** V1 session id or V2 binding id. */
  threadVoiceSessionId?: string;
  /** Compact-kind specs only: which history the pipeline reads — "session"
   *  (the raw session JSONL, the default) or "discord" (reconstructed from the
   *  full Discord thread). Ignored for every other kind. */
  compactSource?: "session" | "discord";
  /** Wake self-renewal depth (#59). Set only on wake-kind specs so the turn
   *  knows its chain depth while it runs — a wake armed *during* this turn
   *  inherits `wakeChainDepth + 1`, and the chain-depth cap (D8) trips past a
   *  threshold. Absent/0 for every non-wake dispatch. */
  wakeChainDepth?: number;
  /** Durable multi-hop chain id (#25). When set, on completion the runtime
   *  advances the chain (pipe this hop's output into the next hop, or deliver
   *  the final output to the chain's origin) instead of the normal `returnTo`
   *  report-back. */
  chainId?: string;
  /** Live-visibility toggle. When absent or `true` (the default), the runtime
   *  posts a start indicator into the target thread and progressively streams
   *  the worker's agent-text into it as it runs. When `false`, the run stays
   *  quiet — the indicator still posts, but the body is captured silently and
   *  posted once at the end (the escape hatch for a single clean artifact).
   *  Report-back / chain delivery of the FULL captured text is unaffected
   *  either way — streaming is purely about live visibility in the run's own
   *  target thread. */
  stream?: boolean;
  /** Handoff feedback channel (#62/#65). When true, the worker's prompt gets a
   *  standing instruction to poll its OWN inbox after each discrete step/item
   *  (and at least every 1–2 minutes) for mid-task steering from its delegator —
   *  a cooperative, opt-in-per-handoff channel that never cancels or restarts
   *  the turn (contrast the preemptive `steer` path). Absent/false → the prompt
   *  is untouched and behavior is unchanged. */
  watchFeedback?: boolean;
  /**
   * Set by recoverStale when a crash leftover is re-enqueued (#76). The
   * dispatcher then substitutes prompt → "continue" and session acquisition
   * → loadSession(recordedAcpSessionId) instead of replaying the brief.
   */
  resume?: boolean;
  /** Report-backs sharing one turn: the leader lists the others, whose prompts
   *  its own now includes, and each of them names the leader until it settles.
   *  Written by the dispatch watcher; never read from a spec file. */
  reportBatch?: string[];
  batchedInto?: string;
  createdUtc: string;
}

/** Most report text put into one shared turn. One larger report goes alone. */
export const REPORT_BATCH_MAX_CHARS = 40_000;

/** Whether two waiting report-backs can run as one turn. */
export function sharesReportTurn(first: DispatchSpec, next: DispatchSpec): boolean {
  return [first, next].every(s => s.kind === "report_back" && s.session === "live" && !s.interrupt) &&
    Boolean(first.restricted) === Boolean(next.restricted) &&
    first.targetPlatform === next.targetPlatform &&
    isDeepStrictEqual(first.deliveryChannel, next.deliveryChannel);
}

/** Each prompt keeps its own block, which names its worker and correlation id. */
export function reportBatchPrompt(prompts: readonly string[]): string {
  return [`${prompts.length} reports arrived while you were busy. They are delivered together, ` +
    `oldest first; handle each one.`, ...prompts].join("\n\n");
}

/** What the card of a turn that carried several report-backs says when it ends. */
export function deliveredReports(spec: Pick<DispatchSpec, "reportBatch">, stopReason?: string): string | undefined {
  return spec.reportBatch && stopReason === "end_turn" ? `Delivered ${spec.reportBatch.length + 1} reports` : undefined;
}

/** A failed worker turn can still have useful partial output. */
export class DispatchTurnError extends Error {
  constructor(
    message: string,
    readonly output: string,
    readonly stopReason = "",
    readonly workerStatus: "completed" | "failed" | "timed_out" = "failed",
    readonly workerError?: string,
    readonly completionPending = false,
    /**
     * #67: this turn was preemptively cancelled, so the live path delivered
     * NOTHING onward on purpose. Carried here because the done-file still
     * records the spec's `returnTo`/`chainId`, and boot replay would otherwise
     * read that routing as an undelivered report-back and send it.
     */
    readonly suppressedOnward = false
  ) {
    super(message);
    this.name = "DispatchTurnError";
  }
}

/** `done/<id>.json`. Written exactly once per spec, atomically. */
export interface DispatchResult {
  id: string;
  status: "completed" | "failed";
  /** ACP stop reason, when the turn completed. */
  stopReason?: string;
  /** Captured agent text. Present on success; may be partial on failure. */
  output?: string;
  /** Failure reason. Absent on success. */
  error?: string;
  /** The agent turn's outcome when completion delivery failed afterwards. */
  workerStatus?: "completed" | "failed" | "timed_out";
  /** The agent's own error, kept distinct from a completion-delivery failure. */
  workerError?: string;
  /** A durable side effect failed after the agent turn and must be replayed. */
  completionError?: string;
  target: string;
  /** Explicit platform for new cross-platform routes; omitted keeps legacy bare lookup. */
  targetPlatform?: string;
  correlationId?: string;
  finishedUtc: string;
  /**
   * #174 replay fields. The done-file is the only durable record that survives
   * the process, but completion has side effects the ledger owns — a
   * report-back enqueue and a chain advance. If the store closes before those
   * run (shutdown race), boot reconciliation has to replay them from here, so
   * the file must carry the *routing* the spec knew and the result does not.
   *
   * All optional, and a done-file written before #174 carries none of them.
   * Such a file is NOT ignored — an earlier version of this comment claimed it
   * was, which stopped being true once reconciliation started reading the
   * ledger. It is judged by the ledger row's `kind` instead: kinds that owe
   * nothing onward terminalize, while delivery-bearing kinds without an
   * explicit `returnTo` or `chainId` stay non-terminal rather than being routed
   * by guesswork. See `completionRoute`.
   */
  returnTo?: string;
  returnToPlatform?: string;
  reportBack?: boolean;
  chainId?: string;
  /**
   * The spec's kind, because `returnTo` alone does NOT identify a delivery
   * route. `kind: "compact"` stamps the ACTOR thread into `returnTo` and is an
   * early-return branch of `dispatchInjectTurn` with its own result card — a
   * replay that saw only `returnTo` would post it a report-back it never had.
   * `ingest` and `thread_voice` are likewise self-delivering.
   */
  kind?: DelegationKind;
  /** `spec.prompt` (clamped) — the originating ask, for the report-back card. */
  originPrompt?: string;
  /**
   * #67 × #174: the live path deliberately delivered nothing onward because an
   * interrupt cancelled this turn and already issued a replacement directive.
   *
   * Without this the routing above is indistinguishable from an undelivered
   * completion, so boot replay would enqueue exactly the report-back (or chain
   * advance) the interrupt suppressed — the stale answer arriving after the
   * directive that replaced it.
   */
  suppressedOnward?: boolean;
  /**
   * Stateless handoff card: the live path wrote the report-back onto the
   * Done embed (Result section) instead of enqueueing a `kind: "report_back"`
   * turn. Replay must terminalize, not inject a second caller turn.
   */
  inlinedReportBack?: boolean;
}

/**
 * Spec validation. `id` is intentionally *not* trusted from the file body —
 * `parseDispatchSpec` overwrites it with the filename stem, so `done/<id>.json`
 * always lands where the operator (and `seam-dispatch --wait`) is looking, even
 * if the body's `id` field disagrees or is missing.
 */
export const DispatchSpecSchema = z.object({
  responderUserId: z.string().optional(),
  id: z.string().optional(),
  target: z.string().min(1, "target (a thread or Space id) is required"),
  targetPlatform: z.string().min(1).optional(),
  deliveryChannel: z.object({ platform: z.string().min(1), id: z.string().min(1), parentId: z.string().optional() }).optional(),
  voiceNotes: z.object({ speakerLabel: z.string(), attachments: z.array(z.object({
    filename: z.string(), contentType: z.string(), size: z.number(), url: z.string(), voiceSourceUrl: z.string().optional(),
    speakerName: z.string().optional(),
  })) }).optional(),
  files: z.array(z.object({ filename: z.string(), storageName: z.string(), storageId: z.string(), authorName: z.string().optional() })).optional(),
  authors: z.array(z.object({ id: z.string(), name: z.string().nullable() })).optional(),
  restricted: z.boolean().optional(),
  prompt: z.string().min(1, "prompt is required"),
  agentCommand: z.boolean().optional(),
  session: z.enum(["live", "isolated"]).default("live"),
  interrupt: z.object({ fresh: z.boolean() }).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  preset: z.string().min(1).optional(),
  location: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  correlationId: z.string().min(1).optional(),
  returnTo: z.string().min(1).optional(),
  returnToPlatform: z.string().min(1).optional(),
  reportBack: z.boolean().optional(),
  originThreadRef: z.string().min(1).optional(),
  originPlatform: z.string().min(1).optional(),
  originPrompt: z.string().min(1).optional(),
  harnessProvenance: z.array(z.string()).optional(),
  kind: z.enum(["handoff", "forward", "report_back", "scheduled", "wake", "watch", "peek", "compact", "parked", "choice", "ingest", "migrate_self", "thread_voice"]).optional(),
  rebuild: z.boolean().optional(),
  migration: z.object({
    agent: z.string().min(1),
    model: z.string().min(1),
    effort: z.string().min(1).optional(),
    previousAgent: z.string().min(1),
    previousModel: z.string().min(1),
    previousSessionId: z.string(),
    inheritSelection: z.boolean().optional(),
  }).optional(),
  authorId: z.string().min(1).optional(),
  authorName: z.string().min(1).optional(),
  voiceConsoleId: z.string().min(1).optional(),
  voiceConsoleBindingId: z.string().min(1).optional(),
  threadVoiceSessionId: z.string().min(1).optional(),
  compactSource: z.enum(["session", "discord"]).optional(),
  wakeChainDepth: z.number().int().min(0).optional(),
  chainId: z.string().min(1).optional(),
  stream: z.boolean().optional(),
  watchFeedback: z.boolean().optional(),
  resume: z.boolean().optional(),
  createdUtc: z.string().optional(),
}).superRefine((value, ctx) => {
  if (value.kind === "migrate_self") {
    if (!value.migration) {
      ctx.addIssue({
        code: "custom",
        path: ["migration"],
        message: "migrate_self requires a validated migration target snapshot",
      });
    }
    if (value.session !== "live") {
      ctx.addIssue({
        code: "custom",
        path: ["session"],
        message: "migrate_self dispatches must use the live session",
      });
    }
  } else if (value.migration !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["migration"],
      message: "migration target metadata is accepted only for kind migrate_self",
    });
  }
  if (value.rebuild === true && value.kind !== "migrate_self") {
    ctx.addIssue({
      code: "custom",
      path: ["rebuild"],
      message: "rebuild is accepted only for kind migrate_self",
    });
  }
  const trusted = [
    value.authorId,
    value.authorName,
    value.voiceConsoleId,
    value.voiceConsoleBindingId,
    value.threadVoiceSessionId,
  ];
  if (value.kind === "thread_voice") {
    const hasV2Authority =
      value.voiceConsoleId !== undefined || value.voiceConsoleBindingId !== undefined;
    const hasLegacyAuthority = value.threadVoiceSessionId !== undefined;
    const missingAuthority = hasV2Authority
      ? !value.authorId || !value.authorName || !value.voiceConsoleId || !value.voiceConsoleBindingId
      : !value.authorId || !value.authorName || !value.threadVoiceSessionId;
    if (missingAuthority) {
      ctx.addIssue({
        code: "custom",
        path: [hasV2Authority ? "voiceConsoleBindingId" : "threadVoiceSessionId"],
        message:
          "thread_voice requires authorId/authorName plus either voiceConsoleId/voiceConsoleBindingId or legacy threadVoiceSessionId",
      });
    }
    if (hasV2Authority && hasLegacyAuthority) {
      ctx.addIssue({
        code: "custom",
        path: ["threadVoiceSessionId"],
        message: "thread_voice authority must use either V2 console/binding ids or a legacy session id, not both",
      });
    }
    if (value.session !== "live") {
      ctx.addIssue({
        code: "custom",
        path: ["session"],
        message: "thread_voice dispatches must use the live session",
      });
    }
  } else if (trusted.some((field) => field !== undefined)) {
    ctx.addIssue({
      code: "custom",
      path: ["authorId"],
      message: "trusted speaker metadata is accepted only for kind thread_voice",
    });
  }
});

/** Parse + validate a spec file body. Throws with a readable message on
 *  malformed JSON or a schema violation; the watcher turns that into a
 *  `failed` done-file rather than retrying a file that can never succeed. */
export function parseDispatchSpec(id: string, raw: string): DispatchSpec {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`malformed JSON: ${(err as Error).message}`);
  }
  const parsed = DispatchSpecSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`invalid dispatch spec: ${issues}`);
  }
  const d = parsed.data;
  return {
    id,
    target: d.target,
    ...(d.targetPlatform ? { targetPlatform: d.targetPlatform } : {}),
    ...(d.deliveryChannel ? { deliveryChannel: d.deliveryChannel } : {}),
    ...(d.voiceNotes ? { voiceNotes: d.voiceNotes } : {}),
    ...(d.files ? { files: d.files } : {}),
    ...(d.authors ? { authors: d.authors } : {}),
    ...(d.restricted ? { restricted: true } : {}),
    prompt: d.prompt,
    ...(d.agentCommand ? { agentCommand: true } : {}),
    session: d.session,
    ...(d.model ? { model: d.model } : {}),
    ...(d.effort ? { effort: d.effort } : {}),
    ...(d.cwd ? { cwd: d.cwd } : {}),
    ...(d.preset ? { preset: d.preset } : {}),
    ...(d.location ? { location: d.location } : {}),
    ...(d.agentId ? { agentId: d.agentId } : {}),
    ...(d.correlationId ? { correlationId: d.correlationId } : {}),
    ...(d.returnTo ? { returnTo: d.returnTo } : {}),
    ...(d.returnToPlatform ? { returnToPlatform: d.returnToPlatform } : {}),
    ...(d.reportBack !== undefined ? { reportBack: d.reportBack } : {}),
    ...(d.originThreadRef ? { originThreadRef: d.originThreadRef } : {}),
    ...(d.originPlatform ? { originPlatform: d.originPlatform } : {}),
    ...(d.originPrompt ? { originPrompt: d.originPrompt } : {}),
    ...(d.harnessProvenance && d.harnessProvenance.length > 0
      ? { harnessProvenance: d.harnessProvenance }
      : {}),
    ...(d.kind ? { kind: d.kind } : {}),
    ...(d.rebuild === true ? { rebuild: true } : {}),
    ...(d.migration ? { migration: d.migration } : {}),
    ...(d.authorId ? { authorId: d.authorId } : {}),
    ...(d.responderUserId ? { responderUserId: d.responderUserId } : {}),
    ...(d.authorName ? { authorName: d.authorName } : {}),
    ...(d.voiceConsoleId ? { voiceConsoleId: d.voiceConsoleId } : {}),
    ...(d.voiceConsoleBindingId ? { voiceConsoleBindingId: d.voiceConsoleBindingId } : {}),
    ...(d.threadVoiceSessionId ? { threadVoiceSessionId: d.threadVoiceSessionId } : {}),
    ...(d.compactSource ? { compactSource: d.compactSource } : {}),
    ...(d.wakeChainDepth !== undefined ? { wakeChainDepth: d.wakeChainDepth } : {}),
    ...(d.chainId ? { chainId: d.chainId } : {}),
    ...(d.stream !== undefined ? { stream: d.stream } : {}),
    ...(d.watchFeedback !== undefined ? { watchFeedback: d.watchFeedback } : {}),
    ...(d.interrupt !== undefined ? { interrupt: d.interrupt } : {}),
    ...(d.resume !== undefined ? { resume: d.resume } : {}),
    createdUtc: d.createdUtc ?? new Date().toISOString(),
  };
}

/**
 * The fields on which a queued copy of a job differs from its saved row. The
 * row holds the producer's object and a queued file is read through the parser,
 * so the row is read the same way first: key order, defaults and omitted false
 * values are not differences. `createdUtc` (stamped when a file omits it) and
 * `resume` (set from the row) don't change what runs.
 */
export function dispatchSpecConflicts(saved: DispatchSpec, queued: DispatchSpec): string[] {
  let parsed = saved;
  try { parsed = parseDispatchSpec(saved.id, JSON.stringify(saved)); }
  catch { /* A row the parser rejects is compared as it is. */ }
  const fields = new Set([...Object.keys(parsed), ...Object.keys(queued)] as Array<keyof DispatchSpec>);
  return [...fields].filter(field => field !== "createdUtc" && field !== "resume" &&
    !isDeepStrictEqual(parsed[field], queued[field]));
}

/** The standing instruction appended to a `watchFeedback` handoff's worker
 *  prompt (#62/#65). Motivates the worker to poll its OWN inbox after each
 *  discrete step/item (not once at a vague "halfway" checkpoint) so its
 *  delegator can push mid-task steering it absorbs WITHOUT a cancel or restart.
 *  Wording is kept here (one place) so it stays tunable. */
export const WATCH_FEEDBACK_INSTRUCTION =
  "After each discrete step or item you complete, call `poll_inbox` before " +
  "starting the next. Also poll at the start of the turn, and at least every " +
  "1–2 minutes of work if a step runs long. Do not poll in a tight loop or " +
  "after every individual tiny tool call — once per completed item/step is " +
  "enough. If poll_inbox returns guidance, incorporate it into your current " +
  "plan before continuing — you do not need to restart. If poll_inbox returns " +
  "a PRIORITY item, stop your current approach immediately and reorient to it, " +
  "even mid-task.";

/** Append the `watchFeedback` standing instruction to an already-assembled
 *  worker prompt when the spec opts in (#62); otherwise return it verbatim.
 *  Applied AFTER any preset-identity prepend so the polling instruction is the
 *  final thing the worker reads. This is exactly what `dispatchInjectTurn`
 *  composes for the dispatched prompt. */
export function applyWatchFeedback(prompt: string, watchFeedback?: boolean): string {
  if (!watchFeedback) return prompt;
  return `${prompt}\n\n${WATCH_FEEDBACK_INSTRUCTION}`;
}

/** Prepend a preset worker's identity to its cold-start prompt (#23/#72). When a
 *  preset runs as a stateless handoff/dispatch worker it has no session history,
 *  so its `instructions` ARE its personality — they are injected here as a
 *  `<seam-worker-identity name="…">…</seam-worker-identity>` block ahead of the
 *  task prompt. No instructions ⇒ the prompt is returned verbatim. Kept as a pure
 *  function (one place) so the exact injection is unit-testable end-to-end, and
 *  `dispatchInjectTurn` composes it with `applyWatchFeedback` (identity first,
 *  polling instruction last). */
export function applyPresetIdentity(
  prompt: string,
  preset?: { name: string; instructions: string | null } | null
): string {
  if (!preset?.instructions) return prompt;
  return `<seam-worker-identity name="${preset.name}">\n${preset.instructions}\n</seam-worker-identity>\n\n${prompt}`;
}

/**
 * Where a dispatched turn's card should say the work came from (#153), as raw
 * refs — resolving those to display names is the platform's job.
 *
 * `threadRef` is the explicit `originThreadRef` when the spec carries one (a
 * report-back naming its worker), else `returnTo` (a handoff's delegator).
 * `prompt` is the ORIGINATING prompt when the spec carries one, else this
 * dispatch's own prompt. Pure, so the precedence is unit-testable.
 */
export function dispatchOriginRefs(spec: DispatchSpec): {
  threadRef?: string;
  prompt: string;
} {
  const threadRef = spec.originThreadRef ?? spec.returnTo;
  return {
    ...(threadRef ? { threadRef } : {}),
    prompt: dispatchDisplayPrompt(spec),
  };
}

/** Exact first-line prefixes of generated wake/watch harness blocks (#203).
 *  Kind-gated legacy recovery matches these, not any caller-authored tag. */
export const LEGACY_WAKE_HARNESS_PREFIX =
  "This is a wake YOU scheduled for yourself — not a message from the user.";
export const LEGACY_WATCH_FIRE_HARNESS_PREFIX =
  "A watch YOU registered just fired — this is not a message from the user.";
export const LEGACY_WATCH_EXPIRY_HARNESS_PREFIX =
  "A watch YOU registered has EXPIRED without being cancelled — this is not a message from the user.";

const HARNESS_OPEN = "<seam-harness>";
const HARNESS_CLOSE = "</seam-harness>";

function isGeneratedWakeWatchHarness(firstLine: string): boolean {
  return (
    firstLine.startsWith(LEGACY_WAKE_HARNESS_PREFIX) ||
    firstLine.startsWith(LEGACY_WATCH_FIRE_HARNESS_PREFIX) ||
    firstLine.startsWith(LEGACY_WATCH_EXPIRY_HARNESS_PREFIX)
  );
}

/**
 * Split a pre-#203 wake/watch spec whose `prompt` begins with the generated
 * harness block. Returns null for any other shape, including a caller-authored
 * prompt that merely contains `<seam-harness>` text.
 */
export function splitLegacyGeneratedHarness(
  prompt: string
): { provenance: string[]; body: string } | null {
  const start = prompt.trimStart();
  if (!start.startsWith(HARNESS_OPEN)) return null;
  const closeIdx = start.indexOf(HARNESS_CLOSE);
  if (closeIdx < 0) return null;
  const inner = start.slice(HARNESS_OPEN.length, closeIdx).replace(/^\n/, "").replace(/\n$/, "");
  const first = inner.split("\n").find((line) => line.trim().length > 0) ?? "";
  if (!isGeneratedWakeWatchHarness(first)) return null;
  const provenance = inner.split("\n");
  const body = start.slice(closeIdx + HARNESS_CLOSE.length).replace(/^\n{0,2}/, "");
  return { provenance, body };
}

/** Actionable prompt for cards, indicators, and ledger previews. */
export function dispatchDisplayPrompt(spec: DispatchSpec): string {
  if (spec.originPrompt) return spec.originPrompt;
  // A report-back's prompt is the wrapped worker output, never the ask.
  if (spec.kind === "report_back") return "";
  if (spec.kind === "wake" || spec.kind === "watch") {
    const split = splitLegacyGeneratedHarness(spec.prompt);
    if (split) return split.body;
  }
  return spec.prompt;
}

/** Execution body + provenance lines to fold into the single runtime preamble. */
export function resolveDispatchRuntimePrompt(spec: DispatchSpec): {
  prompt: string;
  provenance?: string[];
} {
  if (spec.harnessProvenance && spec.harnessProvenance.length > 0) {
    return { prompt: spec.prompt, provenance: spec.harnessProvenance };
  }
  if (spec.kind === "wake" || spec.kind === "watch") {
    const split = splitLegacyGeneratedHarness(spec.prompt);
    if (split) return { prompt: split.body, provenance: split.provenance };
  }
  return { prompt: spec.prompt };
}

/** A Discord snowflake is a long run of digits; a preset is a human name. Used
 *  to decide whether a chain hop names a thread (stateful, run live in it) or a
 *  preset (stateless specialist, run isolated with output posted to `originRef`
 *  for visibility). Mirrors the seam-MCP handoff heuristic. */
export function hopLooksLikeThreadId(hop: string): boolean {
  return parseDispatchWorker(hop).kind === "thread";
}

/**
 * Preset / `agentId@location` isolated handoffs post a live embed card in the
 * caller thread. Thread-id (stateful) workers, chain hops, and every other
 * kind stay on today's messages/report-back path.
 */
export function isStatelessHandoffWorker(
  spec: Pick<DispatchSpec, "preset" | "agentId" | "kind" | "chainId">
): boolean {
  if (spec.chainId) return false;
  const kind = spec.kind ?? "handoff";
  if (kind !== "handoff") return false;
  return Boolean(spec.preset || spec.agentId);
}

/**
 * Same-thread stateless card delivery: the Done embed carries the report-back
 * as a Result section, so a live `<seam-report-back>` turn must not be
 * enqueued. A different `returnTo` still gets today's live report-back
 * (the card is not in that thread). Chain hops never take this path.
 */
export function shouldInlineCardReportBack(
  spec: Pick<DispatchSpec, "preset" | "agentId" | "kind" | "chainId" | "returnTo" | "target" | "returnToPlatform" | "targetPlatform">
): boolean {
  return isStatelessHandoffWorker(spec) && spec.returnTo === spec.target && spec.returnToPlatform === spec.targetPlatform;
}

/**
 * Build the dispatch spec for one chain hop — shared by the `chain` MCP tool
 * (hop 1) and the orchestrator's chain-advance (hops 2…N). The hop carries the
 * `chainId` (so its completion advances the chain) and `kind: "forward"` (this
 * hop's output is piped onward as the next hop's input). It deliberately sets no
 * `returnTo`: the chain, not a report-back, drives delivery.
 *
 * Worker parsing matches handoff: a snowflake runs live in that thread; a bare
 * name is a local preset / agent id; `agentId@location` is the name before `@`
 * isolated on the host after `@` (never a preset named `claude@mac`).
 */
export function buildChainHopSpec(params: {
  id: string;
  chainId: string;
  /** thread id, preset/agent name, or `agentId@location`. */
  worker: string;
  /** This hop's input — the prior hop's output, or the chain's initial prompt. */
  prompt: string;
  /** Where a preset hop's output is posted for visibility. */
  originRef: string;
  correlationId?: string;
  createdUtc?: string;
}): DispatchSpec {
  const parsed = parseDispatchWorker(params.worker);
  const toThread = parsed.kind === "thread";
  return {
    id: params.id,
    target: toThread ? parsed.threadId : params.originRef,
    prompt: params.prompt,
    session: toThread ? "live" : "isolated",
    ...(toThread ? {} : { preset: parsed.name }),
    ...(parsed.kind === "named" && parsed.location ? { location: parsed.location } : {}),
    chainId: params.chainId,
    kind: "forward",
    correlationId: params.correlationId ?? params.chainId,
    createdUtc: params.createdUtc ?? new Date().toISOString(),
  };
}

/** The three queue directories, derived from `DATA_DIR`. Kept in one place so
 *  the watcher, the orchestrator and `scripts/seam-dispatch.mjs` agree. */
export function dispatchDirs(dataDir: string): {
  root: string;
  pending: string;
  running: string;
  done: string;
} {
  const root = path.join(dataDir, "dispatch");
  return {
    root,
    pending: path.join(root, "pending"),
    running: path.join(root, "running"),
    done: path.join(root, "done"),
  };
}

/**
 * Atomically enqueue a dispatch spec into `pending/<id>.json` (write to a
 * dot-prefixed tmp, then rename), so the DispatchWatcher never observes a
 * half-written file. The filename stem is the canonical id. Shared by the
 * seam-MCP tools and `Orchestrator.enqueueReportBack`.
 *
 * When `attempts` is passed, the `pending` row is committed before this
 * returns. Boot recovery holds claim closed until interrupted turns are
 * reconciled, and a caller that sees no row cannot tell "accepted, not yet
 * claimed" from "gone". `pending` is that state — generation 0, not started.
 */
export async function enqueueDispatchSpec(
  dataDir: string,
  spec: DispatchSpec,
  attempts?: { admit(spec: DispatchSpec): unknown },
): Promise<void> {
  const dirs = dispatchDirs(dataDir);
  await mkdir(dirs.pending, { recursive: true });
  const tmp = path.join(dirs.pending, `.${spec.id}.json.tmp`);
  const final = path.join(dirs.pending, `${spec.id}.json`);
  await writeFile(tmp, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
  await rename(tmp, final);
  attempts?.admit(spec);
}

/**
 * One target thread's composed execution truth (#530).
 *
 * `busy` remains the routing answer (interrupt vs inbox). This projection
 * answers a different question: whether there is positive evidence that work
 * is past assignment and currently executing. The id buckets are deliberately
 * explicit so a caller never has to join router, watcher, and SQL state itself.
 */
export type ThreadWorkProgressState =
  | "idle"
  | "running"
  | "assigned_not_started"
  | "active_unobserved"
  | "blocked"
  | "queued"
  | "retained";

export interface ThreadWorkProgress {
  state: ThreadWorkProgressState;
  /** Positive execution evidence only: a live router turn, or a watcher-owned
   * dispatch whose prompt_started bit is durable. Assignment alone is false. */
  progressing: boolean;
  runtimeBusy: boolean;
  runningDispatchIds: string[];
  assignedNotStartedDispatchIds: string[];
  activeUnobservedDispatchIds: string[];
  queuedDispatchIds: string[];
  retainedDispatchIds: string[];
  /** Current watcher ownership includes serial-queue waits; it is evidence of
   * ownership, not by itself evidence that a provider prompt has started. */
  watcherOwnedDispatchIds: string[];
  blockedByDispatchIds: string[];
  /** Bridge-owned rung-1 facts for attempts already delegated before a
   * controller restart. No prompt, raw diagnostic, or inferred liveness. */
  remoteRecovery: Array<{
    attemptId: string;
    owner: "bridge";
    location: string;
    slot: number;
    submissionId: string;
    observed: boolean;
    phase?: import("@seam/adapters").RemoteRecoveryPhase;
    retry?: number;
    remaining?: number;
    terminalReason?: import("@seam/adapters").RemoteRecoverySnapshot["terminalReason"];
  }>;
  /** Age of the oldest non-progressing durable observation, or zero. */
  ageMs: number;
}

/** Phases that have left the bridge's retry. An unobserved binding is not a
 * retry either: the ledger row alone is not the child owner's report. */
const BRIDGE_RETRY_SETTLED = new Set(["succeeded", "exhausted", "awaiting_app"]);

/** The handoff fact #563 names separately from `busy`. True only when the
 * bridge has published this exact submission and the retry is still underway. */
export function bridgeOwnedRetryInProgress(
  recovery: ThreadWorkProgress["remoteRecovery"][number],
): boolean {
  return recovery.observed
    && (recovery.phase === undefined || !BRIDGE_RETRY_SETTLED.has(recovery.phase));
}

/** Locate the durable artifact for one exact dispatch id. */
export async function dispatchArtifactState(
  dataDir: string,
  id: string,
  isCompleted?: (id: string) => boolean
): Promise<"pending" | "running" | "done" | null> {
  // Completion survives delivery-retention unlink. Without SQL precedence,
  // chain repair republishes a completed child's original prompt.
  if (isCompleted?.(id)) return "done";
  const dirs = dispatchDirs(dataDir);
  for (const [state, dir] of [
    ["pending", dirs.pending],
    ["running", dirs.running],
    ["done", dirs.done],
  ] as const) {
    try {
      await access(path.join(dir, `${id}.json`));
      return state;
    } catch {
      // Try the next durable location.
    }
  }
  return null;
}

/**
 * Look for an already-queued report-back spec for `correlationId` in
 * `pending/` and `running/`. `done/` holds *results* (no `kind`), so it
 * cannot identify a report-back — the ledger is the durable record once
 * the spec has left the queue (#77).
 */
export async function findQueuedReportBackSpec(
  dataDir: string,
  correlationId: string
): Promise<DispatchSpec | null> {
  const dirs = dispatchDirs(dataDir);
  for (const dir of [dirs.pending, dirs.running]) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      try {
        const spec = parseDispatchSpec(id, await readFile(path.join(dir, name), "utf8"));
        if (spec.kind === "report_back" && spec.correlationId === correlationId) {
          return spec;
        }
      } catch {
        // Unparseable / not a spec — ignore (done-shaped files, tmp leftovers).
      }
    }
  }
  return null;
}
