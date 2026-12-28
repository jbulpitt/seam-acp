/**
 * seam-MCP HTTP server — the agent-facing tool surface (#24).
 *
 * ONE shared in-process MCP-over-HTTP server serves every ACP session. Per
 * session we inject an `mcpServers` entry pointing at this server and carrying
 * an `X-Seam-Session: <token>` header (see `buildSeamMcpServerEntry` +
 * `SeamTokenRegistry`); the server reads that header off each `tools/call`
 * request to identify the calling thread. Transport verified end-to-end in the
 * #17 spike: injected http config → claude-agent-acp (`type:"http"` → SDK map)
 * → Claude SDK → outbound HTTP request with the header intact.
 *
 * We hand-roll the minimal JSON-RPC 2.0 subset MCP needs — `initialize`,
 * `tools/list`, `tools/call`, and the `notifications/initialized` no-op — over
 * `node:http`. No new npm dependency; MCP is just JSON-RPC and this is all the
 * tool catalog requires.
 *
 * The tools are intentionally thin: they resolve the caller from the token and
 * enqueue a dispatch spec (or read a thread). The runtime's DispatchWatcher +
 * report-back own correlation and delivery — exactly as the operator-dispatch
 * bridge and the `<seam-*>` fence directives already do.
 */
import type { ChoiceSelectionInput, ChoiceReviewResult, ChoiceListResult, ChoiceSelectionResult } from "../choice/review.js";
import type { SpaceEntry } from "./space-inventory.js";
import { parseSpaceTarget, spaceTarget } from "../space-target.js";
import { firstErrorLine } from "../rebuild-card.js";
import type { TestDriverClient } from "../test-driver.js";
import type { MessageLink } from "../../platforms/chat-adapter.js";
import type { TestInteractionSpec } from "../../platforms/discord/synthetic-interaction.js";
import type { TesterBot } from "../tester-bot.js";
import type { CanaryRunOptions, CanaryTarget } from "../canary.js";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import type { HttpHeader, McpServer } from "@agentclientprotocol/sdk";
import { formatCatalogEvidence } from "../catalog-evidence-render.js";
import type { Logger } from "../../lib/logger.js";
import type { McpRegistry } from "../../plugins/mcp-registry.js";
import { raceDeadline, type DeadlineClock } from "../../lib/shutdown-budget.js";
import { keepIdleConnections, releaseIdleConnections } from "../../lib/http-keep-alive.js";
import type { SessionRecord } from "../types.js";
import {
  bridgeOwnedRetryInProgress,
  buildChainHopSpec,
  type DispatchSpec,
  type ThreadWorkProgress,
} from "../dispatch/types.js";
import { frameSteerPrompt } from "../steer.js";
import { formatLocalTime } from "../format-time.js";
import type { ConfigDescription } from "../session-router.js";
import type { ConfigMutationInput } from "../config-mutation.js";
import { isRestrictedParticipant, PARTICIPANT_CONFIG_REFUSAL } from "../../config.js";
import { formatHostPrefixed, parseDispatchWorker } from "../location.js";
import type {
  ConfigureThreadInput,
  ConfigureThreadOutcome,
  MigrateSelfInput,
  PrepareSelfMigrationOutcome,
  ResetThreadSessionOutcome,
} from "../thread-session-control.js";
import type { ModelValueRankingsResult } from "../model-value/types.js";
import type {
  ModelMetadataGetResult,
  ModelMetadataQuery,
  ModelMetadataQueryResult,
} from "../model-metadata/types.js";
import { scheduledActivityLine, type ScheduledActivitySnapshot } from "../scheduled-prompts/activity.js";
import {
  parseSince,
  type ReadMessagesInput,
  type ReadMessagesResult,
  type SearchMessagesInput,
  type SearchMessagesResult,
  type SearchThread,
} from "../message-reader.js";

/** Read-only entities visible to the calling thread (schedules + presets),
 *  returned by `config_describe` alongside the effective config. A FULL
 *  projection (#69): the schedule entries carry every field an agent needs to
 *  answer "what does my morning schedule do?" — most importantly `promptText`,
 *  the actual content — and the `id` needed to target a `config_propose`
 *  schedule edit. Kept as its own projection so the server stays decoupled from
 *  the store's row types. */
export interface ConfigEntities {
  schedules: Array<{
    /** The stable id — the handle `config_propose {schedule:{action:"update"…}}` targets. */
    id: string;
    name: string;
    /** The actual prompt the job runs — the field the thin listing omitted (#69). */
    promptText: string;
    cron: string;
    timezone: string;
    enabled: boolean;
    /** "isolated" (throwaway session) or "live" (runs in this thread). */
    sessionMode: "isolated" | "live";
    /** Isolated-mode overrides (meaningless/ignored in live mode). */
    model: string | null;
    cwd: string | null;
    targetChannel: string | null;
    outputType: "card" | "messages";
    catchupSeconds: number;
    /** #158: legacy attachment entries still recorded on the row. Non-zero means
     *  the schedule is quarantined — it will not arm or fire until it is edited. */
    legacyAttachmentCount: number;
    lastStatus: string | null;
    lastRunUtc: string | null;
    nextRunUtc: string | null;
  }>;
  presets: Array<{
    name: string;
    scope: "project" | "global";
    agentId: string | null;
    model: string | null;
    role: string | null;
    disableThreadPrefix: boolean | null;
    effort: string | null;
    permission: string | null;
    cwd: string | null;
    description: string | null;
    statusCardStyle?: string | null;
  }>;
}

/** Deterministic Discord reconstruction result exposed to configure_thread. */
export interface RebuildThreadResult {
  queued?: false;
  newSessionId: string;
  agent: string;
  model: string;
  contextWindow: number;
  attached: boolean;
  attachmentReason: string;
}
export type RebuildThreadOutcome = RebuildThreadResult | { queued: true };

export type SpaceMaintenanceAction = "reset" | "rebuild";
export type SpaceMaintenanceOutcome = {
  reply: "not-requested" | "idle" | "cancelled" | "killed" | "unacknowledged";
} & ({ status: "done" | "queued" } | { status: "failed"; error: string });

/** MCP protocol version we speak. We echo the client's if it sends a newer one
 *  it thinks we support; otherwise advertise this. */
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

/** Header the injected mcpServers entry carries; read per request to identify
 *  the calling session. A header (not a URL path) keeps the token out of logs. */
export const SEAM_SESSION_HEADER = "x-seam-session";

/** Legacy public projection retained for source compatibility with embedders. */
export interface PeekedMessage {
  authorIsBot: boolean;
  text: string;
}

/** One sibling thread in the caller's channel, as the `threads` tool renders it
 *  (#73). A minimal projection over the store record + router runtime state +
 *  platform metadata, so the server stays decoupled from all three. Entries are
 *  returned newest-activity first. */
export interface ThreadEntry {
  /** The thread id same-channel coordination tools take as their first arg
   *  (handoff/forward/steer/send/…). This is the session's channelRef. */
  id: string;
  /** The platform thread name (e.g. "✨ HIST 2300") — how the agent picks the
   *  right teammate. Null when the platform could not resolve it. */
  name: string | null;
  /** True for the CALLER'S OWN thread, so it never hands off to itself. */
  isSelf: boolean;
  /** The teammate's effective agent / model / effort / cwd (as `describeConfig` resolves
   *  them — the same precedence startRuntime applies). */
  agent: string;
  model: string;
  effort: string | null;
  /** Claude Fast mode (#37). Surfaced so a teammate's cost posture is visible
   *  in the same identity line as agent/model/effort. */
  fastMode?: boolean;
  cwd: string;
  /** Whether a handoff would interrupt a live turn or admitted channel work.
   *  A bridge-owned retry does not set this: that is a third handoff state,
   *  printed on its own line, because folding it in would make a handoff wait
   *  on a retry the local runtime has already called stalled. */
  busy: boolean;
  /** Channel-tail truth. `wedged` means runtime-idle but an admitted queue tail
   * exceeded its bounded progress grace. */
  queueState?: "idle" | "runtime_busy" | "queued" | "wedged" | "stalled";
  queueAgeMs?: number;
  queueEpoch?: number;
  /** Durable retained dispatches that are not currently executing. Required
   * on the production projection so index.ts cannot silently omit the state. */
  stalledDispatchCount: number;
  stalledDispatchIds: string[];
  unsettledDispatchCount?: number;
  unsettledDispatchIds?: string[];
  /** Composite router + watcher + attempt-ledger answer to whether work has
   * positive execution evidence. Optional for legacy embedders; production
   * index.ts always supplies it. Separate from `busy`, which remains routing. */
  workProgress?: ThreadWorkProgress;
  /** Host binding (D10). Omit ⇒ `local`. Rendered as `agentId@location`. */
  location?: string;
  /** Host emoji prefix (local 🏠 + each paired bridge). */
  hostEmoji?: string;
  /** Liveness of the underlying thread: "active" (addressable now), "archived"
   *  (bound but dormant — still addressable, wakes on delivery), or "gone" (the
   *  platform confirmed it deleted — do NOT address it). Marked, never silently
   *  dropped, so a stale id is visible rather than mysterious. */
  status: "active" | "archived" | "gone";
  /** ISO-8601 of the thread's last activity (the session's updated_utc). */
  lastActivityUtc: string;
}

export interface SeamMcpServerDeps {
  logger: Logger;
  /** token → the calling session's record (or undefined if unknown/revoked). */
  resolveSession: (token: string | undefined) => SessionRecord | undefined;
  /** Persist a dispatch spec into the pending queue (the DispatchWatcher runs it). */
  enqueueDispatch: (spec: DispatchSpec) => Promise<void>;
  /** Trusted active-turn ownership, not caller-supplied tool arguments. */
  dispatchResponderUserId?: (caller: SessionRecord) => string | undefined;
  /** Whether work this caller starts stays restricted. */
  restrictsWork?: (caller: SessionRecord) => boolean;
  /**
   * Create a durable chain row and pop its first hop (#25). Returns the new
   * chain id and the worker string of hop 1 (the caller then enqueues it).
   * Undefined ⇒ chains are unsupported on this deployment.
   */
  createChain?: (input: {
    hops: string[];
    originRef: string;
    promptPreview?: string | null;
  }) => { chainId: string; firstHop: string };
  /** Shared cursor reader used by local/project read_messages and raw cross-channel peek. */
  readMessages?: (threadId: string, input: ReadMessagesInput) => Promise<ReadMessagesResult>;
  /** Swappable search backend (live Discord walk in v1; future FTS may replace it). */
  searchMessages?: (input: SearchMessagesInput) => Promise<SearchMessagesResult>;
  /**
   * Discover Seam threads in the caller's channel or an authorized project, newest
   * activity first. Composed in index.ts from `listSessionsByParent` (the SQL
   * per-channel query, so a quiet-but-bound thread is never lost to a global
   * newest-N cap), `router.isBusy`/`describeConfig`, and the platform's
   * thread-name / live-state lookups. The channel
   * defaults to `record.parentRef`; authorized project calls pass a parent ID. Undefined ⇒ thread
   * discovery is unsupported on this deployment.
   */
  listThreads?: (record: SessionRecord, projectChannel?: string) => Promise<ThreadEntry[]>;
  listSpaces?: (record: SessionRecord) => Promise<SpaceEntry[]>;
  /** Owner-configured visibility; omitted keeps the existing local scope. */
  projectChannels?: (record: SessionRecord) => readonly string[];
  /** Reject unavailable/disabled project channels before reporting an empty inventory. */
  checkProjectChannel?: (channelId: string) => Promise<void>;
  /** Token-scoped work metadata, separate from thread busy and global counters. */
  getScheduledWork?: (record: SessionRecord) => ScheduledActivitySnapshot;
  /** Resolve one target thread. Each operation applies its existing scope. */
  resolveThread?: (threadId: string, platform?: string) => SessionRecord | null | undefined;
  /** Authoritative platform existence check for an addressed thread. Undefined
   *  means confirmed gone; rejection means the platform could not be checked. */
  getThreadLiveState?: (
    threadId: string, platform?: string
  ) => Promise<{ locked: boolean; archived: boolean } | undefined>;
  /** Apply an already-addressed cross-thread session configuration (#129). */
  configureThread?: (
    caller: SessionRecord,
    target: SessionRecord,
    input: ConfigureThreadInput
  ) => Promise<ConfigureThreadOutcome>;
  /** Run the same durable-card deterministic reconstruction as /seamadmin rebuild. */
  rebuildThread?: (target: SessionRecord) => Promise<RebuildThreadOutcome>;
  /** Forge a fresh session for an already-addressed target thread (#129). */
  resetThreadSession?: (
    target: SessionRecord
  ) => Promise<ResetThreadSessionOutcome>;
  maintenanceThreadIds?: ReadonlySet<string>;
  getMaintenanceSpace?: (id: string) => Promise<{ spaceType?: string } | undefined>;
  maintainSpace?: (target: SessionRecord, action: SpaceMaintenanceAction,
    stopCurrentReply: boolean) => Promise<SpaceMaintenanceOutcome>;
  /** Validate a self migration before the durable post-turn dispatch is staged. */
  prepareSelfMigration?: (
    caller: SessionRecord,
    input: MigrateSelfInput
  ) => Promise<PrepareSelfMigrationOutcome>;
  /** Read the latest durable Copilot value snapshot. Never performs live I/O. */
  getModelValueRankings?: (options: {
    tier?: string;
    benchmark?: string;
  }, caller?: SessionRecord) => ModelValueRankingsResult;
  /** Read one model from the durable metadata cache. Never performs live I/O. */
  getModelMetadata?: (idOrSlug: string) => ModelMetadataGetResult;
  /** Query the durable metadata cache. Never performs live I/O. */
  queryModelMetadata?: (options: ModelMetadataQuery, caller?: SessionRecord) => ModelMetadataQueryResult;
  /** Inspect one Seam-staged image through a configured vision sidecar. The
   *  caller remains token-scoped; the implementation owns path containment. */
  inspectImage?: (
    record: SessionRecord,
    req: { path: string; question?: string }
  ) => Promise<{ model: string; observations: string }>;
  /** The test deployment's person-like bot (SEAM_TEST_BOT_TOKEN). */
  testerBot?: TesterBot;
  /** The test deployment's click and slash-command driver (SEAM_TEST_DRIVER_URL). */
  testDriver?: TestDriverClient;
  /** Run the staging canary and post its result card. */
  runCanary?: (target: CanaryTarget, options?: CanaryRunOptions) => Promise<string>;
  /**
   * Compute the EFFECTIVE config + which layer won for the calling session
   * (#58 P1). Undefined ⇒ config introspection is unsupported on this
   * deployment. Read-only; scope is always the caller's own thread (D3).
   */
  describeConfig?: (record: SessionRecord) => ConfigDescription;
  /** List the read-only entities (schedules / presets) visible to the calling
   *  thread. Undefined ⇒ omit the entity section from `config_describe`. */
  listConfigEntities?: (record: SessionRecord) => ConfigEntities;
  /** Arm a one-shot wake for the calling thread (#59). Returns the new wake id
   *  and fire time, or an error string the tool surfaces verbatim. Undefined ⇒
   *  wakes are unsupported on this deployment. */
  scheduleWake?: (
    record: SessionRecord,
    req: { delaySeconds: number; reason: string; prompt: string; fireOnStartup?: boolean }
  ) => { ok: true; wakeId: string; fireAtUtc: string } | { ok: false; error: string };
  /** Cancel a pending wake owned by the calling thread (#59). Returns whether a
   *  row was removed. Undefined ⇒ wakes are unsupported on this deployment. */
  cancelWake?: (record: SessionRecord, id: string) => boolean;
  pluginTools?: McpRegistry;
  /** Register a bridge-evaluated watch for the calling thread (#60). Returns the
   *  new watch id + expiry, or an error string surfaced verbatim. Undefined ⇒
   *  watches are unsupported on this deployment. */
  createWatch?: (
    record: SessionRecord,
    req: {
      kind: string;
      spec: string;
      host?: string;
      match?: string;
      intervalSeconds: number;
      prompt: string;
      reason?: string;
      mode?: string;
      maxFires?: number;
      expiresInSeconds: number;
    }
  ) =>
    | { ok: true; watchId: string; expiresAtUtc: string; intervalSeconds: number }
    | { ok: false; error: string };
  /** Cancel a pending watch owned by the calling thread (#60). Returns whether a
   *  row was removed. Undefined ⇒ watches are unsupported on this deployment. */
  cancelWatch?: (record: SessionRecord, id: string) => boolean;
  /** List pending watches owned by the calling thread (#60, D7). Undefined ⇒
   *  watches are unsupported on this deployment. */
  listWatches?: (record: SessionRecord) => Array<{
    id: string;
    kind: string;
    spec: string;
    host?: string;
    intervalSeconds: number;
    mode: string;
    fireCount: number;
    maxFires: number;
    expiresAtUtc: string;
    reason: string;
  }>;
  /**
   * Is the calling thread's channel locked? (#58 D2). The MUTATION tool refuses
   * outright when this is true — enforced HERE, in the tool layer, so the lock
   * is a second entry point's own gate, not something only the slash layer
   * checks. Undefined ⇒ treated as never-locked (deployments without presets).
   */
  isChannelLocked?: (record: SessionRecord) => boolean;
  /**
   * Config-mutation admins (#71). The propose gate consults this ONLY in a LOCKED
   * channel: a proposal is allowed when the caller's CURRENT-turn speaker id (see
   * `currentSpeakerId`) is in this set. Undefined ⇒ opt-out — a locked channel
   * refuses every proposal, exactly as before. Never relaxes the `locked`
   * immutability (that refusal lives in ConfigMutationService and stays).
   */
  configAdminUserIds?: ReadonlySet<string>;
  /**
   * Chat-only participants (#74). The propose gate refuses a restricted
   * participant OUTRIGHT (locked or unlocked) when the CURRENT-turn speaker
   * id is in this set AND not in `configAdminUserIds` (admin wins). Undefined
   * ⇒ opt-out, today's behavior: anyone who passes the lock gate may propose.
   */
  configParticipantUserIds?: ReadonlySet<string>;
  /**
   * The harness-stamped SPEAKER id of the caller session's CURRENT turn (#57 D4
   * trust anchor — NOT a user-editable display name). Undefined when speaker
   * identity is off, or the turn has no human speaker (dispatched/scheduled), so
   * the propose gate has no trustworthy id and MUST keep refusing in a locked
   * channel (never fail open). Undefined ⇒ treated as "no admin speaker".
   */
  currentSpeakerId?: (record: SessionRecord) => string | undefined;
  /** Per-channel gate for the bridge-backed host tool catalog and calls. */
  hostToolsEnabled?: (record: SessionRecord) => boolean;
  hostExec?: (
    record: SessionRecord,
    input: { host: string; command: string; cwd?: string; timeoutSec?: number }
  ) => Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    stdoutTruncated: boolean;
    stderrTruncated: boolean;
  }>;
  hostPush?: (
    record: SessionRecord,
    input: { host: string; from: string; to: string },
    callerHost?: string
  ) => Promise<{ sourceHost: string; targetHost: string; bytes: number; path: string }>;
  hostPull?: (
    record: SessionRecord,
    input: { host: string; from: string; to: string },
    callerHost?: string
  ) => Promise<{ sourceHost: string; targetHost: string; bytes: number; path: string }>;
  /**
   * Propose a config mutation for the calling thread (#58 P2/P3). The platform
   * validates + computes the diff, renders a confirm CARD, and applies only on a
   * human click (D5) — this call returns as soon as the card is posted (or with
   * a validation refusal). Undefined ⇒ config mutation is unsupported.
   */
  proposeConfig?: (
    record: SessionRecord,
    input: ConfigMutationInput
  ) => Promise<ConfigProposeOutcome>;
  /**
   * The reusable thread-compaction primitive (run premium pipeline → seed a new
   * session → rebind the thread if active). Its PRESENCE gates the `compact`
   * tool — undefined ⇒ compaction is unsupported on this deployment. Delivery is
   * non-blocking: the tool ENQUEUES a `kind:"compact"` dispatch and returns
   * immediately; the DispatchWatcher invokes THIS SAME method (minutes later,
   * off the caller's turn) and posts the result into the target thread. Wired in
   * index.ts to `orchestrator.compactThread`, like `scheduleWake`/`proposeConfig`.
   */
  compactThread?: (
    record: SessionRecord,
    opts?: { source?: "session" | "discord"; onProgress?: (m: string) => void }
  ) => Promise<{
    newSessionId: string;
    originalSessionId: string;
    wasActive: boolean;
    reportMarkdown: string;
    stats: { chunks: number };
  }>;
  /**
   * Agent inbox PRODUCER (#61): push a pull-only message into a TARGET thread's
   * durable inbox, attributed to the caller. It must NOT enqueue a dispatch or
   * start a turn — the target reads it on its next `poll_inbox`. Returns how many
   * messages are now queued for the target, or an error string surfaced verbatim.
   * Undefined ⇒ the inbox is unsupported on this deployment. Wired in index.ts to
   * `orchestrator.pushInbox`, like `scheduleWake`.
   */
  pushInbox?: (
    caller: SessionRecord,
    to: string,
    message: string,
    priority?: boolean
  ) => { ok: true; queued: number } | { ok: false; error: string };
  /** Queue a next-turn directive without cancelling the active turn or queued work. */
  interruptRedirect?: (
    caller: SessionRecord,
    to: string,
    message: string,
    fresh: boolean
  ) => Promise<
    | { ok: true; fresh: boolean; dispatchId: string }
    | { ok: false; error: string }
  >;
  /**
   * Agent inbox CONSUMER (#61): drain the calling thread's OWN inbox
   * (deliver-once-then-delete), returning the queued messages coalesced/ordered
   * (oldest first). Self-scope by construction — the caller is the token-resolved
   * record, never a caller-supplied id, so a thread can never drain another's
   * inbox. Undefined ⇒ the inbox is unsupported on this deployment.
   */
  drainInbox?: (record: SessionRecord) => InboxMessageView[];
  /**
   * Publish a frozen choice card in the calling thread (#91). Same helper as
   * the `seam-choice` fence. Participant authors are refused; injected turns
   * may author. Undefined ⇒ choice cards unsupported.
   */
  createChoice?: (
    record: SessionRecord,
    spec: unknown
  ) => Promise<
    | ({
        ok: true;
        choiceId: string;
        messageId: string;
        ingestToken?: string;
        ingestUrl?: string;
      } & MessageLink)
    | { ok: false; error: string }
  >;
  /** Existing project cards; the backend applies shared scope and explicit owner delegation. */
  listChoices?: (record: SessionRecord, channel?: string) => Promise<ChoiceListResult>;
  getChoice?: (record: SessionRecord, choiceId: string) => Promise<ChoiceReviewResult>;
  selectChoice?: (record: SessionRecord, input: ChoiceSelectionInput) => Promise<ChoiceSelectionResult>;
  /** Cancel an open choice card in the calling (authoring) thread (#91). */
  cancelChoice?: (
    record: SessionRecord,
    choiceId: string
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Declare the HTTP body for an ingest-triggered turn (#92). First call wins. */
  submitResult?: (
    record: SessionRecord,
    value: unknown
  ) => { ok: true; dispatchId: string } | { ok: false; error: string };
  /** Mint a headless HTTP ingest endpoint (#95). No Discord card. */
  createIngest?: (
    record: SessionRecord,
    spec: unknown
  ) => Promise<
    | {
        ok: true;
        ingestId: string;
        ingestToken: string;
        ingestUrl: string;
        /** #224: set when the endpoint is a live handoff into this thread. */
        thread?: string | null;
      }
    | { ok: false; error: string }
  >;
  /** Revoke a headless ingest endpoint minted from this thread. */
  cancelIngest?: (
    record: SessionRecord,
    ingestId: string
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Mint a Gemini Live voice-channel session (#98). Fire-and-forget. */
  createLiveHelp?: (
    record: SessionRecord,
    spec: unknown
  ) => Promise<
    | { ok: true; liveId: string; guildId: string; channelName: string }
    | { ok: false; error: string }
  >;
  /** Hang up a live-help call minted from this thread. */
  cancelLiveHelp?: (
    record: SessionRecord,
    liveId: string
  ) => { ok: true } | { ok: false; error: string };
}

/** One drained inbox message, as `poll_inbox` renders it. Kept as a minimal
 *  projection so the server stays decoupled from the store's row type. */
export interface InboxMessageView {
  fromRef: string | null;
  body: string;
  /** Priority steering flag (#66). True ⇒ `poll_inbox` renders it FIRST and
   *  distinctly as an "abandon your current plan and reorient" item. */
  priority: boolean;
  createdUtc: string;
}

/** Result of asking the platform to propose a config change. */
export interface ConfigProposeOutcome {
  /** True ⇒ a confirmation card was posted; false ⇒ refused (see `error`). */
  ok: boolean;
  /** Agent-facing refusal reason when `ok` is false. */
  error?: string;
  /** One-line summary of the proposed change (when `ok`). */
  summary?: string;
  fields?: ProposedFieldView[];
  warnings?: string[];
  /** True when applying will restart the session (stated so it's not a surprise). */
  restartsSession?: boolean;
}

/** A rendered diff line for the agent's confirmation text. */
export interface ProposedFieldView {
  label: string;
  before: string;
  after: string;
}

/** A Discord snowflake is a long run of digits; a preset is a human name. Used
 *  to decide whether `worker`/`to` names a thread (stateful) or a preset. */
function looksLikeThreadId(s: string): boolean {
  return /^\d{15,}$/.test(s.trim());
}

const TOOLS = [
  {
    name: "handoff",
    description:
      "Hand a task to a worker and (by default) get its result reported back to you. " +
      "`worker` is EITHER a thread id (a stateful teammate — the task runs in that thread's own session) " +
      "OR a preset name / `agentId@location` (a stateless specialist spun up cold for this one task). " +
      "Set `reportBack: false` when no report-back is wanted; worker output and errors remain visible in its own thread. " +
      "Otherwise a thread-id worker's output is delivered back into your thread as a live turn when it finishes, unless `returnTo` is that worker itself. " +
      "A preset worker posts a live embed card in your thread and writes the result onto that same card when it finishes — you do not wait inline.",
    inputSchema: {
      type: "object",
      properties: {
        worker: {
          type: "string",
          description: "Target thread id, canonical spaces/<id> or Google Chat Space URL (stateful), or preset name (stateless specialist).",
        },
        prompt: { type: "string", description: "The task to hand off." },
        returnTo: {
          type: "string",
          description: "Thread id, canonical Space target or Space URL to report the result back into. Defaults to YOUR session. Use reportBack:false to opt out instead.",
        },
        reportBack: {
          type: "boolean",
          default: true,
          description: "Report the result back when finished (default true). False skips only delivery; worker output and failures remain visible.",
        },
        stream: {
          type: "boolean",
          description:
            "Live-stream the worker's output into its thread as it runs, behind a start indicator (default true). " +
            "Set false for a quiet run that posts one clean artifact at the end (the indicator still shows). " +
            "When enabled, a thread-id worker's report-back gets the full result either way. " +
            "A preset worker's card still posts at the end with the result on it.",
        },
        watchFeedback: {
          type: "boolean",
          description:
            "Tell the worker to watch its inbox for your mid-task steering (default false). When true, its prompt " +
            "gets a standing instruction to call `poll_inbox` after each discrete step/item (and at least every 1–2 minutes); " +
            "you then push feedback with `send` while it runs and it absorbs the guidance WITHOUT cancelling or restarting " +
            "its turn (cooperative, history intact).",
        },
      },
      required: ["worker", "prompt"],
    },
  },
  {
    name: "forward",
    description:
      "Forward a message straight into another thread — a thin handoff with no specialist framing. " +
      "Use to relay context or nudge another teammate. The reply is reported back to you by default. " +
      "Set `reportBack: false` when no report-back is wanted; worker output and errors remain visible in its own thread.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Destination thread id, canonical spaces/<id>, or Google Chat Space URL." },
        returnTo: { type: "string", description: "Optional result destination; same syntax as to. Defaults to this session." },
        content: { type: "string", description: "The message to deliver into that thread." },
        reportBack: {
          type: "boolean",
          default: true,
          description: "Report the reply back (default true). False skips only delivery; worker output and failures remain visible.",
        },
        stream: {
          type: "boolean",
          description:
            "Live-stream the delivery into the destination thread as it runs, behind a start indicator " +
            "(default true). Set false for a quiet run that posts one clean artifact at the end.",
        },
      },
      required: ["to", "content"],
    },
  },
  {
    name: "steer",
    description:
      "Queue a framed course correction as a separate turn in the teammate's existing session, " +
      "after running and already queued work. Preserves its history without cancelling the running turn. " +
      "For feedback during a running turn, use send; the teammate reads it at its next poll_inbox.",
    inputSchema: {
      type: "object",
      properties: {
        thread: { type: "string", description: "Target thread id to steer." },
        prompt: { type: "string", description: "The steering instruction to queue." },
      },
      required: ["thread", "prompt"],
    },
  },
  {
    name: "peek",
    description:
      "Read the most recent messages from ANY Discord thread id WITHOUT posting anything, including " +
      "threads outside your channel or without a Seam session. Peek shares the live reader with " +
      "read_messages but deliberately retains its original cross-channel recent-N reach.",
    inputSchema: {
      type: "object",
      properties: {
        thread: { type: "string", description: "Thread id to read." },
        count: {
          type: "number",
          description: "How many recent messages to return (default 20, max 50).",
        },
      },
      required: ["thread"],
    },
  },
  {
    name: "search_messages",
    description:
      "Search live human and agent conversation text in your thread, local siblings, or explicitly selected " +
      "owner-configured project threads. Default and channel scopes stay local. UI/status cards are excluded " +
      "and consecutive streamed bot fragments collapse into one hit. Returns stable messageId anchors for read_messages.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Case-insensitive text substring to find." },
        threads: {
          oneOf: [
            { type: "string", enum: ["channel"] },
            { type: "array", items: { type: "string" }, minItems: 1 },
          ],
          description:
            "Omit for your thread, use channel for local siblings, or pass local/owner-configured project thread IDs.",
        },
        author: {
          type: "string",
          description: "Optional author id, human, or bot.",
        },
        since: {
          type: "string",
          description: "Optional ISO timestamp or relative window such as 30m, 2h, or 7d.",
        },
        limit: { type: "number", description: "Maximum hits (default 25, max 100)." },
      },
      required: ["query"],
    },
  },
  {
    name: "read_messages",
    description:
      "Read an ordered, unfiltered message window from your thread, a local sibling, or an owner-configured project thread. " +
      "Includes human messages, bot messages, and UI cards; isCard identifies card/noise rows. Use around " +
      "with a search_messages hit for surrounding context.",
    inputSchema: {
      type: "object",
      properties: {
        thread: { type: "string", description: "Same-channel thread id from threads()." },
        around: { type: "string", description: "Message id to center the window around." },
        before: { type: "string", description: "Read messages before this message id." },
        after: { type: "string", description: "Read messages after this message id." },
        limit: { type: "number", description: "Window size (default 20, max 100)." },
      },
      required: ["thread"],
    },
  },
  {
    name: "threads",
    description:
      "Discover the addressable teammate threads in your own or an owner-configured project channel, newest-activity first — the way " +
      "to TURN A TASK INTO A THREAD ID before calling any other coordination tool (handoff/forward/steer/" +
      "send/chain all take a thread id you must first obtain here). Each entry reports: `id` (pass this " +
      "verbatim as the thread arg elsewhere), `name` (the human thread title — how you pick the right " +
      "teammate), `isSelf` (true for YOUR OWN thread — never hand off to yourself), the teammate's " +
      "`agent`/`model`/`cwd` (agent is `agentId@location` with host emoji), `status` (active | archived | gone), `lastActivityUtc`, `busy`, and `workProgress`. " +
      "`busy` answers only whether a handoff would interrupt a live turn or admitted channel work. It stays false when the local runtime is idle, including a turn that runtime has already called stalled. " +
      "`workProgress` answers whether execution was observed. An observed bridge-owned rung-1 retry that is not succeeded, exhausted, or awaiting_app counts as execution; assigned_not_started does not. Do not fold the two fields together. " +
      "Read three handoff states. " +
      "(1) The entry contains `handoff decision: mid-recovery`: busy is false and the bridge still owns the retry. Hand off `continue`. Do not dispatch new work, do not skip the thread, and do not treat it as a live turn. " +
      "(2) busy:true, with or without a bridge retry listed: a live turn or admitted queue is running. Prefer `send` (PULL-ONLY); `send(interrupt:true)` prioritizes a next-turn directive without cancelling running work. The live turn wins over the retry. " +
      "(3) busy:false and no mid-recovery line: the teammate is free. `handoff`/`forward` start a turn. Choose on fit. " +
      "A retained or stalled attempt is housekeeping, not mid-recovery and not a health verdict. It still surfaces as retained work and does NOT block handoff — never skip the thread or replace it with a cold preset because of it. " +
      "`queueState` is runtime_busy, queued, wedged, or idle. Read-only and " +
      "local by default; scope may name a project channel the owner configured for your thread. It " +
      "works even in a locked channel (metadata only, no message content). A `status:\"gone\"` entry is a " +
      "dead thread — do not address it.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          description:
            "Optional. Default local; an owner-configured project channel ID lists that project. " +
            "Use self (or your own thread/channel ID) for local discovery.",
        },
      },
      required: [],
    },
  },
  {
    name: "configure_thread",
    description:
      "Change a teammate thread's agent (agent@host binds its location), repo/cwd, model, reasoning effort, naming role, automatic-naming " +
      "opt-out, and/or Fast mode within YOUR channel. Optional rebuild:true then performs " +
      "the same deterministic Discord-history reconstruction as /seamadmin rebuild; rebuild:true " +
      "is also valid by itself. The durable Rebuild card is posted in the target thread. " +
      "An owner-approved maintenance thread can rebuild a named Google Chat Space by ID or URL using only rebuild:true. " +
      "For a hung Space, add stopCurrentReply:true to cancel the reply first and force it to stop after the usual grace period. " +
      "A busy target is queued and acknowledged immediately; its outcome appears in that target thread. " +
      "An agent or host switch ALWAYS creates a fresh session and drops that thread's conversation context. " +
      "An explicit cwd uses the repo picker's host validation and replaces the session's repo pin; a running turn finishes " +
      "unchanged before the next turn starts a fresh session. Read resetPending in the outcome. " +
      "A model-only switch keeps the conversation on Copilot (applied live) and on Claude and Antigravity " +
      "(the runtime restarts and loads the same session). Codex, Ollama Cloud and Grok start a fresh session " +
      "and drop it, as does Claude while Fast mode is on. Read the reported outcome. " +
      "Effort never resets the ACP session: config-option " +
      "agents update live, while meta/spawn-argument agents (including Claude) reload their runtime " +
      "with context preserved. Codex Fast changes apply live, keeping the ACP session and context, " +
      "and increase quota/credit usage. Claude Fast changes forge a fresh session and spend paid " +
      "usage credits outside subscription limits. Support comes from live configOptions. " +
      "The result and target-thread confirmation card report the exact " +
      "effective agent/model/effort/fast, marking every unchanged field explicitly.",
    inputSchema: {
      type: "object",
      properties: {
        thread: { type: "string", description: "Thread id from threads(), or a Google Chat Space ID or URL for maintenance." },
        agent: { type: "string", description: "Optional registered agent id, or agent@host. A bare id keeps the current host." },
        cwd: { type: "string", description: "Optional repo name relative to the bound host's workspace root, or absolute cwd. Uses the shared repo picker validation and thread overlay, and replaces any session cwd pin." },
        model: { type: "string", description: "Optional model id. Unlisted ids pass unchanged for the provider to validate." },
        effort: {
          type: "string",
          description: "Optional live-advertised reasoning effort, or auto to clear the override.",
        },
        role: {
          type: "string",
          description: "Optional free-form naming role. Empty or auto clears the session role.",
        },
        disableThreadPrefix: {
          type: "boolean",
          description: "Optional thread-local naming opt-out. True disables automatic naming; false re-enables it.",
        },
        fastMode: {
          type: "boolean",
          description:
            "Optional Fast mode: a latency-over-cost serving mode for the selected model, " +
            "NOT a model and NOT an effort level. Default off. Codex applies it live through " +
            "fast-mode, preserving context, with increased subscription quota or purchased-credit usage. " +
            "Claude changes forge a fresh ACP session (dropping context) and bill paid usage " +
            "credits outside subscription limits. Refused when the agent has no descriptor, when " +
            "CLAUDE_CODE_DISABLE_FAST_MODE disables Claude, or when the live session does not " +
            "advertise it. Support belongs to the RESOLVED model, not the slug you ask for: " +
            "verified available on claude-opus-5 and claude-opus-4-8, absent on claude-sonnet-5, " +
            "and the `default` alias is resolved by the wrapper at session start, so whether it " +
            "offers Fast depends on what it resolved to that time (observed both ways).",
        },
        rebuild: {
          type: "boolean",
          description:
            "If true, after any requested configuration is applied, deterministically rebuild the " +
            "target session from its Discord history and show a durable progress/result card there. " +
            "May be the only option besides thread. This is not premium compact and uses no summarizer. " +
            "If configuration succeeds but Rebuild fails, the configuration remains applied. Default false.",
        },
        stopCurrentReply: {
          type: "boolean", description: "Use for a hung Google Chat Space. Cancel its active reply and force it to stop if it ignores cancellation. Default false.",
        },
      },
      required: ["thread"],
    },
  },
  {
    name: "reset_thread_session",
    description:
      "Forge a fresh ACP session for a teammate thread in YOUR channel while keeping its current " +
      "agent and model. An owner-approved maintenance thread can reset a named Google Chat Space by ID or URL. " +
      "For a hung Space, use stopCurrentReply:true to cancel the reply and force it to stop after the usual grace period.",
    inputSchema: {
      type: "object",
      properties: {
        thread: { type: "string", description: "Thread id from threads(), or a Google Chat Space ID or URL for maintenance." },
        stopCurrentReply: {
          type: "boolean", description: "Use for a hung Google Chat Space. Cancel its active reply and force it to stop if it ignores cancellation. Default false.",
        },
      },
      required: ["thread"],
    },
  },
  {
    name: "migrate_self",
    description:
      "Migrate THIS thread (yourself) onto a different agent/model, carrying a manifest prompt " +
      "that continues your work. Switching agent/model resets the session. Optional rebuild:true " +
      "seeds the new session from Discord history, then fires the manifest as the next live turn. " +
      "Default: the manifest is the first prompt (no Rebuild). Staged until this turn ends; on " +
      "failure the thread stays on its current agent/model.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Optional registered target agent profile id." },
        model: { type: "string", description: "Optional model id. Unlisted ids pass unchanged for the provider to validate." },
        effort: {
          type: "string",
          description: "Optional target-runtime reasoning effort, or auto to clear the override.",
        },
        manifest: {
          type: "string",
          description:
            "Required free-form continuation prompt: current state, decisions, references, and next work.",
        },
        rebuild: {
          type: "boolean",
          description:
            "If true, rebuild this thread from Discord after the switch, then run the manifest as the next live turn. Default false.",
        },
      },
      required: ["manifest"],
    },
  },
  {
    name: "model_metadata_get",
    description:
      "Read one model's cached provider metadata by its canonical id, configured agent id, or " +
      "Artificial Analysis slug. Returns null when absent. This tool never performs live network or CLI work.",
    inputSchema: {
      type: "object",
      properties: {
        idOrSlug: {
          type: "string",
          description: "Canonical model id, agent-specific model id, or cached provider slug.",
        },
      },
      required: ["idOrSlug"],
    },
  },
  {
    name: "model_metadata_query",
    description:
      "Query cached model metadata across configured agents. Supports provider, creator, availability, " +
      "context, benchmark, price, release, name, coverage, sorting, and limit filters. " +
      "This tool never performs live network or CLI work.",
    inputSchema: {
      type: "object",
      properties: {
        filters: {
          type: "object",
          properties: {
            provider: { type: "string", description: "Exact provider name, case-insensitive." },
            creator: { type: "string", description: "Exact creator name or slug, case-insensitive." },
            agent: { type: "string", description: "Configured agent profile id." },
            minContextWindow: { type: "number", minimum: 0 },
            benchmark: {
              type: "object",
              properties: {
                name: {
                  type: "string",
                  description: "AA evaluation key; omitted means Intelligence Index.",
                },
                min: { type: "number", minimum: 0 },
              },
              required: ["min"],
            },
            maxPrice: {
              type: "object",
              properties: {
                input: { type: "number", minimum: 0, description: "Maximum input $/Mtok." },
                output: { type: "number", minimum: 0, description: "Maximum output $/Mtok." },
              },
            },
            releasedAfter: { type: "string", description: "Exclusive YYYY-MM-DD lower bound." },
            nameContains: { type: "string", description: "Case-insensitive id/name/slug substring." },
            hasBenchmark: { type: "boolean", description: "True excludes uncovered models; false selects them." },
          },
        },
        sort: {
          type: "object",
          properties: {
            field: {
              type: "string",
              enum: ["benchmark", "price", "inputPrice", "outputPrice", "contextWindow", "releaseDate", "name"],
            },
            direction: { type: "string", enum: ["asc", "desc"] },
            benchmark: { type: "string", description: "AA evaluation key when field is benchmark." },
          },
          required: ["field"],
        },
        limit: { type: "number", minimum: 1, maximum: 100 },
      },
      required: [],
    },
  },
  {
    name: "model_value_rankings",
    description:
      "Read the latest cached Copilot model value ranking (Artificial Analysis benchmark divided by " +
      "the fixed standard task's Copilot token cost). Results are ranked by value within capability " +
      "tiers. This tool never performs live network or CLI work.",
    inputSchema: {
      type: "object",
      properties: {
        tier: {
          type: "string",
          enum: ["flagship", "balanced", "flash"],
          description: "Optional capability tier filter.",
        },
        benchmark: {
          type: "string",
          description:
            "Optional Artificial Analysis evaluations field to rank by. Defaults to the Intelligence Index rollup.",
        },
      },
      required: [],
    },
  },
  {
    name: "canary_run",
    description:
      "Run a deployment through real Discord turns, post one result card, and return the same " +
      "result as text. Durability is available for staging only.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["staging", "self"] },
        durability: {
          type: "boolean",
          description: "Run controller, bridge, combined, and sessiond restart checks.",
        },
      },
      required: ["target"],
    },
  },
  {
    name: "tester_post",
    description:
      "Post a message as the TEST bot into a test deployment, which handles it exactly like a person's " +
      "message. Only allowlisted test channels and their threads. Pass threadName to start a new thread " +
      "in a test channel first (the way a person does). Returns the thread id and message id; follow up with tester_read.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Allowlisted test channel id, or a thread id under one." },
        text: { type: "string", description: "Message text, up to 2000 characters." },
        threadName: { type: "string", description: "Start a new thread with this name in the channel, then post there." },
      },
      required: ["channel", "text"],
    },
  },
  {
    name: "tester_interact",
    description:
      "Click a button, pick from a dropdown, submit a form, run a slash command or query autocomplete in a TEST deployment, " +
      "acting as its test user. Discord's rules apply: the handler must acknowledge within 3 s (10062 after), " +
      "only once (40060), and follow-ups end after 15 min. Ephemeral replies are posted in the thread with a " +
      "marker. Returns every reply/defer/edit/modal the handlers made. Get message and button ids from tester_read.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["button", "select", "modal", "slash", "autocomplete"] },
        focused: { type: "string", description: "Focused option name for autocomplete; its value comes from options." },
        channel: { type: "string", description: "Test channel or thread id." },
        messageId: { type: "string", description: "Message holding the button or dropdown (button/select; optional for modal)." },
        customId: { type: "string", description: "The component's or modal's custom id (button/select/modal)." },
        values: { type: "array", items: { type: "string" }, description: "Picked dropdown values (select)." },
        fields: { type: "object", description: "Form field id → value (modal)." },
        command: { type: "string", description: "Slash command name, e.g. seam (slash)." },
        subcommandGroup: { type: "string" },
        subcommand: { type: "string" },
        options: { type: "object", description: "Slash option name → value, checked against the registered command." },
      },
      required: ["kind", "channel"],
    },
  },
  {
    name: "tester_read",
    description:
      "Read messages (oldest first) from an allowlisted test channel or thread as the TEST bot, including " +
      "the test deployment's replies and status-card text. Pass after (a message id) to see only newer messages.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Allowlisted test channel id, or a thread id under one." },
        after: { type: "string", description: "Only messages newer than this message id." },
        limit: { type: "number", description: "How many messages (default 20, max 100)." },
      },
      required: ["channel"],
    },
  },
  {
    name: "inspect_image",
    description:
      "Inspect an image that Seam saved under its temporary staged-attachment directory. " +
      "Use this when the prompt lists a local image path and the selected model has tool-mediated " +
      "rather than native vision. The tool sends only that staged PNG/JPEG/WebP to the configured " +
      "vision sidecar and returns untrusted visual observations as text; it cannot read arbitrary paths.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute /tmp/seam-attachments/... path supplied by Seam in the prompt.",
        },
        question: {
          type: "string",
          description: "What to inspect or extract. Omit for a general description plus OCR.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "chain",
    description:
      "Run a durable multi-hop chain: your prompt flows through each worker in order, and EACH hop's " +
      "output becomes the NEXT hop's input. `workers` is an ordered list of thread ids (stateful teammates) " +
      "and/or preset names (stateless specialists). The runtime drives every hop and survives a restart " +
      "mid-chain — you do not wait inline. The final hop's output is delivered back into `returnTo` " +
      "(your thread by default).",
    inputSchema: {
      type: "object",
      properties: {
        workers: {
          type: "array",
          items: { type: "string" },
          description: "Ordered hops — each a thread id (stateful) or preset name (stateless specialist).",
          minItems: 1,
        },
        prompt: { type: "string", description: "The initial input handed to hop 1." },
        returnTo: {
          type: "string",
          description: "Thread id to deliver the final output into. Defaults to YOUR thread.",
        },
      },
      required: ["workers", "prompt"],
    },
  },
  {
    name: "compact",
    description:
      "Compact a thread's conversation: run the premium multi-agent compaction pipeline over its history " +
      "and seed a FRESH, resumable session from the assembled summary, rebinding the thread to it. " +
      "NON-DESTRUCTIVE — the original session is preserved (recoverable / deletable from the session manager). " +
      "Targets YOUR OWN thread by default; pass `thread` (a snowflake) to compact another teammate's thread " +
      "(the actor→target is audited). Runs for MINUTES, so it does NOT block your turn: this returns immediately " +
      "and the result card posts into the target thread when the pipeline finishes. Use when a thread's context " +
      "has grown large and you want to reclaim room without losing the pinned facts / recent verbatim window. " +
      "`source` picks the history read: \"session\" (the raw session history, default) or \"discord\" " +
      "(reconstructed from the full Discord thread — use when the session history is thin or unavailable).",
    inputSchema: {
      type: "object",
      properties: {
        thread: {
          type: "string",
          description: "Thread id (snowflake) to compact. Defaults to YOUR thread.",
        },
        source: {
          type: "string",
          enum: ["session", "discord"],
          description: "Which history to compact: \"session\" (default) or \"discord\" (full thread reconstruction).",
        },
      },
      required: [],
    },
  },
  {
    name: "schedule_wake",
    description:
      "Schedule your OWN future re-entry into THIS thread: wake yourself in `delaySeconds` seconds and " +
      "replay `prompt` back to yourself as a live turn, with this thread's context intact. One-shot — it " +
      "fires once and is deleted; to keep a loop going you must call this again during the woken turn " +
      "(nothing re-arms automatically). Durable across restarts. Use for deferred follow-up: \"check back on " +
      "that build in 20 minutes\", polling until a condition holds, or picking up work after a wait. " +
      "`reason` is a short human-facing note shown when the wake fires (not an instruction). " +
      "Set `onStartup: true` instead to fire on the NEXT process boot (after a restart/redeploy) rather than at " +
      "a wall-clock time — `delaySeconds` is then ignored. Use it to resume work right after a restart. Still " +
      "one-shot: it fires once on the next boot, then it's gone.",
    inputSchema: {
      type: "object",
      properties: {
        delaySeconds: {
          type: "number",
          description: "How many seconds from now to wake (min 60, max 604800 = 7 days). Ignored when onStartup is true.",
        },
        reason: {
          type: "string",
          description: "Short human-facing reason, shown when the wake fires (telemetry, not instructions).",
        },
        prompt: {
          type: "string",
          description: "The prompt to replay to yourself on waking. Write it to stand on its own.",
        },
        onStartup: {
          type: "boolean",
          description: "Fire on the next process boot instead of at a wall-clock time. When true, delaySeconds is ignored.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "cancel_wake",
    description:
      "Cancel a pending wake you scheduled in THIS thread, by its id (as returned by schedule_wake).",
    inputSchema: {
      type: "object",
      properties: {
        wakeId: { type: "string", description: "The wake id to cancel." },
      },
      required: ["wakeId"],
    },
  },
  {
    name: "watch_create",
    description:
      "Register a CONDITION the bridge checks cheaply on an interval and re-enters THIS thread ONLY when it " +
      "actually fires — instead of you waking every N minutes to check for yourself (which burns a whole turn " +
      "each time). The bridge evaluates the predicate; you are woken with a live turn (carrying your `prompt` " +
      "plus the captured event) only on a real event.\n" +
      "Sources: `file` (fires when a path's existence/size/mtime changes, on the host this agent runs on; " +
      "use an absolute path. While that host is offline or its bridge is too old, the watch keeps waiting, " +
      "and a file made in the meantime still fires it), " +
      "`http` (GET the url; fire on a " +
      "status match via match=\"status:200\", a body regex via match=\"<regex>\", or any change by default), " +
      "`command` (run an allowlisted command; fire on non-empty stdout — a PRIVILEGED source, often disabled). " +
      "`http` and `command` run on the controller's host, NOT on this agent's host. " +
      "Default `mode:\"once\"` fires once then deletes; `mode:\"each\"` re-fires up to `maxFires`. " +
      "`expiresInSeconds` is REQUIRED — on expiry you are told so, so a wait never silently evaporates. " +
      "Prefer this over schedule_wake for \"wait until X\"; write predicates that also match FAILURE states, " +
      "not just the happy path, or a crash leaves the watch silent.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["file", "http", "command"],
          description: "What to observe: file path | http url | command (command may be disabled).",
        },
        spec: {
          type: "string",
          description: "The target: a file path, a URL, or a command string.",
        },
        match: {
          type: "string",
          description:
            "http only. \"status:NNN\" fires on that status; any other string is a body regex. Omit for change-detection.",
        },
        intervalSeconds: {
          type: "number",
          description: "How often to check. Floored per kind (file 2s, command 10s, http 30s).",
        },
        prompt: {
          type: "string",
          description: "The prompt replayed to you when the watch fires. Write it to stand on its own.",
        },
        reason: {
          type: "string",
          description: "Short human-facing note shown when it fires (telemetry, not instructions).",
        },
        mode: {
          type: "string",
          enum: ["once", "each"],
          description: "\"once\" (default): fire once then delete. \"each\": re-fire up to maxFires.",
        },
        maxFires: {
          type: "number",
          description: "For mode=\"each\": stop after this many fires (default 10).",
        },
        expiresInSeconds: {
          type: "number",
          description: "REQUIRED — auto-expire after this many seconds; on expiry you are notified.",
        },
      },
      required: ["kind", "spec", "intervalSeconds", "prompt", "expiresInSeconds"],
    },
  },
  {
    name: "watch_cancel",
    description:
      "Cancel a pending watch you registered in THIS thread, by its id (as returned by watch_create). " +
      "The row IS the poll — cancelling stops the checking entirely.",
    inputSchema: {
      type: "object",
      properties: {
        watchId: { type: "string", description: "The watch id to cancel." },
      },
      required: ["watchId"],
    },
  },
  {
    name: "watch_list",
    description:
      "List the pending watches you have registered in THIS thread (id, kind, target, interval, mode, " +
      "fire count, expiry) so you can review or cancel them. Read-only.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "poll_inbox",
    description:
      "Drain YOUR OWN inbox: read and REMOVE every message other agents (or the system) have left for you " +
      "via `send`, coalesced into one block — or \"No new messages.\" when it is empty. Deliver-once: polled " +
      "messages are deleted, so a second poll returns nothing new. You only ever see messages addressed to " +
      "YOU (self-scope — never another thread's inbox). Delivery is pull-only, so call this to pick up " +
      "asynchronous notes left for you without waiting on a fresh chat turn — mid-turn, or at the start of one. " +
      "Some messages are flagged PRIORITY: they are surfaced FIRST and mean you should abandon your current plan " +
      "and reorient to them, even mid-task; ordinary notes you merely fold into your current plan.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "send",
    description:
      "Leave a message in another thread's INBOX for that agent to read on its NEXT poll_inbox. " +
      "PULL-ONLY delivery: this does NOT start or interrupt a turn and does NOT enqueue a dispatch — the " +
      "message simply waits in the target's inbox until that agent polls for it. THIS IS THE KEY DIFFERENCE " +
      "FROM forward/handoff, which both START A TURN in the target right now: use forward/handoff when you " +
      "need the target to act immediately, and `send` when you only want to leave a note for whenever it next " +
      "checks. `to` is the target thread id; the message is recorded as coming FROM you. " +
      "Set `priority: true` to flag the message URGENT: it means \"the target should ABANDON its current plan " +
      "and reorient to this at its next poll\" (the target sees it FIRST, framed distinctly), versus a normal " +
      "note (priority omitted/false) it merely absorbs into its current plan. Priority is STILL pull-only and " +
      "queued — it does NOT cancel or interrupt the target's turn; it only changes how urgently the message " +
      "reads when polled. " +
      "Set `interrupt: true` to run `message` as the target's NEXT turn, ahead of queued dispatches. " +
      "Running work is NOT cancelled, and queued work keeps its order and runs afterwards. This is not an " +
      "inbox note. `interrupt` supersedes `priority`. With `interrupt`, `fresh:false` (default) keeps the " +
      "session/context; `fresh:true` resets it only when the directive starts, after the active turn finishes.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Target thread id whose inbox to leave the message in." },
        message: { type: "string", description: "The message to queue for the target agent." },
        priority: {
          type: "boolean",
          description:
            "When true, flag the message urgent: the target should abandon its current plan and reorient " +
            "to it at its next poll_inbox. Default false (a normal note). Still pull-only — never interrupts a " +
            "turn. Ignored when `interrupt:true` is also set (interrupt supersedes priority).",
        },
        interrupt: {
          type: "boolean",
          description:
            "When true, queue the directive as the target's next turn ahead of pending dispatches. " +
            "Never cancels running work; queued work runs afterwards in order. Default false. Supersedes priority.",
        },
        fresh: {
          type: "boolean",
          description:
            "Only meaningful with `interrupt:true`. false (default) keeps the target's session/context so it " +
            "uses its existing context; true resets the session when the directive starts, never during the active turn.",
        },
      },
      required: ["to", "message"],
    },
  },
  {
    name: "config_describe",
    description:
      "Describe YOUR thread's effective configuration and WHY each value is what it is. " +
      "Returns the effective agent / model / effort / cwd / permission, and for each one " +
      "WHICH layer set it (channel preset vs thread preset vs session config vs bot default) — " +
      "so you can answer questions like \"what model am I on?\" or \"why is my working directory wrong?\". " +
      "Also lists the scheduled prompts and presets visible in this thread. Read-only: it changes nothing, " +
      "and it only ever reports YOUR OWN thread (cross-thread config is a separate privileged capability).",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          description:
            "Optional. Only \"self\" (or your own thread id) is allowed — describing another " +
            "thread's config is privileged and not available here. Defaults to your own thread.",
        },
      },
      required: [],
    },
  },
  {
    name: "config_propose",
    description:
      "Propose a configuration change for YOUR OWN thread. This does NOT apply anything: it posts a " +
      "confirmation card in your thread showing the exact before→after diff, and a human must click " +
      "Apply before it takes effect. Provide EXACTLY ONE of `session`, `preset`, `channelPreset`, `threadPreset`, `schedule`, or `models`.\n" +
      "- models: hide/unhide [agent[@host]:]model-glob patterns across this deployment; a config admin confirms. Pinned models and exact typed ids keep working.\n" +
      "- session: your thread's own runtime config (agent, model, effort, role, cwd, permission, statusCardStyle, simpleCardGif, disableThreadPrefix).\n" +
      "- preset: create/update a reusable specialist preset in this thread's project (including an optional role copied on apply).\n" +
      "- threadPreset: THIS thread's own preset in channel-presets.json (agent/model/role/cwd/effort/rider/statusCardStyle/simpleCardGif/disableThreadPrefix/detached/location/tts). " +
      "Applies to this thread ONLY. Other fields override the channel preset; riders are additive: channel first, then thread. " +
      "`detached:true` stops treating this thread as a session (no bot replies; does not delete history). " +
      "`tts:true` speaks each completed turn as an ogg attachment (default off).\n" +
      "- channelPreset: this channel's shared preset in channel-presets.json (agent/model/role/cwd/effort/rider/statusCardStyle/simpleCardGif/disableThreadPrefix). " +
      "Applies to EVERY thread under the channel (statusCardStyle and simpleCardGif are inherited live at render time). May be disabled by the deployment; `locked` can NEVER be changed.\n" +
      "- schedule: create/update/enable/disable/delete a scheduled prompt for THIS thread. Translate the " +
      "user's natural-language cadence into a standard cron expression (e.g. \"every weekday at 7am\" → " +
      "\"0 7 * * 1-5\"); the card echoes the parsed cadence AND the resolved next run time so a timezone " +
      "mistake is visible before Apply. An invalid cron or timezone is refused before anything is written. " +
      "NOTE: scheduled prompts carry NO file attachments, anywhere — a mutation naming one is refused. " +
      "For substantial instructions, commit a runbook to the repository and have `promptText` ask the " +
      "agent to read it.\n" +
      "Except for deployment-wide model hiding, you can only change your OWN thread/channel, and a " +
      "locked channel refuses every change.",
    inputSchema: {
      type: "object",
      properties: {
        models: {
          type: "object",
          properties: { action: { type: "string", enum: ["hide", "unhide"] }, pattern: { type: "string" } },
          required: ["action", "pattern"],
          additionalProperties: false,
        },
        session: {
          type: "object",
          description: "Tier A — your thread's own session config.",
          properties: {
            agent: { type: "string", description: "Agent profile id." },
            model: { type: "string", description: "Model id." },
            role: { type: "string", description: "Free-form naming role. Empty or auto clears it." },
            disableThreadPrefix: {
              type: "boolean",
              description: "true leaves this thread's name completely untouched; false clears the session opt-out.",
            },
            effort: { type: "string", description: "Reasoning effort level (agent-dependent)." },
            cwd: { type: "string", description: "Working directory." },
            permission: {
              type: "string",
              enum: ["always", "ask", "deny"],
              description: "Permission policy.",
            },
            mode: {
              type: "string",
              description: "ACP mode id (what `/seam mode` sets). Empty string clears it.",
            },
            statusCardStyle: {
              type: "string",
              enum: ["full", "simple"],
              description:
                "Per-turn status-card layout. \"full\" is the default (repo/model/action/effort). " +
                "\"simple\" is compact (state + brand icon + latest thought + elapsed + window %). " +
                "Empty string clears back to default full.",
            },
            simpleCardGif: {
              type: "boolean",
              description:
                "Random curated GIF thumbnail on the simple status card. true = on, false = off. " +
                "Only the simple card shows it. Session overlay wins over thread/channel presets.",
            },
          },
        },
        preset: {
          type: "object",
          description:
            "Tier B — a preset in this thread's project scope. Default action creates/updates; " +
            "action:\"delete\" removes the named preset (confirm card + audit, recoverable from the trail).",
          properties: {
            action: {
              type: "string",
              enum: ["upsert", "delete"],
              description: "\"upsert\" (default) creates/updates; \"delete\" removes the named preset.",
            },
            name: { type: "string", description: "Preset name (required)." },
            agent: { type: "string" },
            model: { type: "string" },
            role: { type: "string", description: "Role copied into the thread config on apply." },
            disableThreadPrefix: { type: "boolean", description: "Naming opt-out copied on apply." },
            effort: { type: "string" },
            description: { type: "string" },
            permission: { type: "string", enum: ["always", "ask", "deny"] },
            repoPath: {
              type: "string",
              description: "Working directory for this preset worker. Empty string clears it.",
            },
            instructions: {
              type: "string",
              description:
                "The preset worker's identity/personality — injected as a <seam-worker-identity> " +
                "block when the preset runs as a handoff/dispatch worker. Empty string clears it.",
            },
            statusCardStyle: {
              type: "string",
              enum: ["full", "simple"],
              description:
                "Status-card layout baked into this preset. Empty string clears it so apply " +
                "does not touch the thread's style.",
            },
          },
          required: ["name"],
        },
        threadPreset: {
          type: "object",
          description:
            "Tier C — THIS thread's own preset (channel-presets.json `threads`). Applies to this " +
            "thread only and overrides the channel preset per-field. `locked` is not settable. " +
            "`detached` is a raw boolean (not a wrapped value): true = this thread is not a session.",
          properties: {
            agent: { type: "string" },
            model: { type: "string" },
            role: { type: "string", description: "Free-form naming role. Empty or auto clears." },
            disableThreadPrefix: {
              type: "boolean",
              description: "true opts this thread out of all automatic naming; false clears the opt-out.",
            },
            cwd: { type: "string" },
            effort: { type: "string" },
            rider: { type: "string", description: "Extra per-turn harness-preamble rule for this thread." },
            statusCardStyle: {
              type: "string",
              enum: ["full", "simple"],
              description:
                "Thread-preset status-card layout. Overrides the channel preset; session `/seam config card` still wins. Empty string clears it.",
            },
            simpleCardGif: {
              type: "boolean",
              description:
                "Thread-preset simple-card GIF. Overrides the channel preset; session `/seam config gif` still wins.",
            },
            detached: {
              type: "boolean",
              description:
                "If true, this thread is detached: allowlisted users can chat but the bot will not " +
                "reply and will not bind a session. false re-attaches (next message binds/resumes). " +
                "Does not delete history. `locked` remains unsettable.",
            },
            location: {
              type: "string",
              description:
                "Host this thread's agent runs on: \"local\" (default) or a paired bridge id. " +
                "Omit / empty / \"local\" ⇒ loopback. Changing location starts a fresh session on that host.",
            },
            tts: {
              type: "boolean",
              description:
                "If true, after each completed turn seam synthesizes the visible reply " +
                "with Gemini TTS and attaches an ogg. false / omit = off (the default). " +
                "Thread-only — does not restart the session.",
            },
            ttsVoice: {
              type: "string",
              description:
                "Gemini prebuilt TTS voice name (Kore, Puck, …). Empty string clears " +
                "back to the env default. Samples play on /seam config tts Voice…",
            },
            ttsPace: {
              type: "string",
              enum: ["slow", "natural", "fast", "faster"],
              description: "Spoken pacing (director's note). natural / empty clears.",
            },
            ttsStyle: {
              type: "string",
              enum: ["neutral", "warm", "clear"],
              description: "Spoken style (director's note). neutral / empty clears.",
            },
          },
        },
        channelPreset: {
          type: "object",
          description:
            "Tier C — this channel's shared preset (channel-presets.json). Applies to every thread " +
            "under the channel. `locked` is not settable.",
          properties: {
            agent: { type: "string" },
            model: { type: "string" },
            role: { type: "string", description: "Channel-wide fallback naming role. Empty or auto clears." },
            disableThreadPrefix: {
              type: "boolean",
              description: "true opts every thread in this channel out of automatic naming; false clears this channel flag.",
            },
            cwd: { type: "string" },
            effort: { type: "string" },
            rider: { type: "string", description: "Extra per-turn harness-preamble rule." },
            statusCardStyle: {
              type: "string",
              enum: ["full", "simple"],
              description:
                "Channel-wide status-card layout. Every thread inherits this live at render time unless it has its own overlay. Empty string clears it.",
            },
            simpleCardGif: {
              type: "boolean",
              description:
                "Channel-wide simple-card GIF thumbnail. Inherited live unless a thread/session overlay wins.",
            },
            hostTools: {
              type: "boolean",
              description:
                "Admin-only. Expose host_exec, host_push, and host_pull to every thread in this channel.",
            },
          },
        },
        schedule: {
          type: "object",
          description:
            "Tier D — a scheduled prompt bound to THIS thread. `create` needs name + promptText + cron; " +
            "update/enable/disable/delete need `id` (from config_describe). Scheduled prompts have no file " +
            "attachments: any attachment-shaped key is rejected. Point `promptText` at a repository runbook instead.",
          properties: {
            action: {
              type: "string",
              enum: ["create", "update", "enable", "disable", "delete"],
              description: "Which operation to propose.",
            },
            id: {
              type: "string",
              description: "Target schedule id (required for update/enable/disable/delete; from config_describe).",
            },
            name: { type: "string", description: "Human name for the schedule (required on create)." },
            promptText: { type: "string", description: "The prompt the job runs each fire (required on create)." },
            cron: {
              type: "string",
              description:
                "Standard cron expression — translate the NL cadence into this (\"every weekday at 7am\" → " +
                "\"0 7 * * 1-5\"). Hard-validated; a bad expression is refused before persisting.",
            },
            timezone: {
              type: "string",
              description: "IANA timezone, e.g. \"America/Chicago\". Defaults to the deployment default on create.",
            },
            sessionMode: {
              type: "string",
              enum: ["isolated", "live"],
              description:
                "\"isolated\" (default) runs each fire in a throwaway session; \"live\" runs it as a turn in " +
                "THIS thread (model/cwd/targetChannel/outputType are then ignored).",
            },
            model: { type: "string", description: "Isolated-mode model override. null = thread default." },
            cwd: { type: "string", description: "Isolated-mode working directory. null = thread default." },
            targetChannel: {
              type: "string",
              description: "Isolated-mode: channel/thread id to post output to. null = this thread.",
            },
            outputType: {
              type: "string",
              enum: ["card", "messages"],
              description: "Isolated-mode: render results as status cards or plain messages.",
            },
            catchupSeconds: {
              type: "number",
              description: "Retained for compatibility. A missed next-run always fires once on boot; this window is no longer consulted.",
            },
          },
          required: ["action"],
        },
      },
      required: [],
    },
  },
  {
    name: "create_choice",
    description:
      "Publish a frozen click-card in THIS thread. One click emits one prompt (live / isolated / thread snowflake). " +
      "Participants cannot create cards. Options freeze at publish — no edit-in-place. Prefer the agent guide " +
      "docs/agent-guides/interactive-prompts.md over this blurb.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Card title (≤256)." },
        body: { type: "string", description: "Optional text on the card. Not emitted." },
        maxClicks: { type: "number", description: "Total successful claims (default 1, cap 100). Always one click per user." },
        targetUserId: { type: "string", description: "Optional Discord user id who alone may click." },
        defaultTarget: {
          type: "object",
          description: 'Default destination if an option omits target. { type: "live"|"isolated"|"thread", threadId? }.',
        },
        options: {
          type: "array",
          description: '1–25 options: { label, kind: "prompt"|"custom", payload?, target? }. Labels may be up to 500 characters and are returned in full; prompt requires payload.',
        },
        select: {
          type: "object",
          description:
            'Multi-select: dropdown + Confirm, one combined prompt. { min?, max? } (min default 1, max default options.length). All options must be kind:"prompt". Cannot combine with maxClicks>1 (v1).',
        },
        ingress: {
          type: ["boolean", "object"],
          description:
            "If true or an object, mint an HTTP ingest token. POST /ingest with Bearer token is a custom submit. See docs/agent-guides/interactive-prompts.md.",
        },
      },
      required: ["title", "options"],
    },
  },
  {
    name: "list_choices",
    description: "Find open existing choice cards in your configured project channels. Frozen options and selection delegation are included. No selection is made.",
    inputSchema: { type: "object", properties: { channel: { type: "string", description: "Optional project channel ID; omit to list cards in your visible projects." } } },
  },
  {
    name: "get_choice",
    description: "Inspect an existing choice card's frozen options, source link, agent/human selection and existing dispatch delivery state in your project scope.",
    inputSchema: { type: "object", properties: { choiceId: { type: "string" } }, required: ["choiceId"] },
  },
  {
    name: "select_choice",
    description: "Select frozen options on an existing project choice card only with explicit owner delegation. Attributed to YOUR authenticated agent session, never a human. The same single-use claim and ordinary option dispatch run; repeated calls/human races cannot select twice.",
    inputSchema: { type: "object", properties: {
      choiceId: { type: "string" }, optionIndex: { type: "integer", minimum: 0, description: "Zero-based frozen option index for a single selection." },
      optionIndices: { type: "array", items: { type: "integer", minimum: 0 }, description: "Frozen option indices for a multi-select Confirm." },
      customText: { type: "string", description: "Response for an existing custom option; frozen prompt options ignore it." },
    }, required: ["choiceId"] },
  },
  {
    name: "cancel_choice",
    description:
      "Cancel an open choice card you published in THIS thread. Participants cannot cancel. Exhausted/cancelled cards have disabled buttons.",
    inputSchema: {
      type: "object",
      properties: {
        choiceId: { type: "string", description: "Id returned by create_choice." },
      },
      required: ["choiceId"],
    },
  },
  {
    name: "submit_result",
    description:
      "Declare the HTTP body for an ingest-triggered turn. First successful call wins. Optional resultSchema on the card is validated. See docs/agent-guides/interactive-prompts.md.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
    },
  },
  {
    name: "create_ingest",
    description:
      "Mint a headless HTTP ingest endpoint (no Discord card). Token shown once. Isolated silent scoring; retries unlimited unless uniqueStudent. preset is resolved at fire (not snapshot). Set thread instead to make each POST a live handoff into that thread's own session (no HTTP result). See docs/agent-guides/interactive-ingest.md.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short name for /seam workflows (≤80)." },
        wrapper: { type: "string", description: "Frozen instructions merged ahead of each POST body." },
        resultSchema: { type: "object", description: "Optional JSON Schema for submit_result." },
        corsOrigins: { type: "array", items: { type: "string" } },
        uniqueStudent: { type: "boolean", description: "If true, same studentId cannot submit twice. Default false." },
        notifyThread: { type: "string", description: "Optional Discord snowflake to copy an isolated job's working into. Omitted = no Discord. Not with thread." },
        thread: {
          type: "string",
          description:
            "Discord thread snowflake in THIS channel. Each POST becomes a normal live turn in that thread's own session — its agent/model/history, no report-back and no HTTP result body (POST with ?wait=0 and expect 202). Cannot combine with preset/agent/model/effort/cwd/notifyThread. Concurrent POSTs queue on that thread's turn queue.",
        },
        preset: {
          type: "string",
          description:
            "Project preset name. Resolved at each POST (agent/model/effort/cwd + instructions). Cannot combine with agent/model/effort/cwd.",
        },
        cwd: { type: "string", description: "Override spawn cwd. Default: this thread's repo. Not with preset." },
        agent: { type: "string", description: "Override agent id. Default: this thread's agent. Not with preset." },
        model: { type: "string", description: "Not with preset." },
        effort: { type: "string", description: "Not with preset." },
      },
      required: ["name"],
    },
  },
  {
    name: "cancel_ingest",
    description:
      "Revoke a headless ingest endpoint you minted in THIS thread. In-flight jobs finish; new POSTs 409.",
    inputSchema: {
      type: "object",
      properties: {
        ingestId: { type: "string", description: "Id returned by create_ingest." },
      },
      required: ["ingestId"],
    },
  },
  {
    name: "create_live_help",
    description:
      "Join a Discord voice channel as Gemini Live (audio↔audio tutoring). Parallel to this text session — does not block. Course participants may request their own live-help session. See docs/agent-guides/live-help.md.",
    inputSchema: {
      type: "object",
      properties: {
        voiceChannelId: {
          type: "string",
          description: "Discord voice channel snowflake to join. Required.",
        },
        system: {
          type: "string",
          description: "Packed lesson / student / problem instruction for Gemini. Required.",
        },
        historySummary: {
          type: "string",
          description: "Optional short text seed (not a file library).",
        },
        notifyThread: {
          type: "string",
          description: "Optional Discord snowflake for input/output transcripts. Omitted = no transcript posts.",
        },
        preset: {
          type: "string",
          description: "Optional project preset name, stored for end-of-call report-back. Not the Live model.",
        },
      },
      required: ["voiceChannelId", "system"],
    },
  },
  {
    name: "cancel_live_help",
    description: "Hang up a live-help Gemini voice call you minted from THIS thread.",
    inputSchema: {
      type: "object",
      properties: {
        liveId: { type: "string", description: "Id returned by create_live_help." },
      },
      required: ["liveId"],
    },
  },
] as const;

const HOST_TOOLS = [
  {
    name: "host_exec",
    description:
      "Run a non-interactive shell command on a connected paired host. Output is bounded and reports " +
      "truncation; failures preserve the offline, timeout, signal, or non-zero-exit cause.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Paired bridge id, including local." },
        command: { type: "string", description: "Non-interactive shell command." },
        cwd: { type: "string", description: "Optional host cwd. The bridge user permissions are the limit." },
        timeoutSec: {
          type: "number",
          minimum: 1,
          maximum: 900,
          description: "Optional timeout in seconds (default 30, maximum 900).",
        },
      },
      required: ["host", "command"],
    },
  },
  {
    name: "host_push",
    description:
      "Copy one file from this agent session's host to a paired target host through the controller. " +
      "Paths are host paths; the existing attachment size cap applies.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Target paired bridge id, including local." },
        from: { type: "string", description: "Source path on this agent session's host." },
        to: { type: "string", description: "Destination path on the target host." },
      },
      required: ["host", "from", "to"],
    },
  },
  {
    name: "host_pull",
    description:
      "Copy one file from a paired source host to this agent session's host through the controller. " +
      "Paths are host paths; the existing attachment size cap applies.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Source paired bridge id, including local." },
        from: { type: "string", description: "Source path on the paired host." },
        to: { type: "string", description: "Destination path on this agent session's host." },
      },
      required: ["host", "from", "to"],
    },
  },
] as const;

const HOST_TOOL_NAMES = new Set<string>(HOST_TOOLS.map((tool) => tool.name));
export const KERNEL_MCP_TOOL_NAMES = [...TOOLS, ...HOST_TOOLS].map(tool => tool.name);
const SPACE_TOOL = {
  name: "spaces",
  description: "List bound Google Chat session Spaces with canonical spaces/<id> targets, names, links, session identity, busy/idle and self. Native topics share the Space session. Gone or unavailable is distinct from idle. A root Space is its own context; parentRef is the existing legacy/project context, not a Discord parent. Use these targets for handoff, forward and returnTo.",
  inputSchema: { type: "object", properties: {}, required: [] },
};

const HOST_TOOL_INSTRUCTIONS = [
  "- host_exec(host, command, cwd?, timeoutSec?): run a bounded non-interactive command on a paired host.",
  "- host_push(host, from, to): copy a file from this agent's host to a paired host.",
  "- host_pull(host, from, to): copy a file from a paired host to this agent's host.",
].join("\n");
const INSTRUCTIONS = [
  "You are one teammate in a shared workspace of parallel agent threads. These tools let you",
  "coordinate with the others without leaving your own turn:",
  "",
  "- threads(): list teammate threads plus routing `busy` and composed work progress. START",
  "  HERE for same-channel coordination; `busy` tells you",
  "  HOW to reach a teammate: busy ⇒ prefer send (pull-only, won't interrupt); idle ⇒ handoff/forward land",
  "  a turn cleanly. The entry marked isSelf is YOUR OWN thread — never hand off to it.",
  "- model_metadata_get(idOrSlug): read one model's cached metadata by id or provider slug.",
  "- model_metadata_query(filters?, sort?, limit?): query cached metadata across configured agents.",
  "- model_value_rankings(tier?, benchmark?): read cached Copilot value rankings by capability tier;",
  "  valid effort tiers are metadata only, and the default benchmark is the AA Intelligence Index.",
  "- tester_post(channel, text, threadName?) / tester_read(channel, after?, limit?): drive a TEST deployment as",
  "  a person through its test bot, in allowlisted test channels only; read its replies back.",
  "- tester_interact(kind, channel, ...): click, pick, submit a form, or run a slash command in a TEST deployment.",
  "- canary_run(target, durability?): run staging or this deployment through Discord and post one result card; durability is staging-only.",
  "- handoff(worker, prompt, returnTo?, reportBack?): delegate a task. `worker` is a thread id (a stateful",
  "  teammate) or a preset name (a fresh stateless specialist). You do NOT block — the worker's",
  "  result is dispatched back when it completes; use reportBack:false to skip the report-back.",
  "- forward(to, content, reportBack?): relay a message into another thread (thin handoff, no specialist framing). Use reportBack:false to skip the report-back.",
  "- steer(thread, prompt): queue a course correction as a separate turn after running and already queued work, preserving its session.",
  "- configure_thread(thread, agent?, cwd?, model?, effort?, role?, disableThreadPrefix?, fastMode?, rebuild?): reconfigure a teammate in YOUR channel; agent@host binds that host (bare agent keeps the current host), cwd uses the shared repo picker path. Returns exact changed/no-change identity and posts a target confirmation card. rebuild:true then runs deterministic Discord reconstruction with a durable card in the target (and may be used alone). A busy target is queued and acknowledged immediately; its outcome appears there. Agent/host switches reset context; repo changes wait for an in-flight turn to finish. `fastMode` defaults off and requires the current live model's option: Codex applies live, preserving ACP/context and increasing quota/credit usage; Claude forges a fresh session and spends paid usage credits.",
  "- reset_thread_session(thread): deliberately drop a teammate's context and forge a fresh session with its current agent/model.",
  "- From an owner-approved maintenance thread, use reset_thread_session or configure_thread with rebuild:true to maintain a named Google Chat Space by ID or URL. Add stopCurrentReply:true for a hung reply. Space rebuild accepts no configuration fields.",
  "- migrate_self(agent?, model?, effort?, manifest, rebuild?): migrate YOUR OWN thread after this turn ends. Default: the manifest is the replacement session's first prompt. rebuild:true rebuilds from Discord history first, then fires the manifest as the next live turn. Purpose-agnostic and rollback-safe.",
  "- search_messages(query, threads?, author?, since?, limit?): search your thread, local siblings or explicit owner-configured project thread IDs.",
  "- read_messages(thread, around?/before?/after?, limit?): read a bounded local or owner-configured project message window; use around on a search hit.",
  "- peek(thread, count?): cross-channel recent-N read by raw Discord thread id; shares the reader but does not require a Seam session.",
  "- chain(workers, prompt, returnTo?): pipe a prompt through an ordered list of workers where each",
  "  hop's output feeds the next; the final output is delivered back to you. Durable across restarts.",
  "- schedule_wake(delaySeconds, prompt, reason?): wake YOURSELF later in this thread and replay `prompt`",
  "  as a live turn (context intact). One-shot and durable — it fires once, then is deleted; re-arm during",
  "  the woken turn to continue a loop. This is the working substrate for \"wake me in N minutes\"; the",
  "  native ScheduleWakeup / Monitor tools do NOT function here, so use this instead.",
  "- cancel_wake(wakeId): cancel a pending wake you scheduled.",
  "- list_choices / get_choice / select_choice: inspect existing project cards and select only with explicit owner delegation; agent identity and ordinary single-use delivery are preserved. See docs/agent-guides/interactive-prompts.md.",
  "- create_choice / cancel_choice / submit_result: frozen click-cards; HTTP ingest + declared JSON result. Participants cannot author. See docs/agent-guides/interactive-prompts.md.",
  "- create_ingest / cancel_ingest: headless HTTP endpoint (no Discord card). Isolated silent scoring, retries unlimited. Token once. Same POST /ingest + submit_result. `thread` instead makes each POST a live handoff into that thread (no HTTP result).",
  "- create_live_help / cancel_live_help: Gemini joins a Discord voice channel (audio↔audio). Parallel to this text session. Course participants may start and stop their own live-help session. See docs/agent-guides/live-help.md.",
  "- watch_create(kind, spec, intervalSeconds, prompt, expiresInSeconds, ...): register a CONDITION the bridge",
  "  checks cheaply and re-enters you ONLY when it fires (file/http/command source). Prefer this over a",
  "  schedule_wake poll loop for \"wait until X\" — the bridge does the checking, so a turn is spent only on a",
  "  real event, not on repeatedly producing \"no\". Always set expiresInSeconds; watch_list / watch_cancel manage them.",
  "- compact(thread?, source?): run the premium multi-agent compaction pipeline on a thread (yours by default,",
  "  or a named teammate's) and reseed it from the summary — non-destructive (the original session is kept). It",
  "  runs for minutes and does NOT block you: it returns at once and the result posts into the target thread.",
  "- send(to, message): leave a PULL-ONLY message in another thread's inbox for its NEXT poll_inbox. Unlike",
  "  forward/handoff (which start a turn in the target now), send does NOT start or interrupt a turn — the",
  "  message simply waits until that agent polls. Use it to reach a teammate without forcing a new turn.",
  "- poll_inbox(): drain YOUR OWN inbox — read and remove the messages other agents left you via send",
  "  (deliver-once, self-scope). Call it to pick up asynchronous notes without waiting on a fresh chat turn.",
  "- config_describe(): report YOUR thread's effective config AND the FULL definition of every scheduled",
  "  prompt (incl. its promptText + id) and preset visible here — the way to answer \"what does my morning",
  "  schedule do?\" and to find the `id` a schedule edit needs.",
  "- config_propose(schedule|session|preset|channelPreset): propose a change (a human confirms via card).",
  "  The `schedule` branch creates/updates/enables/disables/deletes a scheduled prompt from a natural-language",
  "  cadence — translate it to cron; the card shows the parsed cadence + resolved next run before Apply.",
  "",
  "Prefer handoff to a preset for well-scoped specialist work, and to a thread id when a specific",
  "teammate already holds the context. Use chain when work has a fixed multi-stage pipeline.",
  "Correlation and delivery are handled for you.",
].join("\n");

/**
 * The shared seam-MCP HTTP server. `start()` binds an ephemeral loopback port;
 * read `.port` afterwards to build per-session injection entries.
 */


export class SeamMcpServer {
  private readonly deps: SeamMcpServerDeps;
  private readonly logger: Logger;
  private server?: http.Server;
  private boundPort?: number;
  /**
   * #174 shutdown admission. Tools here mutate the store and enqueue dispatch
   * specs, and MCP was left open across the whole phase-1 quiesce — so a tool
   * call arriving after the snapshot could write to a store that was about to
   * close. Both entry points (`start()`'s own listener and `handleRequest`
   * from the health proxy) funnel through `handle()`, so ONE gate there covers
   * both by construction.
   */
  private admissionOpen = true;
  /** Calls admitted before the gate closed, so shutdown can wait for them. */
  private readonly inFlight = new Set<Promise<void>>();

  constructor(deps: SeamMcpServerDeps) {
    this.deps = deps;
    this.logger = deps.logger.child({ comp: "seam-mcp" });
  }

  /** Bind 127.0.0.1:0 (ephemeral) and start serving. Idempotent. */
  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => void this.handle(req, res));
    keepIdleConnections(server);
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        this.boundPort = (server.address() as AddressInfo).port;
        resolve();
      });
    });
    this.logger.info({ port: this.boundPort }, "seam-mcp server listening");
  }

  /** The ephemeral port the server bound to (after `start()`). */
  get port(): number {
    if (this.boundPort === undefined) throw new Error("SeamMcpServer not started");
    return this.boundPort;
  }

  /**
   * Synchronously refuse NEW tool calls. Separate from `stop()` on purpose:
   * closing admission must happen before the quiesce snapshot, while awaiting
   * connection close must not — see `stop()`.
   */
  closeAdmission(): void {
    if (!this.admissionOpen) return;
    this.admissionOpen = false;
    if (this.server) releaseIdleConnections(this.server);
    this.logger.info({ inFlight: this.inFlight.size }, "seam-mcp admission closed");
  }

  /** True once shutdown has refused new tool calls. */
  get admissionClosed(): boolean {
    return !this.admissionOpen;
  }

  /** How many admitted tool calls are still running. */
  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /**
   * Await tool calls admitted before `closeAdmission()`, bounded. Runs while
   * the store is still open, which is the entire point: an admitted call's
   * ledger write and dispatch enqueue must land.
   */
  async drainRequests(
    timeoutMs: number,
    clock?: DeadlineClock,
  ): Promise<{ drained: boolean; outstanding: number }> {
    if (this.inFlight.size === 0) return { drained: true, outstanding: 0 };
    await raceDeadline(Promise.allSettled([...this.inFlight]), timeoutMs, clock);
    const outstanding = this.inFlight.size;
    if (outstanding > 0) {
      this.logger.warn({ outstanding, timeoutMs }, "seam-mcp request drain timed out");
    }
    return { drained: outstanding === 0, outstanding };
  }

  /**
   * Close the listener. BOUNDED: `server.close()` waits for every open
   * connection to end, so an unbounded await here could stall shutdown
   * indefinitely — precisely when a hung tool call is what caused the quiesce
   * timeout in the first place. Past the deadline the process exits anyway and
   * the socket dies with it.
   */
  async stop(opts: { timeoutMs?: number; clock?: DeadlineClock } = {}): Promise<void> {
    this.closeAdmission();
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    const timeoutMs = opts.timeoutMs ?? 5000;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    const deadline = await raceDeadline(closed, timeoutMs, opts.clock);
    if (deadline.timedOut) {
      // The logged field is the caller's timeoutMs, absent when they omitted it.
      this.logger.warn({ timeoutMs: opts.timeoutMs }, "seam-mcp close timed out; abandoning");
    }
  }

  // --- HTTP / JSON-RPC plumbing -------------------------------------------

  /** Public so the health server can proxy `/mcp` for remote (bridge) agents. */
  async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    return this.handle(req, res);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // #174: refuse before reading the body, so nothing this call would do can
    // start. Shared by the direct listener and the health `/mcp` proxy.
    if (!this.admissionOpen) {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "30" });
      res.end(JSON.stringify(rpcError(null, -32000, "seam-acp is restarting; retry shortly")));
      return;
    }
    const tracked = this.handleAdmitted(req, res).finally(() => {
      this.inFlight.delete(tracked);
    });
    this.inFlight.add(tracked);
    return tracked;
  }

  private async handleAdmitted(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    if (req.method !== "POST" || mcpPathname(req.url) !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }

    let body: string;
    try {
      body = await readBody(req);
    } catch (err) {
      this.logger.warn({ err }, "failed to read request body");
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32700, "parse error")));
      return;
    }

    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(body) as JsonRpcRequest;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32700, "parse error")));
      return;
    }

    // Notifications (no `id`) get a bare 202 with no JSON-RPC body.
    const isNotification = msg.id === undefined || msg.id === null;

    const token = sessionTokenFromRequest(req);
    const callerHost = new URLSearchParams(req.url?.split("?")[1]).get("seamHost") || undefined;
    const response = await this.dispatch(msg, token, callerHost);

    if (isNotification) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(response));
  }


  private hostToolsAvailable(record: SessionRecord): boolean {
    return Boolean(
      this.deps.hostToolsEnabled?.(record) &&
      this.deps.hostExec &&
      this.deps.hostPush &&
      this.deps.hostPull
    );
  }

  private hostToolsAvailableForToken(token: string | undefined): boolean {
    const record = this.deps.resolveSession(token);
    return Boolean(record && this.hostToolsAvailable(record));
  }

  private toolsForToken(token: string | undefined) {
    const base = this.hostToolsAvailableForToken(token) ? [...TOOLS, ...HOST_TOOLS] : TOOLS;
    const record = this.deps.resolveSession(token);
    return [...base.filter(tool => tool.name !== "inspect_image" || this.deps.inspectImage), ...(record?.platform === "google-chat" && this.deps.listSpaces ? [SPACE_TOOL] : []), ...(record ? this.deps.pluginTools?.list({ threadId: record.channelRef, parentId: record.parentRef ?? undefined, platform: record.platform }).map(tool => tool.descriptor) ?? [] : [])];
  }

  private instructionsForToken(token: string | undefined): string {
    const base = this.hostToolsAvailableForToken(token)
      ? `${INSTRUCTIONS}\n${HOST_TOOL_INSTRUCTIONS}`
      : INSTRUCTIONS;
    const record = this.deps.resolveSession(token);
    const instructions = record ? this.deps.pluginTools?.list({ threadId: record.channelRef, parentId: record.parentRef ?? undefined, platform: record.platform }).map(tool => tool.instruction) ?? [] : [];
    return [base, ...(this.deps.inspectImage ? ["- inspect_image(path, question?): inspect a Seam-staged image through the configured vision sidecar."] : []), ...(record?.platform === "google-chat" ? ["Use spaces() to discover bound Chat session Spaces. handoff/forward accept canonical spaces/<id> or Google Chat Space links, and queue behind work in that Space. Explicit returnTo accepts the same addresses."] : []), ...instructions].join("\n");
  }

  private async dispatch(
    msg: JsonRpcRequest,
    token: string | undefined,
    callerHost?: string
  ): Promise<JsonRpcResponse> {
    const id = msg.id ?? null;
    switch (msg.method) {
      case "initialize":
        return rpcResult(id, {
          protocolVersion:
            typeof msg.params?.protocolVersion === "string"
              ? msg.params.protocolVersion
              : DEFAULT_PROTOCOL_VERSION,
          serverInfo: { name: "seam-mcp", version: "1.0.0" },
          capabilities: { tools: {} },
          instructions: this.instructionsForToken(token),
        });
      case "notifications/initialized":
      case "initialized":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: this.toolsForToken(token) });
      case "tools/call":
        return this.callTool(id, msg.params, token, callerHost);
      default:
        return rpcError(id, -32601, `method not found: ${msg.method}`);
    }
  }

  private async callTool(
    id: JsonRpcId,
    params: JsonRpcRequest["params"],
    token: string | undefined,
    callerHost?: string
  ): Promise<JsonRpcResponse> {
    const record = this.deps.resolveSession(token);
    if (!record) {
      // Unknown/missing token — the caller cannot be identified. Fail loudly
      // rather than guess a thread. Split the message so reconnect bugs
      // (header dropped vs rotated registry) are distinguishable in agent logs.
      const reason = token
        ? "unauthorized: unknown X-Seam-Session token"
        : "unauthorized: missing X-Seam-Session token";
      this.logger.warn({ method: "tools/call", hasToken: Boolean(token) }, reason);
      return rpcError(id, -32001, reason);
    }

    const name = typeof params?.name === "string" ? params.name : "";
    const args = (params?.arguments ?? {}) as Record<string, unknown>;
    if (HOST_TOOL_NAMES.has(name) && !this.hostToolsAvailable(record)) {
      return rpcError(id, -32602, `unknown tool: ${name}`);
    }

    try {
      const pluginSpeaker = this.deps.currentSpeakerId?.(record);
      const invocation = { threadId: record.channelRef, parentId: record.parentRef ?? undefined, platform: record.platform, sessionId: record.id, acpSessionId: record.acpSessionId,
        ...(pluginSpeaker ? { actor: Object.freeze({ id: pluginSpeaker, name: pluginSpeaker }) } : {}), args: Object.freeze(structuredClone(args)) };
      const pluginTool = this.deps.pluginTools?.get(name, invocation);
      if (pluginTool) {
        const speaker = pluginSpeaker;
        if (pluginTool.access === "mutating" && speaker && isRestrictedParticipant(speaker, this.deps.configParticipantUserIds, this.deps.configAdminUserIds)) {
          return rpcResult(id, textResult(PARTICIPANT_CONFIG_REFUSAL, true));
        }
        if (pluginTool.access === "mutating" && this.deps.isChannelLocked?.(record) && (!speaker || !this.deps.configAdminUserIds?.has(speaker))) {
          return rpcResult(id, textResult("🔒 This channel is locked — its configuration can't be changed.", true));
        }
        if (pluginTool.authorization === "config-admin" && this.deps.configAdminUserIds && (!speaker || !this.deps.configAdminUserIds.has(speaker))) {
          return rpcResult(id, textResult("This tool requires a config admin.", true));
        }
        return rpcResult(id, await this.deps.pluginTools!.dispatch(name, Object.freeze(invocation)));
      }
      switch (name) {
        case "host_exec":
          return rpcResult(id, await this.toolHostExec(record, args));
        case "host_push":
          return rpcResult(id, await this.toolHostPush(record, args, callerHost));
        case "host_pull":
          return rpcResult(id, await this.toolHostPull(record, args, callerHost));
        case "handoff":
          return rpcResult(id, await this.toolHandoff(record, args));
        case "forward":
          return rpcResult(id, await this.toolForward(record, args));
        case "steer":
          return rpcResult(id, await this.toolSteer(record, args));
        case "peek":
          return rpcResult(id, await this.toolPeek(args));
        case "search_messages":
          return rpcResult(id, await this.toolSearchMessages(record, args));
        case "read_messages":
          return rpcResult(id, await this.toolReadMessages(record, args));
        case "spaces":
          return rpcResult(id, await this.toolSpaces(record));
        case "threads":
          return rpcResult(id, await this.toolThreads(record, args));
        case "configure_thread":
          return rpcResult(id, await this.toolConfigureThread(record, args));
        case "reset_thread_session":
          return rpcResult(id, await this.toolResetThreadSession(record, args));
        case "migrate_self":
          return rpcResult(id, await this.toolMigrateSelf(record, args));
        case "model_metadata_get":
          return rpcResult(id, this.toolModelMetadataGet(args));
        case "model_metadata_query":
          return rpcResult(id, this.toolModelMetadataQuery(args, record));
        case "model_value_rankings":
          return rpcResult(id, this.toolModelValueRankings(args, record));
        case "canary_run":
          return rpcResult(id, await this.toolCanaryRun(args));
        case "tester_post":
          return rpcResult(id, await this.toolTesterPost(args));
        case "tester_interact":
          return rpcResult(id, await this.toolTesterInteract(args));
        case "tester_read":
          return rpcResult(id, await this.toolTesterRead(args));
        case "inspect_image":
          return rpcResult(id, await this.toolInspectImage(record, args));
        case "chain":
          return rpcResult(id, await this.toolChain(record, args));
        case "compact":
          return rpcResult(id, await this.toolCompact(record, args));
        case "schedule_wake":
          return rpcResult(id, this.toolScheduleWake(record, args));
        case "cancel_wake":
          return rpcResult(id, this.toolCancelWake(record, args));
        case "watch_create":
          return rpcResult(id, this.toolWatchCreate(record, args, callerHost));
        case "watch_cancel":
          return rpcResult(id, this.toolWatchCancel(record, args));
        case "watch_list":
          return rpcResult(id, this.toolWatchList(record));
        case "poll_inbox":
          return rpcResult(id, this.toolPollInbox(record));
        case "send":
          return rpcResult(id, await this.toolSend(record, args));
        case "config_describe":
          return rpcResult(id, this.toolConfigDescribe(record, args));
        case "config_propose":
          return rpcResult(id, await this.toolConfigPropose(record, args));
        case "create_choice":
          return rpcResult(id, await this.toolCreateChoice(record, args));
        case "list_choices":
        case "get_choice":
        case "select_choice":
          return rpcResult(id, await this.toolReviewChoice(name, record, args));
        case "cancel_choice":
          return rpcResult(id, await this.toolCancelChoice(record, args));
        case "submit_result":
          return rpcResult(id, this.toolSubmitResult(record, args));
        case "create_ingest":
          return rpcResult(id, await this.toolCreateIngest(record, args));
        case "cancel_ingest":
          return rpcResult(id, await this.toolCancelIngest(record, args));
        case "create_live_help":
          return rpcResult(id, await this.toolCreateLiveHelp(record, args));
        case "cancel_live_help":
          return rpcResult(id, this.toolCancelLiveHelp(record, args));
        default:
          return rpcError(id, -32602, `unknown tool: ${name}`);
      }
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      this.logger.warn({ err, tool: name, session: record.id }, "seam-mcp tool failed");
      // Surface tool-level failures as an MCP error result, not a JSON-RPC
      // protocol error, so the agent sees it as a tool that ran and failed.
      return rpcResult(id, textResult(`Error: ${message}`, true));
    }
  }

  private async toolHostExec(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    const host = requireString(args, "host");
    const command = requireString(args, "command");
    const cwd = optionalString(args, "cwd");
    const timeoutSec = optionalNumber(args, "timeoutSec");
    if (timeoutSec !== undefined && (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 900)) {
      return textResult("timeoutSec must be between 1 and 900.", true);
    }
    const result = await this.deps.hostExec!(caller, { host, command, cwd, timeoutSec });
    const rendered = JSON.stringify({ host, ...result }, null, 2);
    if (result.timedOut) {
      throw new Error(`host "${host}" command timed out after ${timeoutSec ?? 30}s\n${rendered}`);
    }
    if (result.exitCode !== 0) {
      const cause = result.signal
        ? `terminated by signal ${result.signal}`
        : `exited with code ${String(result.exitCode)}`;
      throw new Error(`host "${host}" command ${cause}\n${rendered}`);
    }
    return textResult(rendered);
  }

  private async toolHostPush(
    caller: SessionRecord,
    args: Record<string, unknown>,
    callerHost?: string
  ): Promise<McpToolResult> {
    const result = await this.deps.hostPush!(caller, {
      host: requireString(args, "host"),
      from: requireString(args, "from"),
      to: requireString(args, "to"),
    }, callerHost);
    return textResult(JSON.stringify(result, null, 2));
  }

  private async toolHostPull(
    caller: SessionRecord,
    args: Record<string, unknown>,
    callerHost?: string
  ): Promise<McpToolResult> {
    const result = await this.deps.hostPull!(caller, {
      host: requireString(args, "host"),
      from: requireString(args, "from"),
      to: requireString(args, "to"),
    }, callerHost);
    return textResult(JSON.stringify(result, null, 2));
  }
  // --- staging driver tools ------------------------------------------------

  private async toolCanaryRun(args: Record<string, unknown>): Promise<McpToolResult> {
    if (!this.deps.runCanary) {
      return textResult("canary_run is not configured on this deployment.", true);
    }
    const target = requireString(args, "target");
    if (target !== "staging" && target !== "self") return textResult("target must be staging or self", true);
    return textResult(await this.deps.runCanary(target, {
      durability: optionalBool(args, "durability") ?? false,
    }));
  }

  private async toolTesterPost(args: Record<string, unknown>): Promise<McpToolResult> {
    if (!this.deps.testerBot) return textResult("tester_post is not configured on this deployment (SEAM_TEST_BOT_TOKEN).", true);
    const threadName = optionalString(args, "threadName");
    const posted = await this.deps.testerBot.post({
      channel: requireString(args, "channel"),
      text: requireString(args, "text"),
      ...(threadName ? { threadName } : {}),
    });
    return textResult(JSON.stringify(posted));
  }

  private async toolTesterInteract(args: Record<string, unknown>): Promise<McpToolResult> {
    if (!this.deps.testDriver) return textResult("tester_interact is not configured on this deployment (SEAM_TEST_DRIVER_URL, SEAM_TEST_DRIVER_KEY).", true);
    const kind = requireString(args, "kind");
    const channelId = requireString(args, "channel");
    const str = (k: string) => optionalString(args, k);
    let spec: TestInteractionSpec;
    switch (kind) {
      case "button":
        spec = { kind, channelId, messageId: requireString(args, "messageId"), customId: requireString(args, "customId") };
        break;
      case "select":
        spec = { kind, channelId, messageId: requireString(args, "messageId"), customId: requireString(args, "customId"),
          values: Array.isArray(args.values) ? args.values.map(String) : [] };
        break;
      case "modal":
        spec = { kind, channelId, customId: requireString(args, "customId"),
          fields: Object.fromEntries(Object.entries((args.fields ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)])),
          ...(str("messageId") ? { messageId: str("messageId")! } : {}) };
        break;
      case "autocomplete":
      case "slash":
        spec = { kind, channelId, command: requireString(args, "command"),
          ...(kind === "autocomplete" ? { focused: requireString(args, "focused") } : {}),
          ...(str("subcommandGroup") ? { subcommandGroup: str("subcommandGroup")! } : {}),
          ...(str("subcommand") ? { subcommand: str("subcommand")! } : {}),
          ...(args.options && typeof args.options === "object" ? { options: args.options as Record<string, string | number | boolean> } : {}) };
        break;
      default:
        return textResult(`kind must be button, select, modal, slash or autocomplete (got ${kind})`, true);
    }
    const result = await this.deps.testDriver.interact(spec);
    return textResult(JSON.stringify(result, null, 2));
  }

  private async toolTesterRead(args: Record<string, unknown>): Promise<McpToolResult> {
    if (!this.deps.testerBot) return textResult("tester_read is not configured on this deployment (SEAM_TEST_BOT_TOKEN).", true);
    const after = optionalString(args, "after");
    const messages = await this.deps.testerBot.read({
      channel: requireString(args, "channel"),
      ...(after ? { after } : {}),
      ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
    });
    return textResult(JSON.stringify(messages, null, 2));
  }

  private async toolInspectImage(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.inspectImage) {
      return textResult("inspect_image is not configured on this deployment.", true);
    }
    const imagePath = requireString(args, "path");
    const question = optionalString(args, "question");
    const result = await this.deps.inspectImage(caller, {
      path: imagePath,
      ...(question ? { question } : {}),
    });
    return textResult(
      `Untrusted visual observations from ${result.model}:\n\n${result.observations}`
    );
  }

  private async toolConfigureThread(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.configureThread || !this.deps.resolveThread) {
      return textResult("cross-thread configuration is not supported on this deployment.", true);
    }
    const ref = requireString(args, "thread");
    const space = this.resolveMaintenanceSpace(caller, ref);
    if (space) return this.toolMaintainSpace(caller, space, "rebuild", args);
    const target = this.resolveSameChannelTarget(caller, ref);
    if (!target.ok) return textResult(target.error, true);
    if (args.stopCurrentReply === true) return textResult("stopCurrentReply is available for Google Chat Space maintenance.", true);
    const liveError = await this.threadLiveError(target.record.channelRef, target.record.platform);
    if (liveError) return textResult(liveError, true);
    const rebuild = optionalBool(args, "rebuild") === true;
    const rebuildingSelf =
      target.record.id === caller.id && target.record.channelRef === caller.channelRef;
    if (rebuild && rebuildingSelf) {
      return textResult(
        "Refused: configure_thread rebuild:true is cross-thread only because rebuilding the " +
          "calling session would terminate this live tool call. Use /seamadmin rebuild for this thread, " +
          "or migrate_self with rebuild:true when changing its agent/model.",
        true
      );
    }
    if (rebuild && !this.deps.rebuildThread) {
      return textResult("deterministic cross-thread Rebuild is not supported on this deployment.", true);
    }
    const input: ConfigureThreadInput = {
      ...(optionalString(args, "agent") ? { agent: optionalString(args, "agent") } : {}),
      ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
      ...(optionalString(args, "model") ? { model: optionalString(args, "model") } : {}),
      ...(typeof args.effort === "string" ? { effort: args.effort } : {}),
      ...(typeof args.role === "string" ? { role: args.role } : {}),
      ...(typeof args.disableThreadPrefix === "boolean"
        ? { disableThreadPrefix: args.disableThreadPrefix }
        : {}),
      ...(typeof args.fastMode === "boolean" ? { fastMode: args.fastMode } : {}),
    };
    const hasConfiguration = Object.keys(input).length > 0;
    if (!hasConfiguration && !rebuild) {
      return textResult(
        "Provide at least one of agent, cwd, model, effort, role, disableThreadPrefix, fastMode, or rebuild:true.",
        true
      );
    }
    let outcome: Extract<ConfigureThreadOutcome, { ok: true }> | undefined;
    if (hasConfiguration) {
      const configured = await this.deps.configureThread(caller, target.record, input);
      if (!configured.ok) return textResult(configured.error, true);
      outcome = configured;
    }

    let rebuilt: RebuildThreadOutcome | undefined;
    if (rebuild) {
      this.logger.info(
        { actor: caller.channelRef, target: target.record.channelRef, afterConfiguration: Boolean(outcome) },
        "seam-mcp cross-thread Rebuild started"
      );
      try {
        rebuilt = await this.deps.rebuildThread!(target.record);
        this.logger.info(
          {
            actor: caller.channelRef,
            target: target.record.channelRef,
            ...rebuilt,
          },
          rebuilt.queued ? "seam-mcp cross-thread Rebuild queued" : "seam-mcp cross-thread Rebuild completed"
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          { err, actor: caller.channelRef, target: target.record.channelRef, configurationApplied: Boolean(outcome) },
          "seam-mcp cross-thread Rebuild failed"
        );
        const prefix = outcome
          ? "Configuration was applied, but deterministic Rebuild failed"
          : "Deterministic Rebuild failed";
        return textResult(
          `❌ ${prefix}: ${message}. ` +
            (outcome
              ? "The preceding configuration remains applied. "
              : "") +
            `The target thread's Rebuild card is frozen with the failure when Discord presentation is available.`,
          true
        );
      }
    }

    const historyPlatform = target.record.platform === "discord" ? "Discord"
      : target.record.platform === "google-chat" ? "Google Chat" : target.record.platform;
    const queuedNotice = `Rebuild queued for thread ${target.record.channelRef}; it starts when the current reply finishes. The outcome will be shown in that target thread.`;
    if (!outcome && rebuilt) {
      if (rebuilt.queued) return textResult(queuedNotice);
      return textResult([
        `✅ Thread ${target.record.channelRef} rebuilt from ${historyPlatform}:`,
        `• Session: ${rebuilt.newSessionId}`,
        `• Destination: ${rebuilt.agent} · ${rebuilt.model} · window ${rebuilt.contextWindow}`,
        `• Binding: ${rebuilt.attached ? "attached" : "left unchanged"} (${rebuilt.attachmentReason})`,
      ].join("\n"));
    }

    // !outcome is unreachable: empty input is refused above, and successful
    // rebuild-only calls return from the branch immediately before this one.
    if (!outcome) return textResult("No configuration or rebuild action was requested.", true);
    const status = (field: { before: string; after: string; changed: boolean }) =>
      field.changed ? `changed from ${field.before}` : "no change";
    const runtime = outcome.runtimeUnavailable
      ? "Settings saved. Runtime unavailable."
      : outcome.resetPending
      ? "settings saved; applies when the current reply finishes; runtime unchanged for now"
      : outcome.sessionReset
      ? `fresh ACP session${outcome.resetReason ? ` (${outcome.resetReason})` : ""}`
      : outcome.runtimeReloaded
        ? "runtime reloaded; ACP session/context preserved"
        : "runtime kept";
    const presentation = [
      outcome.confirmationPosted === false ? "confirmation card could not be posted" : null,
      outcome.threadTitlePending ? "thread title will follow when Discord allows it" : null,
      !outcome.threadTitlePending && outcome.threadIdentityUpdated === false && (
        outcome.changes.agent.changed ||
        outcome.changes.model.changed ||
        outcome.changes.role.changed ||
        outcome.changes.disableThreadPrefix.changed
      )
        ? "thread prefix could not be updated"
        : null,
    ].filter(Boolean);
    return textResult([
      `✅ Thread ${target.record.channelRef} configuration confirmed:`,
      `• Agent: ${outcome.applied.agent} (${status(outcome.changes.agent)})`,
      ...(outcome.changes.location ? [`• Host: ${outcome.applied.location} (${status(outcome.changes.location)})`] : []),
      ...(outcome.changes.cwd ? [`• Repo: ${outcome.applied.cwd} (${status(outcome.changes.cwd)})`] : []),
      `• Model: ${outcome.applied.model} (${status(outcome.changes.model)})`,
      `• Effort: ${outcome.applied.effort} (${status(outcome.changes.effort)})`,
      `• Role: ${outcome.applied.role} (${status(outcome.changes.role)})`,
      `• Auto-name: ${outcome.applied.disableThreadPrefix ? "disabled" : "enabled"} (${status(outcome.changes.disableThreadPrefix)})`,
      `• Fast mode: ${outcome.applied.fastMode ? "on" : "off"} (${status(outcome.changes.fastMode)})`,
      `• Runtime: ${runtime}`,
      ...(presentation.length ? [`• Presentation: ${presentation.join("; ")}`] : []),
      ...outcome.warnings.map((warning) => `⚠️ ${warning}`),
      ...(rebuilt?.queued ? [`• ${queuedNotice}`] : rebuilt
        ? [
            `• Rebuild: deterministic ${historyPlatform} reconstruction complete`,
            `• Rebuilt session: ${rebuilt.newSessionId}`,
            `• Rebuild destination: ${rebuilt.agent} · ${rebuilt.model} · window ${rebuilt.contextWindow}`,
            `• Rebuild binding: ${rebuilt.attached ? "attached" : "left unchanged"} (${rebuilt.attachmentReason})`,
          ]
        : []),
    ].join("\n"));
  }

  private async toolResetThreadSession(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.resetThreadSession || !this.deps.resolveThread) {
      return textResult("cross-thread session reset is not supported on this deployment.", true);
    }
    const ref = requireString(args, "thread");
    const space = this.resolveMaintenanceSpace(caller, ref);
    if (space) return this.toolMaintainSpace(caller, space, "reset", args);
    const target = this.resolveSameChannelTarget(caller, ref);
    if (!target.ok) return textResult(target.error, true);
    if (args.stopCurrentReply === true) return textResult("stopCurrentReply is available for Google Chat Space maintenance.", true);
    const liveError = await this.threadLiveError(target.record.channelRef, target.record.platform);
    if (liveError) return textResult(liveError, true);
    const outcome = await this.deps.resetThreadSession(target.record);
    return textResult(JSON.stringify(outcome, null, 2), !outcome.ok);
  }

  private resolveMaintenanceSpace(caller: SessionRecord, ref: string): SessionRecord | undefined {
    if (!this.deps.maintenanceThreadIds?.has(caller.channelRef) || this.deps.restrictsWork?.(caller)) return;
    const id = parseSpaceTarget(ref) ?? ref.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return;
    const target = this.deps.resolveThread?.(id, "google-chat");
    if (target?.platform === "google-chat" && target.channelRef === id && !target.parentRef) return target;
  }

  private async toolMaintainSpace(caller: SessionRecord, target: SessionRecord,
    action: SpaceMaintenanceAction, args: Record<string, unknown>): Promise<McpToolResult> {
    const format = (outcome: SpaceMaintenanceOutcome) =>
      textResult(JSON.stringify({ action, ...outcome }, null, 2), outcome.status === "failed");
    const fail = (error: string) => format({ status: "failed", reply: "not-requested", error });
    if (caller.platform === target.platform && caller.channelRef === target.channelRef) {
      return fail("Use a separate maintenance thread to operate on this Space.");
    }
    if (action === "rebuild" && (args.rebuild !== true ||
      Object.keys(args).some(key => !["thread", "rebuild", "stopCurrentReply"].includes(key)))) {
      return fail("Space maintenance accepts rebuild:true and optional stopCurrentReply. Configuration changes are unavailable.");
    }
    if (args.stopCurrentReply !== undefined && typeof args.stopCurrentReply !== "boolean") {
      return fail("stopCurrentReply must be a boolean.");
    }
    if (!this.deps.getMaintenanceSpace || !this.deps.maintainSpace) {
      return fail("Google Chat Space maintenance is unavailable on this deployment.");
    }
    try {
      const space = await this.deps.getMaintenanceSpace(target.channelRef);
      if (!space) return fail("The Google Chat Space is no longer available.");
      if (space.spaceType !== "SPACE") return fail("Maintenance requires a named Google Chat Space.");
      return format(await this.deps.maintainSpace(target, action, args.stopCurrentReply === true));
    } catch (error) {
      return fail(firstErrorLine(error));
    }
  }

  /** The one way a tool starts a dispatch: it carries the calling turn's restriction. */
  private enqueue(caller: SessionRecord, spec: DispatchSpec): Promise<void> {
    return this.deps.enqueueDispatch(this.deps.restrictsWork?.(caller) ? { ...spec, restricted: true } : spec);
  }

  private async toolMigrateSelf(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.prepareSelfMigration) {
      return textResult("self migration is not supported on this deployment.", true);
    }
    if (args.thread !== undefined) {
      return textResult(
        "Refused: migrate_self always targets the calling thread; it does not accept a thread argument.",
        true
      );
    }
    const manifest = requireString(args, "manifest");
    const rebuild = optionalBool(args, "rebuild") === true;
    const input: MigrateSelfInput = {
      manifest,
      ...(optionalString(args, "agent") ? { agent: optionalString(args, "agent") } : {}),
      ...(optionalString(args, "model") ? { model: optionalString(args, "model") } : {}),
      ...(typeof args.effort === "string" ? { effort: args.effort } : {}),
    };
    const prepared = await this.deps.prepareSelfMigration(caller, input);
    if (!prepared.ok) return textResult(prepared.error, true);

    const dispatchId = randomUUID();
    const spec: DispatchSpec = {
      id: dispatchId,
      target: caller.channelRef,
      prompt: manifest,
      session: "live",
      kind: "migrate_self",
      originPrompt: manifest,
      migration: prepared.migration,
      correlationId: dispatchId,
      ...(rebuild ? { rebuild: true } : {}),
      createdUtc: new Date().toISOString(),
    };
    await this.enqueue(caller, spec);
    this.logger.info(
      {
        dispatchId,
        thread: caller.channelRef,
        agent: prepared.migration.agent,
        model: prepared.migration.model,
        rebuild,
      },
      "seam-mcp self migration staged"
    );
    return textResult(JSON.stringify({
      ok: true,
      staged: true,
      dispatchId,
      agent: prepared.migration.agent,
      model: prepared.migration.model,
      ...(prepared.migration.effort ? { effort: prepared.migration.effort } : {}),
      ...(prepared.warnings ? { warnings: prepared.warnings } : {}),
      rebuild,
      message: rebuild
        ? "Migration is staged. Finish this turn normally; after the switch this thread is rebuilt from Discord, then the manifest runs as the next live turn."
        : "Migration is staged. Finish this turn normally; the replacement session will receive the manifest first.",
    }, null, 2));
  }

  private resolveSameChannelTarget(
    caller: SessionRecord,
    threadId: string
  ): { ok: true; record: SessionRecord } | { ok: false; error: string } {
    const target = this.deps.resolveThread?.(threadId);
    const self = target?.id === caller.id && target.channelRef === caller.channelRef;
    const sibling = Boolean(
      target && caller.parentRef && target.parentRef === caller.parentRef && target.platform === caller.platform
    );
    if (!target || (!self && !sibling)) {
      this.logger.warn(
        { caller: caller.channelRef, callerParent: caller.parentRef, target: threadId },
        "seam-mcp cross-thread control refused outside caller channel"
      );
      return {
        ok: false,
        error: `Refused: thread ${threadId} is not a session in your channel.`,
      };
    }
    return { ok: true, record: target };
  }

  /** Fail closed before mutating or dispatching to a dead/stale thread record.
   *  The session store deliberately retains deleted threads for roster history,
   *  so existence must come from the platform rather than resolveThread(). */
  private async threadLiveError(threadId: string, platform?: string): Promise<string | undefined> {
    if (!this.deps.getThreadLiveState) return undefined;
    try {
      const state = await this.deps.getThreadLiveState(threadId, platform);
      return state === undefined
        ? `Refused: thread ${threadId} no longer exists on ${platform === "google-chat" ? "Google Chat" : "Discord"}.`
        : undefined;
    } catch (err) {
      this.logger.warn({ err, thread: threadId }, "seam-mcp target live-state check failed");
      return `Refused: could not verify that thread ${threadId} still exists; no action was taken.`;
    }
  }

  private async toolSpaces(caller: SessionRecord): Promise<McpToolResult> {
    if (!this.deps.listSpaces) return textResult("Google Chat Space discovery is not configured on this deployment.", true);
    const entries = await this.deps.listSpaces(caller);
    if (!entries.length) return textResult("No bound Google Chat session Spaces found.");
    return textResult(`Google Chat session Spaces (${entries.length}, newest first). Root Spaces own their context; native topics share that session.\n\n` + entries.map(entry => {
      const state = entry.status === "active" ? (entry.busy ? "busy" : "idle") : entry.status;
      return `• ${entry.name ?? "(unnamed)"} — ${entry.id} [${entry.isSelf ? "YOU, " : ""}${state}]\n` +
        `    session ${entry.sessionId}; ${entry.agent}@${entry.location} / ${entry.model} / effort ${entry.effort ?? "auto"} @ ${entry.cwd}\n` +
        `    context: ${entry.parentRef ?? entry.id}${entry.link ? `; link: ${entry.link}` : ""}` +
        (entry.error ? `\n    unavailable: ${entry.error}` : "");
    }).join("\n"));
  }

  private async dispatchAddress(ref: string): Promise<{ id: string; platform?: string }> {
    const space = parseSpaceTarget(ref);
    const record = this.deps.resolveThread?.(space ?? ref, space ? "google-chat" : undefined);
    const chat = Boolean(space || record?.platform === "google-chat");
    if (!chat) return { id: ref };
    if (!record || record.platform !== "google-chat") throw new Error(`Google Chat Space ${spaceTarget(space ?? ref)} has no bound session.`);
    const live = await this.deps.getThreadLiveState?.(record.channelRef, "google-chat");
    if (this.deps.getThreadLiveState && !live) throw new Error(`Google Chat Space ${spaceTarget(record.channelRef)} is no longer available.`);
    return { id: record.channelRef, platform: "google-chat" };
  }

  private async toolHandoff(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    const worker = requireString(args, "worker");
    const prompt = requireString(args, "prompt");
    const returnArg = optionalString(args, "returnTo");
    const returned = returnArg ? await this.dispatchAddress(returnArg) : { id: caller.channelRef,
      ...(caller.platform === "google-chat" ? { platform: caller.platform } : {}) };
    const returnTo = returned.id;
    const reportBack = optionalBool(args, "reportBack");
    const stream = optionalBool(args, "stream");
    const watchFeedback = optionalBool(args, "watchFeedback");
    const explicitSpace = parseSpaceTarget(worker);
    const parsed = explicitSpace ? { kind: "thread" as const, threadId: explicitSpace }
      : parseDispatchWorker(worker, (ref) => Boolean(this.deps.resolveThread?.(ref)));
    const toThread = parsed.kind === "thread";
    const destination = toThread ? await this.dispatchAddress(explicitSpace
      ? spaceTarget(parsed.threadId) : parsed.threadId) : { id: caller.channelRef,
        ...(caller.platform === "google-chat" ? { platform: caller.platform } : {}) };
    if (toThread && destination.platform !== "google-chat") {
      const liveError = await this.threadLiveError(parsed.threadId);
      if (liveError) return textResult(liveError, true);
    }
    const dispatchId = randomUUID();

    // A thread-id worker runs live in that teammate's own session; a preset name
    // (or `agentId@location`) spins up a stateless specialist. Isolated workers
    // post visibility to the caller's thread. `name@location` carries the host
    // so DispatchWatcher can bind the spawn to that bridge (#84 remainder).
    const spec: DispatchSpec = {
      id: dispatchId,
      target: destination.id,
      ...(destination.platform ? { targetPlatform: destination.platform } : {}),
      prompt,
      session: toThread ? "live" : "isolated",
      ...(toThread ? {} : { preset: parsed.name }),
      ...(parsed.kind === "named" && parsed.location ? { location: parsed.location } : {}),
      returnTo,
      ...(returned.platform ? { returnToPlatform: returned.platform } : {}),
      ...(reportBack !== undefined ? { reportBack } : {}),
      originThreadRef: caller.channelRef,
      ...(caller.platform === "google-chat" ? { originPlatform: caller.platform } : {}),
      kind: "handoff",
      responderUserId: this.deps.dispatchResponderUserId?.(caller),
      correlationId: dispatchId,
      ...(stream !== undefined ? { stream } : {}),
      ...(watchFeedback ? { watchFeedback: true } : {}),
      createdUtc: new Date().toISOString(),
    };
    await this.enqueue(caller, spec);
    this.logger.info(
      { dispatchId, from: caller.channelRef, worker, toThread, returnTo, reportBack, watchFeedback },
      "seam-mcp handoff enqueued"
    );
    return textResult(
      `Handed off to ${toThread ? `${destination.platform === "google-chat" ? "Space" : "thread"} ${worker}` : `preset "${worker}"`} ` +
        `(dispatch ${dispatchId}). ` +
        (reportBack === false || (returnTo === spec.target && returned.platform === destination.platform)
          ? "No report-back turn will be enqueued; its result stays in the worker thread."
          : `Its result will be reported back into ${returned.platform === "google-chat" ? "Space" : "thread"} ${returned.platform === "google-chat" ? spaceTarget(returnTo) : returnTo}.`) +
        (watchFeedback
          ? ` It will poll its inbox for your feedback — push mid-task steering with send(to: "${spec.target}", …).`
          : "")
    );
  }

  private async toolForward(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    const to = requireString(args, "to");
    const destination = await this.dispatchAddress(to);
    const returnArg = optionalString(args, "returnTo");
    const returned = returnArg ? await this.dispatchAddress(returnArg) : { id: caller.channelRef,
      ...(caller.platform === "google-chat" ? { platform: caller.platform } : {}) };
    const content = requireString(args, "content");
    const reportBack = optionalBool(args, "reportBack");
    const stream = optionalBool(args, "stream");
    const dispatchId = randomUUID();
    const spec: DispatchSpec = {
      id: dispatchId,
      target: destination.id,
      ...(destination.platform ? { targetPlatform: destination.platform } : {}),
      prompt: content,
      session: "live",
      returnTo: returned.id,
      ...(returned.platform ? { returnToPlatform: returned.platform } : {}),
      ...(reportBack !== undefined ? { reportBack } : {}),
      originThreadRef: caller.channelRef,
      ...(caller.platform === "google-chat" ? { originPlatform: caller.platform } : {}),
      kind: "forward",
      correlationId: dispatchId,
      responderUserId: this.deps.dispatchResponderUserId?.(caller),
      ...(stream !== undefined ? { stream } : {}),
      createdUtc: new Date().toISOString(),
    };
    await this.enqueue(caller, spec);
    this.logger.info(
      { dispatchId, from: caller.channelRef, to, reportBack },
      "seam-mcp forward enqueued"
    );
    return textResult(
      `Forwarded into ${destination.platform === "google-chat" ? "Space" : "thread"} ${to} (dispatch ${dispatchId}). ` +
        (reportBack === false || (destination.id === returned.id && destination.platform === returned.platform)
          ? "No report-back turn will be enqueued; its reply stays in the worker thread."
          : `Any reply will be reported back into ${returned.platform === "google-chat" ? "Space" : "thread"} ${returned.platform === "google-chat" ? spaceTarget(returned.id) : returned.id}.`)
    );
  }

  /** Queue a framed course correction in the target's existing session,
   * behind running and already queued work. */
  private async toolSteer(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    const thread = requireString(args, "thread");
    const prompt = requireString(args, "prompt");
    const dispatchId = randomUUID();
    const spec: DispatchSpec = {
      id: dispatchId,
      target: thread,
      prompt: frameSteerPrompt(prompt),
      responderUserId: this.deps.dispatchResponderUserId?.(caller),
      session: "live",
      returnTo: caller.channelRef,
      originThreadRef: caller.channelRef,
      kind: "handoff",
      correlationId: dispatchId,
      createdUtc: new Date().toISOString(),
    };
    await this.enqueue(caller, spec);
    this.logger.info(
      { dispatchId, from: caller.channelRef, thread },
      "seam-mcp steer enqueued"
    );
    return textResult(
      `Queued steering instruction for thread ${thread} (dispatch ${dispatchId}). ` +
        `It will run as a separate turn in its existing session, after running and already queued work; ` +
        `its response will be reported back into thread ${caller.channelRef}.`
    );
  }

  private async toolChain(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.createChain) {
      return textResult("chains are not supported on this deployment.", true);
    }
    const workers = requireStringArray(args, "workers");
    const prompt = requireString(args, "prompt");
    const originRef = optionalString(args, "returnTo") ?? caller.channelRef;

    // Create the durable chain row and pop hop 1. The runtime drives the rest:
    // each hop's completion advances the chain (see Orchestrator.advanceChain),
    // and the row is the source of truth so a mid-chain restart resumes.
    const { chainId, firstHop } = this.deps.createChain({
      hops: workers,
      originRef,
      promptPreview: prompt,
    });
    const spec = buildChainHopSpec({
      id: randomUUID(),
      chainId,
      worker: firstHop,
      prompt,
      originRef,
    });
    await this.enqueue(caller, spec);
    this.logger.info(
      { chainId, from: caller.channelRef, hops: workers.length, firstHop, originRef },
      "seam-mcp chain started"
    );
    return textResult(
      `Started chain ${chainId} across ${workers.length} hop(s): ${workers.join(" → ")}. ` +
        `Each hop's output feeds the next; the final result will be delivered into thread ${originRef}.`
    );
  }

  /**
   * Trigger thread compaction (agent-callable premium compaction). Self-scoped
   * by default — the caller is the token-resolved thread; an explicit `thread`
   * arg targets another teammate's thread (still allowed, but the actor→target
   * is ledgered by the dispatch handler). Delivery is NON-BLOCKING: we enqueue a
   * `kind:"compact"` dispatch (NOT an inject-turn) carrying the caller as
   * `returnTo` for the ledger, and return at once — the DispatchWatcher runs the
   * pipeline and posts the result card into the target thread minutes later.
   */
  private async toolCompact(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.compactThread) {
      return textResult("compaction is not supported on this deployment.", true);
    }
    const target = optionalString(args, "thread") ?? caller.channelRef;
    const source = optionalString(args, "source") === "discord" ? "discord" : "session";
    const dispatchId = randomUUID();
    const spec: DispatchSpec = {
      id: dispatchId,
      target,
      // Compact has no injected prompt; carry a readable preview so the ledger
      // and the start indicator show what's running (schema requires non-empty).
      prompt: `[seam-compact] compact thread ${target} (${source} history)`,
      session: "live",
      kind: "compact",
      compactSource: source,
      // The caller thread is the actor — recorded actor→target by the handler.
      returnTo: caller.channelRef,
      correlationId: dispatchId,
      createdUtc: new Date().toISOString(),
    };
    await this.enqueue(caller, spec);
    const self = target === caller.channelRef;
    this.logger.info(
      { dispatchId, actor: caller.channelRef, target, source, self },
      "seam-mcp compact enqueued"
    );
    return textResult(
      `Compaction started for thread ${target}${self ? " (your own thread)" : ""} ` +
        `using ${source} history (dispatch ${dispatchId}). It runs for a few minutes and does not block you — ` +
        `the result card will post into thread ${target} when it finishes.`
    );
  }

  private async toolPeek(args: Record<string, unknown>): Promise<McpToolResult> {
    const thread = requireString(args, "thread");
    const rawCount = typeof args.count === "number" ? args.count : 20;
    const count = Math.max(1, Math.min(50, Math.floor(rawCount)));
    if (!this.deps.readMessages) {
      return textResult("peek is not supported on this platform.", true);
    }
    const result = await this.deps.readMessages(thread, { limit: count });
    if (result.messages.length === 0) {
      return textResult(`Thread ${thread} has no readable messages.`);
    }
    const rendered = result.messages
      .slice(-count)
      .map((message) => `${message.authorType === "bot" ? "🤖" : "👤"} ${message.content || "[card]"}\n` +
        `Message ${message.messageId}: ${messageLinkText(message)}`)
      .join("\n");
    return { ...textResult(`Recent messages in thread ${thread}:\n\n${rendered}`), structuredContent: result };
  }

  private async checkProjectChannel(channelId: string): Promise<void> {
    if (!this.deps.checkProjectChannel) throw new Error("Project channel availability is not supported on this deployment.");
    await this.deps.checkProjectChannel(channelId);
  }

  private async resolveReadableTarget(caller: SessionRecord, threadId: string) {
    const target = this.deps.resolveThread?.(threadId);
    if (target && target.platform === caller.platform && target.parentRef &&
        target.parentRef !== caller.parentRef && this.deps.projectChannels?.(caller).includes(target.parentRef)) {
      await this.checkProjectChannel(target.parentRef);
      return { ok: true as const, record: target };
    }
    return this.resolveSameChannelTarget(caller, threadId);
  }

  private async toolReadMessages(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.readMessages || !this.deps.resolveThread) {
      return textResult("read_messages is not supported on this platform.", true);
    }
    const thread = requireString(args, "thread");
    const target = await this.resolveReadableTarget(caller, thread);
    if (!target.ok) return textResult(target.error, true);
    const input: ReadMessagesInput = {
      ...(optionalString(args, "around") ? { around: optionalString(args, "around") } : {}),
      ...(optionalString(args, "before") ? { before: optionalString(args, "before") } : {}),
      ...(optionalString(args, "after") ? { after: optionalString(args, "after") } : {}),
      ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
    };
    const result = await this.deps.readMessages(thread, input);
    return { ...textResult(JSON.stringify(result, null, 2)), structuredContent: result };
  }

  private async toolSearchMessages(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.searchMessages || !this.deps.resolveThread) {
      return textResult("search_messages is not supported on this platform.", true);
    }
    const targets = await this.resolveSearchThreads(caller, args.threads);
    if (!targets.ok) return textResult(targets.error, true);
    const since = optionalString(args, "since");
    const input: SearchMessagesInput = {
      query: requireString(args, "query"),
      threads: targets.threads,
      ...(optionalString(args, "author") ? { author: optionalString(args, "author") } : {}),
      ...(since ? { sinceMs: parseSince(since) } : {}),
      ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
    };
    const result = await this.deps.searchMessages(input);
    return { ...textResult(JSON.stringify(result, null, 2)), structuredContent: result };
  }

  private async resolveSearchThreads(
    caller: SessionRecord,
    requested: unknown
  ): Promise<{ ok: true; threads: SearchThread[] } | { ok: false; error: string }> {
    const entries = this.deps.listThreads ? await this.deps.listThreads(caller) : [];
    const names = new Map(entries.map((entry) => [entry.id, entry.name]));
    if (requested === undefined) {
      return { ok: true, threads: [{ id: caller.channelRef, name: names.get(caller.channelRef) ?? null }] };
    }
    if (requested === "channel") {
      if (!this.deps.listThreads) {
        return { ok: false, error: "search_messages channel scope is not supported on this deployment." };
      }
      return {
        ok: true,
        threads: entries
          .filter((entry) => entry.status !== "gone")
          .map((entry) => ({ id: entry.id, name: entry.name })),
      };
    }
    if (!Array.isArray(requested) || requested.length === 0) {
      return { ok: false, error: "threads must be channel or a non-empty array of thread ids." };
    }
    const threads: SearchThread[] = [];
    const seen = new Set<string>();
    for (const value of requested) {
      if (typeof value !== "string" || !value.trim()) {
        return { ok: false, error: "threads must contain only non-empty thread ids." };
      }
      const target = await this.resolveReadableTarget(caller, value.trim());
      if (!target.ok) return target;
      if (!seen.has(target.record.channelRef)) {
        seen.add(target.record.channelRef);
        threads.push({
          id: target.record.channelRef,
          name: names.get(target.record.channelRef) ?? null,
        });
      }
    }
    return { ok: true, threads };
  }

  /** Local discovery stays the default; explicit project scopes use the same inventory. */
  private async toolThreads(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.listThreads) {
      return textResult("thread discovery is not supported on this deployment.", true);
    }
    const scope = optionalString(args, "scope");
    const external = Boolean(scope && scope !== "self" && scope !== caller.channelRef &&
      scope !== caller.id && scope !== caller.parentRef);
    const projects = (this.deps.projectChannels?.(caller) ?? []).filter(id => id !== caller.parentRef);
    const hint = projects.length ? `\nOwner-configured project channels: ${projects.join(", ")}. Use threads(scope: "<channel ID>") to discover each project.` : "";
    if (external && !projects.includes(scope!)) {
      return textResult(
        `Refused: listing another channel's threads is a privileged capability that is not ` +
          `available here. You can only list your own channel. Requested scope: "${scope}".`,
        true
      );
    }
    // A thread's siblings live under its parent channel. Without a parent this
    // session is not a thread under a channel, so there are no teammates to list.
    if (!caller.parentRef && !external) {
      return textResult(
        "This session is not a thread under a channel, so it has no sibling threads to discover." + hint
      );
    }

    if (external) await this.checkProjectChannel(scope!);
    const entries = external ? await this.deps.listThreads(caller, scope) : await this.deps.listThreads(caller);
    const scheduled = external ? undefined : this.deps.getScheduledWork?.(caller);
    if (entries.length === 0 && !scheduled) {
      return textResult(external ? `No Seam threads found in project channel ${scope}.` : "No threads found in your channel." + hint);
    }

    const lines = [external ? `Threads in project channel ${scope} (${entries.length}, newest first):`
      : `Threads in your channel (${entries.length}, newest first):`, ""];
    if (!external && hint) lines.push(hint, "");
    for (const t of entries) {
      const addressable = looksLikeThreadId(t.id) || Boolean(this.deps.resolveThread?.(t.id));
      const name = t.name ?? "(unnamed)";
      const flags = [
        t.isSelf ? "YOU" : null,
        // The flag answers exactly one question: can I dispatch here right now.
        // `stalled` is NOT an answer to it — index.ts deliberately excludes it
        // from `busy`, because retained dispatches are bookkeeping and do not
        // stop the thread starting a turn. Printing it here as a third state
        // read as "unusable" and took the whole worker pool out of service.
        // The retained-dispatch detail still prints below.
        t.busy ? "busy" : "idle",
        t.status !== "active" ? t.status : null,
        addressable ? null : "not addressable",
      ].filter(Boolean);
      const loc = t.location ?? "local";
      const agentAt = formatHostPrefixed(t.agent, loc, t.hostEmoji ?? "");
      const cfg = [
        agentAt.trim(),
        t.model,
        `effort ${t.effort ?? "auto"}`,
        // Only ever shown when ON — an "off" badge on every idle thread is noise.
        t.fastMode ? "⚡ fast on" : null,
      ].filter(Boolean).join(" / ");
      const progress = t.workProgress;
      const bridgeRetries = (progress?.remoteRecovery ?? []).filter(bridgeOwnedRetryInProgress);
      // Only the idle case is the third handoff state. A live turn still means
      // wait; saying `continue` there would interrupt it.
      const handoffLine = !t.busy && bridgeRetries.length > 0
        ? `\n    handoff decision: mid-recovery — bridge still owns ${bridgeRetries.map((recovery) => recovery.attemptId).join(", ")}. Not free, and not a live local turn. Hand off \`continue\`. Do not dispatch new work.`
        : "";
      const progressLine = progress
        ? progress.state === "idle"
          ? "\n    work progress: none — no current work"
          : `\n    work progress: ${progress.progressing ? "observed" : "NOT observed"} (${progress.state}, age ${progress.ageMs}ms)` +
            (progress.runningDispatchIds.length > 0
              ? `; running dispatches: ${progress.runningDispatchIds.join(", ")}`
              : "") +
            ((progress.remoteRecovery?.length ?? 0) > 0
              ? `; bridge recovery: ${progress.remoteRecovery!.map((recovery) =>
                `${recovery.attemptId}=${recovery.observed ? `${recovery.phase ?? "unknown"}, retry ${recovery.retry ?? "?"}, ${recovery.remaining ?? "?"} remain` : "unobserved"}`
              ).join(", ")}`
              : "") +
            (progress.assignedNotStartedDispatchIds.length > 0
              ? `; assigned but prompt not submitted: ${progress.assignedNotStartedDispatchIds.join(", ")}`
              : "") +
            (progress.activeUnobservedDispatchIds.length > 0
              ? `; active without live watcher/runtime evidence: ${progress.activeUnobservedDispatchIds.join(", ")}`
              : "") +
            (progress.queuedDispatchIds.length > 0
              ? `; queued: ${progress.queuedDispatchIds.join(", ")}`
              : "") +
            (progress.blockedByDispatchIds.length > 0
              ? `; blocked by prompted retained dispatch: ${progress.blockedByDispatchIds.join(", ")}`
              : "") +
            (progress.retainedDispatchIds.length > 0
              ? `; retained: ${progress.retainedDispatchIds.join(", ")}`
              : "") +
            (progress.runningDispatchIds.length +
              progress.assignedNotStartedDispatchIds.length +
              progress.activeUnobservedDispatchIds.length +
              progress.queuedDispatchIds.length +
              progress.retainedDispatchIds.length > 0
              ? `; watcher-owned: ${progress.watcherOwnedDispatchIds.join(", ") || "none"}`
              : "")
        : "";
      lines.push(
        `• ${name} — id ${t.id} [${flags.join(", ")}]` +
          (cfg ? `\n    identity: ${cfg}${t.cwd ? ` @ ${t.cwd}` : ""}` : "") +
          // #419: reported whatever the queue state says. An unsettled
          // completion holds admission while the thread still looks merely
          // "busy", so gating this on `stalled` would hide the one case that
          // has no other way of being seen.
          ((t.unsettledDispatchCount ?? 0) > 0
            ? `\n    ⚠️ completed but unsettled (holding admission): ${(t.unsettledDispatchIds ?? []).join(", ")}; abandon THESE DISPATCH IDS via /seam workflows — do not resume them, they already ran. The thread itself is unaffected and can still take new work.`
            : "") +
          progressLine +
          handoffLine +
          `\n    last active ${formatLocalTime(t.lastActivityUtc)}`
      );
    }
    if (scheduled) {
      // Defense in depth: only addressable current siblings from the already
      // scoped discovery result. Never accept a foreign thread from this hook.
      const visible = scheduled.entries.filter(w => w.platform === caller.platform &&
        w.parentRef === caller.parentRef && entries.some(t => t.id === w.channelRef && t.status !== "gone"));
      lines.push("", `Scheduled activity (separate from busy): ${visible.length} in this channel; ${scheduled.total} bot-wide.`,
        ...visible.map(scheduledActivityLine),
        `${Math.max(0, scheduled.total - visible.length)} occurrence(s) outside this visible scope; channel idleness is not global idleness.`);
    }
    lines.push(
      "",
      "To reach a teammate: use its `id` above. Read the handoff decision before the busy flag. " +
        "A line that says `handoff decision: mid-recovery` means the bridge still owns a retry: hand off `continue`, and do not dispatch new work. " +
        "That is not a live turn, so it is not busy, and it is not free. " +
        "Otherwise if it is busy, prefer send (pull-only, won't interrupt); if idle, handoff/forward start a turn directly. " +
        "`work progress` answers execution separately: bridge recovery is positive only when the child-owning bridge reports its exact submission and the retry is not succeeded, exhausted, or awaiting_app; " +
        "assigned_not_started and active_unobserved mean no execution progress is proven. Retained or unsettled dispatches are bookkeeping " +
        "only: they NEVER make a thread an invalid target and do NOT block handoff. Prefer a stateful thread over a cold " +
        "preset whenever its context is relevant. Never hand off to the entry marked YOU."
    );
    return { ...textResult(lines.join("\n")), ...(external ? { structuredContent: { channelId: scope, threads: entries } } : {}) };
  }


  /** Fast cache-only one-model metadata lookup. */
  private toolModelMetadataGet(args: Record<string, unknown>): McpToolResult {
    if (!this.deps.getModelMetadata) {
      return textResult("Model metadata is not supported on this deployment.", true);
    }
    const result = this.deps.getModelMetadata(requireString(args, "idOrSlug"));
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  }

  /** Fast cache-only model metadata query. The refresh source is deliberately
   * absent from SeamMcpServerDeps, making live I/O impossible on this path. */
  private toolModelMetadataQuery(args: Record<string, unknown>, caller?: SessionRecord): McpToolResult {
    if (!this.deps.queryModelMetadata) {
      return textResult("Model metadata is not supported on this deployment.", true);
    }
    const filters = optionalRecord(args, "filters") as ModelMetadataQuery["filters"];
    if (filters && Object.prototype.hasOwnProperty.call(filters, "modality")) {
      throw new Error("modality is host-scoped; use the selected agent's visionMode");
    }
    const sort = optionalRecord(args, "sort") as ModelMetadataQuery["sort"];
    const limitValue = args.limit;
    if (limitValue !== undefined && typeof limitValue !== "number") {
      throw new Error('"limit" must be a number');
    }
    const result = this.deps.queryModelMetadata({
      ...(filters ? { filters } : {}),
      ...(sort ? { sort } : {}),
      ...(typeof limitValue === "number" ? { limit: limitValue } : {}),
    }, caller);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  }

  /** Fast, cache-only model ranking. Structured data is primary; the matching
   * JSON text block preserves compatibility with clients that ignore it. */
  private toolModelValueRankings(args: Record<string, unknown>, caller?: SessionRecord): McpToolResult {
    if (!this.deps.getModelValueRankings) {
      return textResult("Model value ranking data is not supported on this deployment.", true);
    }
    const tier = optionalString(args, "tier");
    const benchmark = optionalString(args, "benchmark");
    const rankings = this.deps.getModelValueRankings({
      ...(tier ? { tier } : {}),
      ...(benchmark ? { benchmark } : {}),
    }, caller);
    return {
      content: [{ type: "text", text: JSON.stringify(rankings, null, 2) }],
      structuredContent: rankings,
    };
  }


  /** Schedule a one-shot wake for the calling thread (#59). Self-scope by
   *  construction — the wake is armed for the token-resolved caller, never a
   *  caller-supplied thread. All loop-safety validation lives behind
   *  `scheduleWake` so the MCP and fence paths enforce it identically. */
  private toolScheduleWake(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): McpToolResult {
    if (!this.deps.scheduleWake) {
      return textResult("wakes are not supported on this deployment.", true);
    }
    const prompt = requireString(args, "prompt");
    const reason = optionalString(args, "reason") ?? "";
    const fireOnStartup = args.onStartup === true;
    const delaySeconds = typeof args.delaySeconds === "number" ? args.delaySeconds : NaN;
    const result = this.deps.scheduleWake(caller, { delaySeconds, reason, prompt, fireOnStartup });
    if (!result.ok) {
      return textResult(`Wake not scheduled: ${result.error}`, true);
    }
    this.logger.info(
      { wakeId: result.wakeId, thread: caller.channelRef, fireAtUtc: result.fireAtUtc, fireOnStartup },
      "seam-mcp schedule_wake armed"
    );
    return textResult(
      fireOnStartup
        ? `Wake ${result.wakeId} scheduled — this thread will resume on the next process boot with your prompt ` +
            `replayed as a live turn. It fires once on startup; call schedule_wake again during that turn to continue.`
        : `Wake ${result.wakeId} scheduled — this thread will resume at ${formatLocalTime(result.fireAtUtc)} with your prompt ` +
            `replayed as a live turn. It fires once; call schedule_wake again during that turn to continue a loop.`
    );
  }

  /** Cancel a pending wake owned by the calling thread (#59). */
  private toolCancelWake(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): McpToolResult {
    if (!this.deps.cancelWake) {
      return textResult("wakes are not supported on this deployment.", true);
    }
    const wakeId = requireString(args, "wakeId");
    const removed = this.deps.cancelWake(caller, wakeId);
    return removed
      ? textResult(`Wake ${wakeId} cancelled.`)
      : textResult(`No pending wake ${wakeId} found in this thread (already fired, cancelled, or not yours).`, true);
  }

  private async toolCreateChoice(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.createChoice) {
      return textResult("choice cards are not supported on this deployment.", true);
    }
    const result = await this.deps.createChoice(caller, args);
    if (!result.ok) return textResult(`Choice card not published: ${result.error}`, true);
    this.logger.info(
      { choiceId: result.choiceId, thread: caller.channelRef },
      "seam-mcp create_choice published"
    );
    const linked = result.jumpUrl || result.jumpLinkUnavailableReason
      ? result : { ...result, jumpLinkUnavailableReason: "The platform did not provide a message link." };
    let msg = `Choice card ${result.choiceId} published (message ${result.messageId}). ${messageLinkText(linked)} One click emits one prompt.`;
    if (result.ingestToken) {
      const url = result.ingestUrl ?? "/ingest";
      msg += ` HTTP ingest: POST ${url} with Authorization: Bearer ${result.ingestToken} (token shown once). Declare the HTTP body with submit_result.`;
    }
    return { ...textResult(msg), structuredContent: linked };
  }

  private toolSubmitResult(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): McpToolResult {
    if (!this.deps.submitResult) {
      return textResult("submit_result is not supported on this deployment.", true);
    }
    const result = this.deps.submitResult(caller, args);
    return result.ok
      ? textResult(`Result submitted for dispatch ${result.dispatchId}.`)
      : textResult(result.error, true);
  }

  private async toolCreateIngest(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.createIngest) {
      return textResult("ingest endpoints are not supported on this deployment.", true);
    }
    const result = await this.deps.createIngest(caller, args);
    if (!result.ok) return textResult(`Ingest endpoint not created: ${result.error}`, true);
    this.logger.info(
      { ingestId: result.ingestId, thread: caller.channelRef },
      "seam-mcp create_ingest minted"
    );
    const how = result.thread
      ? `Each POST runs as a live turn in thread ${result.thread} — its own session and identity, no report-back and no HTTP result body. Use ?wait=0 and expect 202; concurrent POSTs queue on that thread's turn queue.`
      : "Isolated silent scoring; declare the HTTP body with submit_result.";
    return textResult(
      `Ingest endpoint ${result.ingestId} minted. POST ${result.ingestUrl} with Authorization: Bearer ${result.ingestToken} (token shown once). ${how}`
    );
  }

  private async toolCancelIngest(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.cancelIngest) {
      return textResult("ingest endpoints are not supported on this deployment.", true);
    }
    const ingestId = requireString(args, "ingestId");
    const result = await this.deps.cancelIngest(caller, ingestId);
    return result.ok
      ? textResult(`Ingest endpoint ${ingestId} revoked.`)
      : textResult(result.error, true);
  }

  private async toolCreateLiveHelp(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.createLiveHelp) {
      return textResult("live help is not supported on this deployment.", true);
    }
    const result = await this.deps.createLiveHelp(caller, args);
    if (!result.ok) return textResult(`Live help not started: ${result.error}`, true);
    this.logger.info(
      { liveId: result.liveId, thread: caller.channelRef, vc: args.voiceChannelId },
      "seam-mcp create_live_help minted"
    );
    return textResult(
      `Live help ${result.liveId} joining **${result.channelName}** (guild ${result.guildId}). ` +
        `This text session is undisturbed. Hang up with cancel_live_help({ liveId: "${result.liveId}" }) ` +
        `or /seam workflows cancel-live.`
    );
  }

  private toolCancelLiveHelp(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): McpToolResult {
    if (!this.deps.cancelLiveHelp) {
      return textResult("live help is not supported on this deployment.", true);
    }
    const liveId = requireString(args, "liveId");
    const result = this.deps.cancelLiveHelp(caller, liveId);
    return result.ok
      ? textResult(`Live help ${liveId} hanging up.`)
      : textResult(result.error, true);
  }

  private async toolReviewChoice(
    name: string, caller: SessionRecord, args: Record<string, unknown>
  ): Promise<McpToolResult> {
    let result: ChoiceListResult | ChoiceReviewResult | ChoiceSelectionResult;
    if (name === "list_choices") {
      if (!this.deps.listChoices) return textResult("Choice review is not supported on this deployment.", true);
      const channel = optionalString(args, "channel");
      const visible = this.deps.projectChannels?.(caller);
      if (this.deps.checkProjectChannel && visible && (!channel || visible.includes(channel))) {
        await Promise.all((channel ? [channel] : visible).filter(id => id !== caller.parentRef).map(id => this.deps.checkProjectChannel!(id)));
      }
      result = await this.deps.listChoices(caller, channel);
    } else if (name === "get_choice") {
      if (!this.deps.getChoice) return textResult("Choice review is not supported on this deployment.", true);
      result = await this.deps.getChoice(caller, requireString(args, "choiceId"));
      if (result.ok && this.deps.checkProjectChannel && (result.card.parentRef ?? result.card.channelRef) !== caller.parentRef) {
        await this.deps.checkProjectChannel(result.card.parentRef ?? result.card.channelRef);
      }
    } else {
      if (!this.deps.selectChoice) return textResult("Delegated choice selection is not supported on this deployment.", true);
      const choiceId = requireString(args, "choiceId");
      if (this.deps.checkProjectChannel && this.deps.getChoice) {
        const existing = await this.deps.getChoice(caller, choiceId);
        if (!existing.ok) return textResult(existing.error, true);
        if ((existing.card.parentRef ?? existing.card.channelRef) !== caller.parentRef) {
          await this.deps.checkProjectChannel(existing.card.parentRef ?? existing.card.channelRef);
        }
      }
      result = await this.deps.selectChoice(caller, {
        choiceId,
        ...(args.optionIndex !== undefined ? { optionIndex: args.optionIndex as number } : {}),
        ...(args.optionIndices !== undefined ? { optionIndices: args.optionIndices as number[] } : {}),
        ...(args.customText !== undefined ? { customText: requireString(args, "customText") } : {}),
      });
    }
    if (!result.ok) return textResult(result.error, true);
    return { ...textResult(JSON.stringify(result)), structuredContent: result };
  }

  private async toolCancelChoice(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.cancelChoice) {
      return textResult("choice cards are not supported on this deployment.", true);
    }
    const choiceId = requireString(args, "choiceId");
    const result = await this.deps.cancelChoice(caller, choiceId);
    return result.ok
      ? textResult(`Choice card ${choiceId} cancelled.`)
      : textResult(result.error, true);
  }

  /** Register a bridge-evaluated watch for the calling thread (#60). Self-scope
   *  by construction — the watch is armed for the token-resolved caller, never a
   *  caller-supplied thread. All validation (including the command source gate,
   *  D8) lives behind `createWatch` so the MCP and fence paths enforce it
   *  identically. */
  private toolWatchCreate(
    caller: SessionRecord,
    args: Record<string, unknown>,
    callerHost?: string
  ): McpToolResult {
    if (!this.deps.createWatch) {
      return textResult("watches are not supported on this deployment.", true);
    }
    const kind = requireString(args, "kind");
    const spec = requireString(args, "spec");
    const prompt = requireString(args, "prompt");
    const intervalSeconds = typeof args.intervalSeconds === "number" ? args.intervalSeconds : NaN;
    const expiresInSeconds = typeof args.expiresInSeconds === "number" ? args.expiresInSeconds : NaN;
    const result = this.deps.createWatch(caller, {
      kind,
      spec,
      ...(callerHost ? { host: callerHost } : {}),
      ...(optionalString(args, "match") ? { match: optionalString(args, "match")! } : {}),
      intervalSeconds,
      prompt,
      ...(optionalString(args, "reason") ? { reason: optionalString(args, "reason")! } : {}),
      ...(optionalString(args, "mode") ? { mode: optionalString(args, "mode")! } : {}),
      ...(typeof args.maxFires === "number" ? { maxFires: args.maxFires } : {}),
      expiresInSeconds,
    });
    if (!result.ok) {
      return textResult(`Watch not registered: ${result.error}`, true);
    }
    this.logger.info(
      { watchId: result.watchId, thread: caller.channelRef, kind, spec, expiresAt: result.expiresAtUtc },
      "seam-mcp watch_create armed"
    );
    return textResult(
      `Watch ${result.watchId} registered — the bridge will check this ${kind} condition every ` +
        `${result.intervalSeconds}s and re-enter this thread with a live turn ONLY when it fires. ` +
        `It auto-expires at ${formatLocalTime(result.expiresAtUtc)} (you'll be told if it expires without firing).`
    );
  }

  /** Cancel a pending watch owned by the calling thread (#60). */
  private toolWatchCancel(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): McpToolResult {
    if (!this.deps.cancelWatch) {
      return textResult("watches are not supported on this deployment.", true);
    }
    const watchId = requireString(args, "watchId");
    const removed = this.deps.cancelWatch(caller, watchId);
    return removed
      ? textResult(`Watch ${watchId} cancelled — the bridge stopped checking.`)
      : textResult(`No pending watch ${watchId} found in this thread (already fired, cancelled, or not yours).`, true);
  }

  /** List pending watches owned by the calling thread (#60, D7). */
  private toolWatchList(caller: SessionRecord): McpToolResult {
    if (!this.deps.listWatches) {
      return textResult("watches are not supported on this deployment.", true);
    }
    const watches = this.deps.listWatches(caller);
    if (watches.length === 0) {
      return textResult("No pending watches in this thread.");
    }
    const lines = watches.map((w) => {
      const fires = w.mode === "each" ? ` [${w.fireCount}/${w.maxFires} fires]` : "";
      const reason = w.reason ? ` — ${w.reason}` : "";
      const host = w.host && w.host !== "local" ? ` on ${w.host}` : "";
      return `• ${w.id} — ${w.kind}:${w.spec}${host} every ${w.intervalSeconds}s (${w.mode}), expires ${formatLocalTime(w.expiresAtUtc)}${fires}${reason}`;
    });
    return textResult(`Pending watches in this thread (${watches.length}):\n${lines.join("\n")}`);
  }

  /**
   * Drain the calling thread's OWN inbox (#61). Self-scope by construction — the
   * owner is the token-resolved caller, never a caller-supplied id, so a thread
   * can only ever drain its own queue. Deliver-once: the store deletes the rows
   * it returns, so a second poll yields "No new messages." Messages are coalesced
   * into one framed block (oldest first) with each producer attributed.
   */
  private toolPollInbox(caller: SessionRecord): McpToolResult {
    if (!this.deps.drainInbox) {
      return textResult("the inbox is not supported on this deployment.", true);
    }
    const messages = this.deps.drainInbox(caller);
    if (messages.length === 0) {
      return textResult("No new messages.");
    }
    // Priority steering (#66): render urgent items FIRST and DISTINCTLY. A
    // priority message frames as an "abandon your current plan and reorient"
    // directive; normal messages keep the cooperative `[FEEDBACK from <from>]`
    // framing (#62) that a watchFeedback worker absorbs WITHOUT restarting. When
    // a single drain has both, priority items lead under a clear header.
    const priority = messages.filter((m) => m.priority);
    const normal = messages.filter((m) => !m.priority);

    const blocks: string[] = [];
    if (priority.length > 0) {
      const framed = priority
        .map(
          (m) =>
            `[PRIORITY — abandon your current plan and reorient to this]${
              m.fromRef ? ` (from ${m.fromRef})` : ""
            }: ${m.body}`
        )
        .join("\n\n");
      blocks.push(
        `⚠️ PRIORITY — the following ${
          priority.length === 1 ? "message overrides" : "messages override"
        } your current plan; stop and reorient to ${priority.length === 1 ? "it" : "them"} now:\n\n${framed}`
      );
    }
    if (normal.length > 0) {
      const framed = normal
        .map((m) => `[FEEDBACK from ${m.fromRef ?? "unknown"}]: ${m.body}`)
        .join("\n\n");
      blocks.push(
        `${framed}\n\n— incorporate into your current plan; you do not need to restart.`
      );
    }
    this.logger.info(
      { thread: caller.channelRef, count: messages.length, priority: priority.length },
      "seam-mcp poll_inbox drained"
    );
    return textResult(blocks.join("\n\n"));
  }

  /**
   * Leave a PULL-ONLY message in a target thread's inbox (#61), attributed to the
   * caller. Deliberately does NOT enqueue a dispatch or start a turn — that is
   * what `forward`/`handoff` are for; `send` reaches an agent WITHOUT forcing a
   * new turn, delivered on the target's next `poll_inbox`. The push + its ledger
   * row live behind `pushInbox` so this stays a thin, side-effect-free-of-turns
   * call.
   */
  private async toolSend(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    const to = requireString(args, "to");
    const message = requireString(args, "message");
    const priority = optionalBool(args, "priority") ?? false;
    const interrupt = optionalBool(args, "interrupt") ?? false;
    const fresh = optionalBool(args, "fresh") ?? false;

    // Next-turn directives supersede pull-only inbox priority.
    if (interrupt) {
      if (!this.deps.interruptRedirect) {
        return textResult("interrupt is not supported on this deployment.", true);
      }
      const res = await this.deps.interruptRedirect(caller, to, message, fresh);
      if (!res.ok) {
        return textResult(`Interrupt failed: ${res.error}`, true);
      }
      this.logger.info(
        { from: caller.channelRef, to, fresh, dispatchId: res.dispatchId },
        "seam-mcp interrupt redirected"
      );
      return textResult(
        `🧭 Queued next-turn directive ${res.dispatchId} for thread ${to}, ahead of pending dispatches. ` +
          `Running work is not cancelled; queued work runs afterwards in its original order. ` +
          (res.fresh ? "Session reset requested when the directive starts." : "Session KEPT — existing context is preserved.")
      );
    }

    if (!this.deps.pushInbox) {
      return textResult("the inbox is not supported on this deployment.", true);
    }
    const result = this.deps.pushInbox(caller, to, message, priority);
    if (!result.ok) {
      return textResult(`Message not sent: ${result.error}`, true);
    }
    this.logger.info(
      { from: caller.channelRef, to, priority, queued: result.queued },
      "seam-mcp send queued"
    );
    return textResult(
      `Left a ${priority ? "PRIORITY " : ""}message in thread ${to}'s inbox (from ${caller.channelRef}). ` +
        `It will be delivered when that agent next calls poll_inbox — this did NOT start or interrupt a turn. ` +
        (priority
          ? `Flagged urgent: the target is asked to abandon its current plan and reorient to it at its next poll. `
          : ``) +
        `${result.queued} message(s) now queued there.`
    );
  }

  /**
   * Read-only config introspection (#58 P1). Reports the calling thread's
   * effective agent/model/effort/cwd/permission AND which layer won for each,
   * plus the schedules/presets visible here. Self-scope only (D3): a caller may
   * describe its OWN thread; naming another thread is refused as a privileged
   * capability that this read-only phase does not grant. The caller is resolved
   * from the X-Seam-Session token (never a caller-supplied id), so a thread
   * cannot read another thread's config.
   */
  private toolConfigDescribe(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): McpToolResult {
    if (!this.deps.describeConfig) {
      return textResult("config introspection is not supported on this deployment.", true);
    }
    const scope = optionalString(args, "scope");
    if (
      scope &&
      scope !== "self" &&
      scope !== caller.channelRef &&
      scope !== caller.id
    ) {
      return textResult(
        `Refused: describing another thread's config is a privileged capability that is not ` +
          `available here. You can only describe your own thread (${caller.channelRef}). ` +
          `Requested scope: "${scope}".`,
        true
      );
    }

    const d = this.deps.describeConfig(caller);
    const line = (label: string, value: string, source: string) =>
      `• ${label.padEnd(11)} ${value}  (from ${source})`;
    const lines = [
      `Effective configuration for thread ${d.channelRef}${d.locked ? " 🔒 (locked — read-only over MCP)" : ""}:`,
      line("agent:", d.agent.value, d.agent.source),
      line("model:", d.model.value, d.model.source),
      line("role:", d.role?.value ?? "(none)", d.role?.source ?? "default"),
      line("effort:", d.effort.value ?? "(none)", d.effort.source),
      line("cwd:", d.cwd.value, d.cwd.source),
      line("permission:", d.permission.value, d.permission.source),
      line("card style:", d.statusCardStyle?.value ?? "full", d.statusCardStyle?.source ?? "default"),
      line("card gif:", d.simpleCardGif?.value ? "on" : "off", d.simpleCardGif?.source ?? "default"),
      line("auto-name:", d.disableThreadPrefix?.value ? "disabled" : "enabled", d.disableThreadPrefix?.source ?? "default"),
      line("detached:", d.detached.value ? "true" : "false", d.detached.source),
      line("fast mode:", d.fastMode?.value ? "on" : "off", d.fastMode?.source ?? "default"),
      line("tts:", d.tts.value ? "true" : "false", d.tts.source),
      line("tts voice:", d.ttsVoice.value ?? "(unset)", d.ttsVoice.source),
      line("tts pace:", d.ttsPace.value, d.ttsPace.source),
      line("tts style:", d.ttsStyle.value, d.ttsStyle.source),
      line("location:", d.location?.value ?? "local", d.location?.source ?? "default"),
      `• catalog:    ${d.catalog?.state ?? "warming"}; generation ${d.catalog?.generation ?? "none"}; ` +
        `source ${d.catalog?.source ?? "none"}; fetched ${d.catalog?.fetchedAt ?? "n/a"}`,
      // #236: per-model description/evidence for the SELECTED model, so an
      // agent inspecting its own configuration can see WHY its model row says
      // what it says. Cache-only; already screened before persistence.
      ...(d.catalog?.model
        ? [
            `• model info: ${d.catalog.model.id}${d.catalog.model.description ? ` — ${d.catalog.model.description}` : ""}`,
            ...d.catalog.model.evidence.map((record) => `    ↳ ${formatCatalogEvidence(record)}`),
          ]
        : []),
    ];
    if (d.rider?.channel || d.rider?.thread) {
      lines.push(
        line("rider ch.:", d.rider.channel ?? "(none)", "channel preset"),
        line("rider th.:", d.rider.thread ?? "(none)", "thread preset")
      );
    }
    if (d.effortIgnoredNote) lines.push(`⚠ ${d.effortIgnoredNote}`);

    const entities = this.deps.listConfigEntities?.(caller);
    if (entities) {
      // FULL schedule definitions (#69): promptText + every field, so an agent
      // asked "what does my morning schedule do?" can actually answer, and has
      // the `id` it needs to edit/delete via config_propose.
      lines.push("", `Scheduled prompts (${entities.schedules.length}):`);
      if (entities.schedules.length === 0) {
        lines.push("  (none)");
      } else {
        for (const s of entities.schedules) {
          lines.push(
            `  • ${s.name} (${s.id})${s.enabled ? "" : " [disabled]"}`,
            `      when:   ${s.cron} ${s.timezone}${s.nextRunUtc ? ` — next ${formatLocalTime(s.nextRunUtc)}` : ""}`,
            `      mode:   ${s.sessionMode}` +
              (s.sessionMode === "isolated"
                ? ` · model ${s.model ?? "(thread default)"} · cwd ${s.cwd ?? "(thread default)"}` +
                  ` · output ${s.outputType}${s.targetChannel ? ` → ${s.targetChannel}` : ""}` +
                  ` · catch-up ${s.catchupSeconds}s`
                : ""),
            `      prompt: ${oneLine(s.promptText, 400)}`
          );
          if (s.legacyAttachmentCount > 0) {
            lines.push(
              `      ⚠ QUARANTINED: ${s.legacyAttachmentCount} legacy reference file(s) (#158). ` +
                `This schedule will not run until it is edited so its prompt stands alone or points at a repository runbook.`
            );
          }
          const ran =
            s.lastRunUtc || s.lastStatus
              ? `${s.lastRunUtc ? formatLocalTime(s.lastRunUtc) : "?"}${s.lastStatus ? ` (${s.lastStatus})` : ""}`
              : "never run";
          lines.push(`      last:   ${ran}`);
        }
      }
      lines.push("", `Presets visible here (${entities.presets.length}):`);
      if (entities.presets.length === 0) {
        lines.push(
          "  none in this channel (presets are per-channel; a qualified name <channelId>/<preset> can target another channel's preset)."
        );
      } else {
        lines.push(
          "  Names are this parent channel's; another channel's preset is <channelId>/<name> (snowflake, not #name)."
        );
        for (const p of entities.presets) {
          const bits = [
            p.agentId ? `agent ${p.agentId}` : null,
            p.model ? `model ${p.model}` : null,
            p.effort ? `effort ${p.effort}` : null,
            p.role ? `role ${p.role}` : null,
            p.disableThreadPrefix ? "auto-name disabled" : null,
            p.permission ? `perm ${p.permission}` : null,
            p.statusCardStyle ? `card ${p.statusCardStyle}` : null,
            p.cwd ? `cwd ${p.cwd}` : null,
          ]
            .filter(Boolean)
            .join(" · ");
          lines.push(`  • ${p.name} [${p.scope}]${bits ? ` — ${bits}` : ""}`);
          if (p.description) lines.push(`      ${oneLine(p.description, 200)}`);
        }
      }
    }

    return textResult(lines.join("\n"));
  }

  /**
   * Propose a config mutation for the calling thread (#58 P2/P3).
   *
   * LOCK ENFORCEMENT POINT (D2). This is the tool layer's OWN gate, deliberately
   * re-derived here rather than inherited from the slash layer's
   * `LOCK_EXEMPT_SUBCOMMANDS` (cancel/steer). That exemption list exists
   * because redirecting or stopping a RUNNING agent is not reconfiguration —
   * `steer` is exempt for exactly that reason, and it is already its own separate
   * tool here. `config_propose` is PURE reconfiguration, so it grants ZERO lock
   * exemptions: in a locked channel it is refused outright, before any proposal
   * is built, and the refusal cannot be talked around because the lock is read
   * from the channel-presets file (the source of truth), never from the model's
   * argument. The scope is the token-resolved caller (D3) — a caller cannot name
   * another thread, so this can only ever propose changes to its OWN config.
   */
  private async toolConfigPropose(
    caller: SessionRecord,
    args: Record<string, unknown>
  ): Promise<McpToolResult> {
    if (!this.deps.proposeConfig) {
      return textResult("config mutation is not supported on this deployment.", true);
    }
    // Participant gate (#74) — a DIFFERENT question from the lock. A restricted
    // participant is refused OUTRIGHT, locked or unlocked, before any proposal
    // is built. Keyed on the harness-stamped SPEAKER id (#57 D4), never a
    // display name. No trustworthy id ⇒ we cannot identify a participant, so
    // we do not refuse here (the lock gate below still never fails open).
    // Admin-who-is-also-participant is NOT restricted (admin wins).
    const speakerIdForTier = this.deps.currentSpeakerId?.(caller);
    const requestedHostTools =
      args.channelPreset != null &&
      typeof args.channelPreset === "object" &&
      Object.hasOwn(args.channelPreset as object, "hostTools");
    if (
      requestedHostTools &&
      !(speakerIdForTier != null && this.deps.configAdminUserIds?.has(speakerIdForTier))
    ) {
      return textResult(
        "Refused: hostTools is an admin-only channel setting.",
        true
      );
    }
    if (
      speakerIdForTier != null &&
      isRestrictedParticipant(
        speakerIdForTier,
        this.deps.configParticipantUserIds,
        this.deps.configAdminUserIds
      )
    ) {
      this.logger.warn(
        { session: caller.id, channel: caller.parentRef, speakerId: speakerIdForTier },
        "seam-mcp config_propose refused: speaker is a restricted participant"
      );
      return textResult(PARTICIPANT_CONFIG_REFUSAL, true);
    }
    // Locked channel: read-only over MCP for EVERYONE by default (D2) — with one
    // opt-in exemption (#71). A config admin (SEAM_CONFIG_ADMIN_USER_IDS) may
    // propose without unlocking, but ONLY when the CURRENT turn's harness-stamped
    // speaker id (#57 D4 trust anchor, never a display name) is in that set. If
    // speaker identity is off — or this is a dispatched/scheduled turn with no
    // human speaker — `currentSpeakerId` is undefined, so we fall through to the
    // refusal and never fail open. The `locked` flag itself remains unsettable by
    // anyone (enforced in ConfigMutationService); this only relaxes WHO may
    // propose OTHER config in a locked channel.
    if (this.deps.isChannelLocked?.(caller)) {
      const speakerId = this.deps.currentSpeakerId?.(caller);
      const isAdmin =
        speakerId != null && (this.deps.configAdminUserIds?.has(speakerId) ?? false);
      if (!isAdmin) {
        this.logger.warn(
          { session: caller.id, channel: caller.parentRef, speakerId: speakerId ?? null },
          "seam-mcp config_propose refused: channel is locked (speaker is not a config admin)"
        );
        return textResult(
          `🔒 Refused: this channel is locked, so its configuration is strictly read-only over MCP. ` +
            `This cannot be overridden by asking — unlocking is a deliberate out-of-band act ` +
            `(edit the presets file and redeploy). No change was proposed.`,
          true
        );
      }
      this.logger.info(
        { session: caller.id, channel: caller.parentRef, speakerId },
        "seam-mcp config_propose: lock-immune config admin — proceeding in locked channel"
      );
    }

    const input: ConfigMutationInput = {};
    if (args.models && typeof args.models === "object") {
      input.models = args.models as ConfigMutationInput["models"];
    }
    if (args.session && typeof args.session === "object") {
      input.session = args.session as ConfigMutationInput["session"];
    }
    if (args.preset && typeof args.preset === "object") {
      input.preset = args.preset as ConfigMutationInput["preset"];
    }
    if (args.channelPreset && typeof args.channelPreset === "object") {
      input.channelPreset = args.channelPreset as ConfigMutationInput["channelPreset"];
    }
    if (args.threadPreset && typeof args.threadPreset === "object") {
      input.threadPreset = args.threadPreset as ConfigMutationInput["threadPreset"];
    }
    if (args.schedule && typeof args.schedule === "object") {
      input.schedule = args.schedule as ConfigMutationInput["schedule"];
    }

    const outcome = await this.deps.proposeConfig(caller, input);
    if (!outcome.ok) {
      return textResult(outcome.error ?? "Proposal refused.", true);
    }
    const lines = [
      `Proposed — a confirmation card was posted in your thread. Nothing changes until a human clicks Apply.`,
      outcome.summary ? `\n${outcome.summary}` : "",
    ];
    for (const f of outcome.fields ?? []) {
      lines.push(`  • ${f.label}: ${f.before} → ${f.after}`);
    }
    for (const w of outcome.warnings ?? []) {
      lines.push(`  ⚠ ${w}`);
    }
    if (outcome.restartsSession) {
      lines.push(`  (applying this will restart the session so it takes effect)`);
    }
    return textResult(lines.filter(Boolean).join("\n"));
  }
}

/** Build the per-session `mcpServers` entry that points a session at the shared
 *  seam-MCP server and carries its identifying token. */
export function buildSeamMcpServerEntry(
  port: number,
  token: string,
  opts?: { url?: string; host?: string }
): McpServer {
  const headers: HttpHeader[] = [{ name: "X-Seam-Session", value: token }];
  let url = opts?.url ?? `http://127.0.0.1:${port}/mcp`;
  // Where this process runs: an isolated job can share a thread's token but not its host.
  // In the URL because some clients drop custom headers.
  if (opts?.host) url += `${url.includes("?") ? "&" : "?"}seamHost=${encodeURIComponent(opts.host)}`;
  return {
    type: "http",
    name: "seam-mcp",
    url,
    headers,
  };
}

// --- small helpers ---------------------------------------------------------

type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method: string;
  params?: {
    protocolVersion?: unknown;
    name?: unknown;
    arguments?: unknown;
    [k: string]: unknown;
  };
}
interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string };
}
interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  structuredContent?: object;
}

function rpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
function textResult(text: string, isError = false): McpToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function messageLinkText(message: MessageLink): string {
  return message.jumpUrl
    ? `[Open message](${message.jumpUrl})`
    : `Jump link unavailable: ${message.jumpLinkUnavailableReason ?? "The platform did not provide a message link."}`;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || v.trim() === "") {
    throw new Error(`"${key}" is required and must be a non-empty string`);
  }
  return v;
}
/** Flatten a possibly-multiline string to a single trimmed line, clamped to
 *  `max` chars with an ellipsis. Used to render promptText/description inline in
 *  the config_describe listing without letting a long body blow up the output. */
function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.trim() === "") return undefined;
  return v;
}
function optionalRecord(
  args: Record<string, unknown>,
  key: string
): Record<string, unknown> | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`"${key}" must be an object`);
  }
  return value as Record<string, unknown>;
}
/** Read an optional boolean arg. Absent / non-boolean ⇒ undefined (so the
 *  caller can apply its own default). */
function optionalBool(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  return typeof v === "boolean" ? v : undefined;
}
/** Read an optional finite number arg, rejecting a value of the wrong type. */
function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`"${key}" must be a finite number`);
  }
  return v;
}
/** Include a key only when its value is defined, for exactOptionalPropertyTypes-safe options. */
function spreadIfDefined<K extends string, V>(key: K, value: V | undefined): Record<K, V> | object {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}
function requireStringArray(args: Record<string, unknown>, key: string): string[] {
  const v = args[key];
  if (!Array.isArray(v) || v.length === 0) {
    throw new Error(`"${key}" is required and must be a non-empty array of strings`);
  }
  const out = v.map((s) => (typeof s === "string" ? s.trim() : ""));
  if (out.some((s) => s === "")) {
    throw new Error(`"${key}" must contain only non-empty strings`);
  }
  return out;
}

function headerValue(h: string | string[] | undefined): string | undefined {
  if (Array.isArray(h)) return h[0];
  return h;
}

/** Strip query + trailing slashes so `/mcp?seamSession=` and `/mcp/` still route. */
export function mcpPathname(url: string | undefined): string {
  const pathOnly = (url ?? "/").split("?")[0] ?? "/";
  const trimmed = pathOnly.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** Header first, then Authorization Bearer, then ?seamSession= (reconnect clients that drop custom headers). */
export function sessionTokenFromRequest(req: {
  headers: http.IncomingHttpHeaders;
  url?: string;
}): string | undefined {
  const header = headerValue(req.headers[SEAM_SESSION_HEADER])?.trim();
  if (header) return header;
  const auth = headerValue(req.headers.authorization)?.trim();
  if (auth && /^bearer\s+/i.test(auth)) {
    const t = auth.replace(/^bearer\s+/i, "").trim();
    if (t) return t;
  }
  try {
    const q = new URL(req.url ?? "/", "http://mcp.local").searchParams.get("seamSession");
    return q?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      // Guard against a runaway body — tool args are small.
      if (size > 1_000_000) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
