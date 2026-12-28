import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { adoptedAcpStream } from "./adopted-acp-stream.js";
import { buildRecoveryDirective, runBoundedRecovery } from "../core/recovery-directive.js";
import { newSubmissionEvidence, observeClaudeSubmission, observePromptWrites, type SubmissionEvidence } from "./submission-evidence.js";
import type { DispatchSpec } from "../core/dispatch/types.js";
import {
  negotiateReauth,
  ReauthParked,
} from "../core/reauth-negotiation.js";
import type { ClaudeCredentialFacts } from "../core/claude-oauth-contention.js";
import { DEFAULT_ERROR_RULES } from "../core/error-resolution-rules.js";
import { CONTINUE_PROMPT } from "../core/dispatch/turn-resume.js";
import { recoveryStory } from "../core/dispatch/recovery-story.js";
import type { ModelFallbackPlan } from "../core/model-fallback.js";
import type { CarriedMode, KeptSettings, PermissionPolicyMode } from "../core/types.js";
import {
  client,
  methods,
  PROTOCOL_VERSION,
  ndJsonStream,
  RequestError,
  type ClientSideConnection,
  type ClientConnection,
  type ClientCapabilities,
  type CompleteElicitationNotification,
  type McpServer,
  type Notice,
  type PromptCapabilities,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import {
  SEAM_AGY_JSON_SCHEMA_META,
  SEAM_AGY_CATALOG_REFRESH_META,
  SEAM_AGY_CONTEXT_WINDOW_META,
  type AgyContextWindowSeed,
  type AdapterCatalogCandidate,
  SEAM_AGY_STDOUT_FALLBACK_META,
  permitsAgyStdoutFallback,
  attachErrorClassification,
  classified,
  BridgeUnreachableError,
  errorData,
  errorMessage,
  redactProbeText,
  SESSION_FAILURE_CAPABILITIES,
  readSessionFailure,
  sessionFailureError,
  supportsSessionFailures,
  CodexReplyGate,
  CopilotReplyGate,
  isCopilotCliLine,
  type ReplyGate,
  isSessionRecoveryProgress,
  providerRetryBackoff,
  providerRetryWindow,
  readErrorClassification,
  resolveError,
  unclassified,
  isRemoteRecoverySnapshot,
  fastModeOnValue,
  type AgentAdapter,
  type FastModeDescriptor,
  type AdapterErrorClassification,
  type BridgeSlotHealth,
  type CatalogEffort,
  type RemoteExitEvidence,
  type makeMux,
} from "@seam/adapters";
import type { Logger } from "../lib/logger.js";
import type { MessageAttachment } from "../platforms/chat-adapter.js";
import {
  mapAttachmentsToBlocks,
  type RejectedAttachment,
} from "./attachments.js";
import { blockToFile, resourceLinkText } from "./agent-content.js";
import { SerialQueue } from "../core/serial-queue.js";
import { HANG_SILENCE_MS, readHangProbeReport, watchRemoteHang, type HangAction } from "./hang-watch.js";
import {
  fastModeAgentRefusal,
  FAST_MODE_CONFIG_ID,
  checkFastModeEligibility,
  fastModeEnvRefusal,
  fastModeUnsupportedRefusal,
  isFastModeDisabledByEnv,
  type FastModeOutcome,
} from "../core/fast-mode.js";
import type {
  ElicitationHandler,
  ElicitationRequestContext,
} from "../core/elicitation/types.js";

/** How long an unsent prompt waits for its bridge: AGENTS.md's wait for a lost bridge. */
const BRIDGE_RECONNECT_WAIT_MS = 15 * 60_000;

/** The existing bridge control command, pinned to the mux that owns this child. */
export type BridgeHealthSource = Pick<ReturnType<typeof makeMux>, "sendCmd">;

/** Takes the text and files an agent writes while no turn is running (#1422). */
export interface BetweenTurnsOutput {
  /** `late`: it belongs to a turn that timed out. A tool start only flushes.
   *  True means the agent is stuck repeating itself and should be cancelled. */
  feed(event: AgentEvent, late: boolean): boolean | void;
  /** A turn takes over the agent's output: post what is buffered. `origin` is that
   *  turn's dispatch, which limits what text it leaves behind may do. */
  turnStarted(sessionId: string, origin?: DispatchSpec): void;
  /** Post what is buffered. False if some of it could not be posted. */
  end(): Promise<boolean>;
}

export interface RemoteRecoveryDelegation {
  modelFallbackNotice?: string;
  fastModeAtStart?: boolean;
  version: 1;
  slot: number;
  submissionId: string;
  acpSessionId: string;
  delegatedUtc: string;
}

interface PromptOptions {
  jsonSchema?: Record<string, unknown>;
  recoveryScope?: "conversation" | "ephemeral";
  /** Seed turns must deliver the original input before their session can be attached. */
  retryOriginalOnly?: boolean;
  submissionEvidence?: SubmissionEvidence;
  /** Must durably bind the attempt before the original prompt is written. */
  onRemoteRecovery?: (binding: RemoteRecoveryDelegation) => void | Promise<void>;
  /** Removes that exact durable binding only when the bridge proves it never
   * observed the prompt request. This is a failed operation, never fail-back. */
  onRemoteRecoveryReleased?: (binding: RemoteRecoveryDelegation) => void | Promise<void>;
  /** Who asked for this turn, for what its agent writes after it. */
  origin?: DispatchSpec;
}

/** Events surfaced from the ACP `session/update` stream. */
export type AgentEvent =
  | ({ kind: "notice"; agent: string; retry?: true } & Notice)
  | { kind: "submission-evidence"; evidence: SubmissionEvidence }
  | { kind: "agy-stdout-fallback"; code: string }
  | { kind: "recovery"; message: string }
  | { kind: "cwd-fallback"; requested: string; used: string }
  /** `fromLink`: Seam wrote this text for a resource link; the agent's own reply does not contain it. */
  /** `fromCli`: the agent's CLI wrote this line itself, such as a retry notice; the model did not. */
  | { kind: "agent-text"; text: string; messageId?: string; fromLink?: true; fromCli?: true }
  | { kind: "agent-thought"; text: string }
  | {
      kind: "tool-start";
      toolCallId: string;
      title?: string;
      kindLabel?: string;
    }
  | {
      kind: "tool-update";
      toolCallId: string;
      status?: string;
      title?: string;
    }
  | {
      kind: "agent-file";
      /** "message" if from agent_message_chunk; "tool" if from a tool call. */
      source: "message" | "tool";
      filename: string;
      mimeType: string;
      /** Base64 for binary (image/audio/blob); plain text for text resources. */
      data: string;
      /** True when `data` is base64-encoded binary; false when it's UTF-8 text. */
      base64: boolean;
      /** Optional: the source URI if the agent referenced one. */
      uri?: string;
    }
  | { kind: "mode-changed"; modeId: string }
  | { kind: "model-changed"; modelId: string }
  /** The level the agent is on, when it refused the saved one. */
  | { kind: "effort-changed"; effort: string | undefined }
  | { kind: "config-options"; options: unknown }
  | { kind: "agent-state"; state: string }
  | { kind: "error"; message: string }
  | { kind: "usage-update"; used: number; size: number };

export type CarriedModeMemory = {
  get(): CarriedMode | undefined;
  set(carried: CarriedMode): void;
};

/** What a thread remembers about refused settings, across controller restarts. */
export type RefusalMemory = {
  /** The thread's saved model: each model's effort refusal is its own news. */
  model(): string;
  /** The effort refusal this thread was last told about. */
  get(): string | undefined;
  set(key: string | undefined): void;
  /** What the current agent process runs where it refused a saved setting. */
  kept(): KeptSettings;
  keep(change: KeptSettings): void;
};

/** Codex refuses a setting with -32602, Copilot with -32603. A lost connection has no
 * code, and "session not found" is -32002. */
function isRefusal(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === -32602 || code === -32603;
}

export type AgentEventHandler = (event: AgentEvent) => void | Promise<void>;
export type PermissionPolicy = (
  req: RequestPermissionRequest,
  context: { requestId: string | number | null; signal: AbortSignal }
) => Promise<RequestPermissionResponse>;

export interface NewSessionOptions {
  /** The router owns the spawn/load candidate budget, not setModel's loop. */
  acquisitionModelFallback?: boolean;
  cwd: string;
  /** Optional model override (passed via `_meta`; agent applied via `set_model`). */
  model?: string;
  /** Optional reasoning effort (low|medium|high|xhigh|max). Passed via
   *  `newSessionMeta` into `_meta.claudeCode.options.effort`. */
  effort?: string;
  /**
   * Claude Fast mode (#37). A **session-start** dimension: applied only here,
   * on a fresh session, never on `loadSession` — enabling Fast inside an
   * established conversation can charge the accumulated context at Fast rates.
   * Honored only when the profile declares `fastMode` AND the live session
   * advertises that config id; otherwise it is refused, never silently dropped.
   */
  fastMode?: boolean;
  /** Extra ACP `_meta` to merge into `session/new`. */
  meta?: Record<string, unknown>;
  /**
   * When true, a failed `setModel` aborts session creation instead of
   * warning and leaving the adapter default. Isolated ingest uses this;
   * live Discord threads must not.
   */
  strictModel?: boolean;
  /** For a caller that shows the notice: a refused effort is reported instead of failing. */
  reportRefusedEffort?: boolean;
}

export interface SessionInfo {
  sessionId: string;
  /** Available models (if the agent advertised them in `session/new`). */
  availableModels: ReadonlyArray<{ modelId: string; name: string }>;
  /** Current model id, if known. */
  currentModelId?: string;
  /** Available modes. */
  availableModes: ReadonlyArray<{ id: string; name: string }>;
  currentModeId?: string;
}

export interface PromptOutcome {
  stopReason: string;
  cancelled: boolean;
  /** Attachments that couldn't be forwarded (e.g. unsupported audio, oversize). */
  rejectedAttachments?: RejectedAttachment[];
}

interface AvailableModel {
  modelId: string;
  name: string;
}

interface AvailableMode {
  id: string;
  name: string;
}

/** ACP select options may be a flat list of options or a list of groups; this
 *  flattens either shape to the leaf options. */
function flattenConfigSelectOptions(
  options: import("@agentclientprotocol/sdk").SessionConfigSelectOptions
): ReadonlyArray<
  import("@agentclientprotocol/sdk").SessionConfigSelectOption
> {
  return (
    options as ReadonlyArray<
      | import("@agentclientprotocol/sdk").SessionConfigSelectOption
      | import("@agentclientprotocol/sdk").SessionConfigSelectGroup
    >
  ).flatMap((o) => ("options" in o ? o.options : [o]));
}

/**
 * Owns one ACP child process and (optionally) one ACP session.
 *
 * Lifecycle:
 *   start() → newSession()/loadSession() → prompt()… → cancel()/dispose()
 *
 * One AgentRuntime per chat thread. The chat layer fans events to the user via
 * a single onEvent handler (set with `onEvent`).
 */
/**
 * How long to wait for ACP `initialize` and `session/new` to complete
 * before treating the agent as wedged. Generous (45s) to allow for
 * slow npm-installed adapters to bootstrap on first run, but bounded
 * enough that a wedge surfaces an actionable error instead of a
 * 15-minute Discord deferred-reply timeout.
 */
const START_TIMEOUT_MS = 45_000;

/**
 * Attach a child's retained stderr to a start failure.
 *
 * An abnormal EXIT already reports this tail. A HANG does not: the child is
 * still alive, so nothing exits, the timeout wins the race, and the operator
 * gets a fixed sentence whose only hint is a guess. agy spent an afternoon
 * looking like an authentication failure for exactly this reason, while the
 * real cause — a CLI flag the binary rejected — sat unread in this ring.
 *
 * Attaches, never replaces: the original message still names the budget and the
 * agent, so callers matching on it keep working.
 */
export function withRetainedStderr(error: unknown, lines: readonly string[]): unknown {
  if (!(error instanceof Error)) return error;
  const tail = lines.slice(-40).join("\n").slice(-4000).trim();
  if (!tail) return error;
  return Object.assign(new Error(`${error.message}\nagent stderr (last lines):\n${tail}`, { cause: error }),
    error, { name: error.name });
}
const NEW_SESSION_TIMEOUT_MS = 45_000;
/**
 * A healthy load may replay a large history, so it gets more room than startup.
 *
 * This was 60s, sized at 2.4x an observed 25s recovery window (#325/#314,
 * 2026-09-11). That window was measured on small sessions and the bound does
 * not scale with history, so it silently became a ceiling on session SIZE: a
 * codex thread at 202,534/258,400 tokens and another at 138,895 both exceeded
 * it and could no longer be resumed at all. Before the bound existed the load
 * was an unbounded `await` and simply took as long as it took, so this turned
 * "slow" into "permanently unreachable" for exactly the long-lived threads that
 * hold the most work.
 *
 * 180s is a deliberate stopgap, not a derivation: it is wide enough for the
 * largest sessions observed failing, and the honest fix is a bound that scales
 * with replayed history rather than a constant anyone has to keep raising.
 * Silence past this is still a named refusal of this one resume; other sessions
 * and new session creation remain available.
 */
export const SESSION_LOAD_TIMEOUT_MS = 180_000;

export class SessionLoadTimeoutError extends Error {
  readonly code = "session_load_timeout";
  constructor(readonly timeoutMs: number, readonly agentId: string) {
    super(
      `ACP session/load timed out after ${timeoutMs / 1000}s for agent '${agentId}'; ` +
      "the session was not resumed and can be retried"
    );
    this.name = "SessionLoadTimeoutError";
  }
}

export const ACP_CLIENT_CAPABILITIES = Object.freeze({
  fs: Object.freeze({ readTextFile: false, writeTextFile: false }),
  elicitation: Object.freeze({ form: Object.freeze({}), url: Object.freeze({}) }),
  session: Object.freeze({ notices: Object.freeze({}) }),
  _meta: SESSION_FAILURE_CAPABILITIES,
}) satisfies ClientCapabilities;

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function toolActivityLabel(update: unknown): string | undefined {
  const tool = objectRecord(update);
  if (!tool) return undefined;
  const title = typeof tool.title === "string" && tool.title.trim()
    ? tool.title.trim()
    : undefined;
  const kind = typeof tool.kind === "string" ? tool.kind : undefined;

  if (kind === "edit") {
    const paths = [
      ...(Array.isArray(tool.locations) ? tool.locations : []),
      ...(Array.isArray(tool.content) ? tool.content : []),
    ].flatMap((entry) => {
      const path = objectRecord(entry)?.path;
      return typeof path === "string" && path.trim() ? [path.trim()] : [];
    });
    return paths[0] ? `Edit ${paths[0]}` : title === "Editing files" ? "Edit files" : title;
  }

  if (kind === "execute") {
    const command = objectRecord(tool.rawInput)?.command;
    if (typeof command === "string" && command.trim()) {
      const detail = title && title !== "Terminal" && title !== "Run command"
        ? title
        : command.trim();
      return `Terminal · ${detail}`;
    }
  }

  return title ?? kind;
}

function withTimeout<T = never>(ms: number, message: string): Promise<T> {
  return new Promise((_resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    if (typeof t.unref === "function") t.unref();
  });
}

function bridgeCloseCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const rec = error as { code?: unknown; closeCode?: unknown; cause?: unknown };
  if (rec.closeCode === 4001 || rec.code === 4001) return 4001;
  const cause = rec.cause;
  if (cause && typeof cause === "object") {
    const inner = cause as { code?: unknown; closeCode?: unknown };
    if (inner.closeCode === 4001 || inner.code === 4001) return 4001;
  }
  return undefined;
}

/** The command `text` starts with, if it starts like one. */
export const slashCommandName = (text: string): string | undefined => /^\/(\S+)/.exec(text)?.[1];

/** Claude Code's permission modes, as the ACP wrapper names them. */
const CLAUDE_ONLY_MODES: ReadonlySet<string> = new Set(["acceptEdits", "dontAsk", "bypassPermissions"]);
const CLAUDE_MODES: ReadonlySet<string> = new Set(["default", "plan", "auto", ...CLAUDE_ONLY_MODES]);

/** What a re-attached agent should be running; an absent field is left alone. */
export interface SavedSettings {
  model?: string;
  effort?: { configId: string; value: string };
  fast?: boolean;
}

export class AgentRuntime {
  private readonly profile: AgentAdapter;
  private readonly logger: Logger;
  private readonly permissionPolicy: PermissionPolicy;
  private readonly permissionMode?: () => PermissionPolicyMode;
  private readonly chosenMode?: () => string | undefined;
  private readonly modeOwned?: () => boolean;
  private readonly carriedMode?: CarriedModeMemory;
  /** A mode this agent was given that no prompt has carried yet. */
  private sentMode?: CarriedMode;
  private rejectedMode?: string;
  private readonly modeWrites = new SerialQueue();
  private readonly onSessionModes?: (info: SessionInfo) => void;
  private readonly onCommands?: (sessionId: string, names: string[]) => void;
  private commandNames: ReadonlySet<string> = new Set();
  private readonly mcpServers: McpServer[];
  private readonly onDead?: () => void;
  private readonly onCatalogRefresh?: (candidate?: AdapterCatalogCandidate) => void | Promise<void>;
  private readonly catalogContext?: (model: string) => AgyContextWindowSeed | undefined;
  private readonly elicitationHandler?: ElicitationHandler;
  private readonly completeElicitationHandler?: (
    notification: CompleteElicitationNotification
  ) => Promise<void>;
  private readonly cancelElicitations?: (acpSessionId: string | undefined) => Promise<void>;
  /** Bridge spawn. There is deliberately no profile.spawn fallback: local is
   * a separate bridge process and a second child owner would defeat restart
   * adoption (#575). */
  private readonly spawnFn: (
    model?: string,
    effort?: string
  ) => ReturnType<AgentAdapter["spawn"]> | Promise<ReturnType<AgentAdapter["spawn"]>>;
  private readonly catalogEffort?: CatalogEffort;
  private readonly bridgeHealth?: Partial<BridgeHealthSource>;
  private readonly isAbandonedRecoveryArm?: (sessionId: string, submissionId: string) => boolean;
  private readonly modelFallbacks?: (model: string, used?: number, effort?: string) => ModelFallbackPlan;
  private observedContextUsed?: number;
  private lastModelFallbackNotice?: string;
  private readonly pendingRecoveryNotices: string[] = [];
  private startNotice?: { message: string; sent: () => void };
  private readonly refusals?: RefusalMemory;
  private refusedEffort?: { value: string; running?: string };
  private effortNotice?: { message: string; sent: () => void };
  private refusedModel?: { value: string; running?: string };
  private modelNotice?: { message: string; sent: () => void };
  private readonly betweenTurns?: BetweenTurnsOutput;
  /** The turn this runtime is running, for whoever is waiting on it. */
  private turn?: object;
  /** Set once a turn has ended: text that then arrives with no turn goes to `betweenTurns`. */
  private turnEnded = false;
  /** A turn that timed out while its agent still works. */
  private lateTurn?: object;
  private onResumedOutput?: () => void;
  private cwdFallback?: { requested: string; used: string };
  private cwdFallbackPending = false;
  private readonly loadSessionTimeoutMs: number;
  private readonly stderrRing: string[] = [];
  private remoteStderrRetained = false;
  /** Quiet time before asking the bridge whether a remote turn is hung.
   *  Production is one minute. Tests pass a few milliseconds. */
  private readonly hangSilenceMs: number;
  private readonly claudeCredentialFacts?: () => ClaudeCredentialFacts | undefined;

  private child?: ReturnType<AgentAdapter["spawn"]>;
  private connection?: ClientSideConnection;
  private transportConnection?: ClientConnection;
  private sessionId?: string;
  private sessionInfo?: SessionInfo;
  /** Latest full config-option snapshot advertised by session/new/load/update. */
  private sessionConfigOptions: ReadonlyArray<SessionConfigOption> = [];
  /** What Fast mode (#37) actually resolved to on this session, if anything.
   *  Read by the status card so the runtime result is visible, never assumed. */
  private fastModeOutcome?: FastModeOutcome;
  private readonly fastModeAtStart?: boolean;
  /** True when the last `setConfigOption` echoed a fresh option snapshot. A
   *  read-back is only meaningful when it did. */
  private lastConfigOptionRefreshed = false;
  /** True while a `session/prompt` is awaiting a response — lets the abort path
   *  tell whether a graceful cancel actually ended the turn before escalating. */
  private promptInFlight = false;
  private retainedPromptCompletion?: Promise<void>;
  /** Saved settings a re-attached agent has not been sent yet. */
  private unsentSettings?: () => SavedSettings;
  private providerReplyGate?: ReplyGate;
  private sessionFailuresSupported = false;
  /** The bridge owns this in-flight turn's result (#467); set while it runs. */
  private delegatedTurn = false;
  private detached = false;
  private receivingSubmission?: SubmissionEvidence;
  private recoveryProgress?: () => void;
  private readonly submissionSinks = new WeakMap<SubmissionEvidence, AgentEventHandler>();
  private readonly submissionRequests = new WeakMap<object, SubmissionEvidence>();

  private async publishSubmission(evidence: SubmissionEvidence): Promise<void> {
    evidence.revision++;
    try {
      // Do not touchActivity or drain model notices: telemetry must not change
      // timeout/retry behavior. Capture the original owner; late write callbacks
      // may not publish an old receipt through a replacement turn's handler.
      await this.submissionSinks.get(evidence)?.({ kind: "submission-evidence", evidence: structuredClone(evidence) });
    } catch {
      // Evidence failure refuses only this observation, not the user's turn.
      // Never persist the original exception: it may contain provider content.
      this.logger.warn({ submissionId: evidence.id }, "submission evidence could not be recorded");
    }
  }
  /** Last meaningful runtime activity. The session router uses this only to
   * retire warm, idle processes; it is not durable conversation state. */
  private lastActivityMs = Date.now();
  /** Reject fn for the in-flight `conn.prompt()` promise while a turn runs. Lets
   *  us force that await to settle the instant the child exits or the runtime is
   *  disposed — the SDK does not reliably reject pending RPCs on an abnormal
   *  child exit, which otherwise wedges the turn (and the channel queue) forever. */
  private rejectInFlightPrompt?: (err: Error) => void;
  private promptCapabilities?: PromptCapabilities;
  private loadSessionSupported = false;
  private sessionForkSupported = false;
  private providerIdentity?: string;
  private sessionCwd?: string;
  /** Model override applied at spawn time for non-Anthropic backends where
   *  `setModel()` (ACP config option) is rejected by the adapter. Set by the
   *  session-router before calling `start()`. */
  modelOverride?: string;
  /** Effort override applied at spawn time for agents that accept reasoning
   *  effort via CLI flags (e.g. Grok `--reasoning-effort`). Set by the
   *  session-router before calling `start()`. */
  effortOverride?: string;

  private eventHandler?: AgentEventHandler;

  /**
   * Resume-replay suppression state.
   *
   * When a thread's runtime is cold and `SessionRouter` resumes it via
   * `loadSession`, the claude-agent-acp wrapper (spawned with
   * `--replay-user-messages`) re-emits the ENTIRE prior conversation
   * chronologically. Depending on the wrapper version that history arrives
   * either DURING `loadSession` (observed: replay lands inside the load call,
   * no prompt echo) or as a PREAMBLE to the first `prompt()`, terminated by the
   * current prompt echoed back as a `user_message_chunk`. Either way, left
   * ungated it streams downstream as `agent-text` and bloats the first
   * post-resume turn with stale messages (a cold handoff captured 6.6k chars of
   * old reports before the real answer; a warm one, 214).
   *
   * These fields gate that history out. They are ONLY armed on the cold-resume
   * path, so warm turns (the overwhelming common case) are untouched: with
   * `justResumed`/`suppressResumeReplay`/`loadReplayInProgress` all false the
   * suppression block at the top of `handleSessionUpdateInner` is skipped
   * entirely.
   */
  /** True from a successful `loadSession()` until the first following `prompt()`. */
  private justResumed = false;
  /** True only while the `conn.loadSession()` await runs — the window in which
   *  some wrapper versions replay history at load time. */
  private loadReplayInProgress = false;
  /** Sticky within one resume: replayed content was seen DURING `loadSession`
   *  (wrapper replays at load time), so the first `prompt()` is fully live and
   *  must NOT be gated. */
  private replayLoadedDuringLoad = false;
  /** True while gating the resume-replay preamble of the first post-resume
   *  prompt. Cleared once the live turn is reached / the prompt completes. */
  private suppressResumeReplay = false;
  /** Within a suppressed first prompt, whether the CURRENT segment (the run of
   *  updates since the last `user_message_chunk`) is the live turn. Starts true
   *  so a stream that never replays a user message (no echo) is emitted, not
   *  eaten; a replayed prior user message flips it false until the current
   *  prompt's echo flips it back true. Agent content seen while this is true but
   *  BEFORE any user echo is held in `resumePreEchoBuffer` rather than emitted
   *  directly — it can't be classified live-vs-replay until we know whether a
   *  boundary echo follows. */
  private resumeLiveSegment = false;
  /** Trimmed text of the in-flight first-post-resume prompt, matched against the
   *  echoed `user_message_chunk` to locate the live-turn boundary. */
  private resumePromptText?: string;
  /** Situation-bearing continuation. Set before a retry that continues. */
  private continuationText = CONTINUE_PROMPT;
  /** Accumulates echoed user-message text while suppressing so a boundary split
   *  across chunks still matches the sent prompt. */
  private resumeEchoBuffer = "";
  /** True once ANY `user_message_chunk` has been seen during the suppressed first
   *  prompt. Its arrival proves the stream is a replay preamble, so leading agent
   *  content (held in `resumePreEchoBuffer`) is stale history to drop. If it stays
   *  false through the whole prompt, no boundary ever came — the fail-safe: flush
   *  the held content so a genuinely un-echoed live turn is never eaten. */
  private resumeSawUserEcho = false;
  /** Suppressible updates (agent text/thought/tool) seen while `resumeLiveSegment`
   *  is still true but no `user_message_chunk` has arrived yet — i.e. leading
   *  content whose live-vs-replay status is not yet decidable. Dropped once a
   *  user echo confirms a replay; flushed if the prompt ends with no echo. */
  private resumePreEchoBuffer: SessionUpdate[] = [];

  /**
   * Serializes session-update processing. The ACP SDK's read loop dispatches
   * notifications concurrently (it calls processMessage without awaiting it),
   * so a later chunk's handler can run while an earlier one is parked on an
   * await and mutate shared state (e.g. the orchestrator's streamed-text
   * buffer) out of order. Funnelling every update through this queue restores
   * strict arrival order end-to-end.
   */
  private readonly sessionUpdates = new SerialQueue();
  private recoveryAbort?: AbortController;

  constructor(opts: {
    profile: AgentAdapter;
    fastModeAtStart?: boolean;
    logger: Logger;
    permissionPolicy?: PermissionPolicy;
    permissionMode?: () => PermissionPolicyMode;
    /** The thread's `/seam config mode` pick, if it has one. */
    chosenMode?: () => string | undefined;
    modeOwned?: () => boolean;
    carriedMode?: CarriedModeMemory;
    onSessionModes?: (info: SessionInfo) => void;
    onCommands?: (sessionId: string, names: string[]) => void;
    mcpServers?: McpServer[];
    /** Model-specific transport declaration from the pinned catalog generation. */
    effortDescriptor?: CatalogEffort;
    refusals?: RefusalMemory;
    /** Bridge child owner; absent only in narrow test/embedding shims. */
    bridgeHealth?: Partial<BridgeHealthSource>;
    isAbandonedRecoveryArm?: (sessionId: string, submissionId: string) => boolean;
    /** Upstream precomputation, called before trying a model, never on failure. */
    modelFallbacks?: (model: string, used?: number, effort?: string) => ModelFallbackPlan;
    elicitationHandler?: ElicitationHandler;
    completeElicitationHandler?: (
      notification: CompleteElicitationNotification
    ) => Promise<void>;
    cancelElicitations?: (acpSessionId: string | undefined) => Promise<void>;
    /** Called when the agent process exits after a successful initialize. */
    onDead?: () => void;
    /** Refresh this runtime's exact host binding after adapter-owned metadata changes. */
    onCatalogRefresh?: (candidate?: AdapterCatalogCandidate) => void | Promise<void>;
    catalogContext?: (model: string) => AgyContextWindowSeed | undefined;
    betweenTurns?: BetweenTurnsOutput;
    /** Spawn through the process that owns the child (a bridge in production). */
    spawnFn: (
      model?: string,
      effort?: string
    ) => ReturnType<AgentAdapter["spawn"]> | Promise<ReturnType<AgentAdapter["spawn"]>>;
    /** Test/embedding override. Production uses SESSION_LOAD_TIMEOUT_MS. */
    loadSessionTimeoutMs?: number;
    /** Test override. Production waits HANG_SILENCE_MS before probing. */
    hangSilenceMs?: number;
    /**
     * Claude refresh-token expiry for a re-auth decision. Production omits
     * this and reads the local store. `undefined` means the store was not
     * consulted. A thrown read is unreadable, not expired.
     */
    claudeCredentialFacts?: () => ClaudeCredentialFacts | undefined;
  }) {
    this.profile = opts.profile;
    this.fastModeAtStart = opts.profile.fastMode && opts.profile.fastMode.applicationMode !== "live"
      ? opts.fastModeAtStart : undefined;
    this.permissionMode = opts.permissionMode;
    this.chosenMode = opts.chosenMode;
    this.modeOwned = opts.modeOwned;
    this.carriedMode = opts.carriedMode;
    this.refusals = opts.refusals;
    this.onSessionModes = opts.onSessionModes;
    this.onCommands = opts.onCommands;
    this.logger = opts.logger.child({ agent: opts.profile.id });
    this.mcpServers = opts.mcpServers ?? [];
    this.catalogEffort = opts.effortDescriptor;
    this.bridgeHealth = opts.bridgeHealth;
    this.isAbandonedRecoveryArm = opts.isAbandonedRecoveryArm;
    this.modelFallbacks = opts.modelFallbacks;
    this.loadSessionTimeoutMs = opts.loadSessionTimeoutMs ?? SESSION_LOAD_TIMEOUT_MS;
    this.hangSilenceMs = opts.hangSilenceMs ?? HANG_SILENCE_MS;
    this.claudeCredentialFacts = opts.claudeCredentialFacts;
    this.onDead = opts.onDead;
    this.onCatalogRefresh = opts.onCatalogRefresh;
    this.catalogContext = opts.catalogContext;
    this.betweenTurns = opts.betweenTurns;
    this.spawnFn = opts.spawnFn;
    this.elicitationHandler = opts.elicitationHandler;
    this.completeElicitationHandler = opts.completeElicitationHandler;
    this.cancelElicitations = opts.cancelElicitations;
    this.permissionPolicy =
      opts.permissionPolicy ??
      (async (req) => {
        // Default: pick the first "allow_..." option, or the first option.
        const allow =
          req.options.find((o) => o.kind?.startsWith("allow_")) ??
          req.options[0];
        if (!allow) {
          return {
            outcome: { outcome: "cancelled" },
          };
        }
        return {
          outcome: { outcome: "selected", optionId: allow.optionId },
        };
      });
  }

  onEvent(handler: AgentEventHandler, onResumedOutput?: () => void): void {
    this.eventHandler = handler;
    // Told of output that went to `betweenTurns` instead of this handler.
    this.onResumedOutput = onResumedOutput;
  }

  /** Reattach the application side while the bridge retains prompt ownership. */
  attachRecovery(child: ReturnType<AgentAdapter["spawn"]>, sessionId: string,
    modes?: Pick<SessionInfo, "availableModes" | "currentModeId">, lastActivityAtMs?: number,
    retained?: { busy: boolean; timedOut?: boolean }, promptCapabilities?: PromptCapabilities,
    commandNames?: readonly string[]): void {
    if (this.connection || this.child) throw new Error("runtime is already attached");
    this.commandNames = new Set(commandNames);
    this.child = child;
    this.sessionId = sessionId;
    this.promptCapabilities = promptCapabilities;
    this.sessionInfo = { sessionId, availableModels: [], availableModes: [], ...modes };
    this.promptInFlight = retained?.busy ?? true;
    this.delegatedTurn = retained === undefined;
    this.betweenTurns?.turnStarted(sessionId);
    if (!retained) this.turn = {};
    else {
      this.turnEnded = true;
      if (retained.busy || retained.timedOut) this.lateTurn = {};
    }
    const retainedTurn = this.lateTurn;
    if (retained?.busy) {
      this.retainedPromptCompletion = new Promise<void>(resolve => {
        const finish = () => {
          this.promptInFlight = false;
          this.retainedPromptCompletion = undefined;
          // Queued behind what that turn already sent.
          void this.sessionUpdates.run(() => this.settleTurn(retainedTurn!));
          child.removeListener("remoteSession", settled);
          child.removeListener("exit", finish);
          resolve();
        };
        const settled = (session: { acpSessionId: string; busy: boolean }) => {
          if (session.acpSessionId === sessionId && !session.busy) finish();
        };
        child.on("remoteSession", settled);
        child.once("exit", finish);
      });
    }
    if (lastActivityAtMs !== undefined && Number.isFinite(lastActivityAtMs)) this.lastActivityMs = lastActivityAtMs;

    Object.assign(child, { remoteRung1Recovery: true });
    this.connectClient(child, true, true);
    this.rememberLegacyMode();
    // A retained Claude session can be in Auto, including mid-turn. Not awaited: the prompt path retries.
    if (this.profile.harness === "claude") void this.applyPermissionMode();
  }

  /** A save made while the bridge was away may never have reached this agent. */
  sendBeforeNextPrompt(settings: () => SavedSettings): void {
    this.unsentSettings = settings;
  }

  /** A person stopped this turn: its kill waits for an absent bridge. */
  holdKill(): void {
    (this.child as { holdKill?: () => void } | undefined)?.holdKill?.();
  }

  /** The caller is done with this turn: what the agent writes next is its own. */
  endTurn(): void {
    this.turn = undefined;
    this.turnEnded = true;
  }

  /** The caller gave up on a turn the agent is still working on. */
  abandonTurn(): void {
    this.lateTurn = this.turn ?? this.lateTurn;
    this.endTurn();
  }

  private settleTurn(turn: object): void {
    if (this.lateTurn === turn) {
      this.lateTurn = undefined;
      void this.betweenTurns?.end();
    }
    if (this.turn === turn) this.endTurn();
  }

  /** Release a completed adopted prompt without sending cancel or killing twice. */
  releaseRecovery(retainChild = false): void {
    this.endTurn();
    this.promptInFlight = false;
    this.delegatedTurn = false;
    if (retainChild) return;
    this.transportConnection?.close();
    this.transportConnection = undefined;
    this.connection = undefined;
    this.sessionId = undefined;
    this.child = undefined;
  }

  private processExitError(
    child: ReturnType<AgentAdapter["spawn"]>,
    code: number | null,
    signal: NodeJS.Signals | null,
    phase: "before initialize" | "mid-turn",
  ): Error {
    const remoteExit = (child as { remoteExit?: RemoteExitEvidence }).remoteExit;
    if (remoteExit?.hostOom) {
      const scope = remoteExit.hostOom.scope === "unknown" ? "" : ` (${remoteExit.hostOom.scope})`;
      const error = new Error(
        `remote agent process tree was killed by memory exhaustion on host '${remoteExit.bridgeId}'${scope}; `
        + `kernel killed pid ${remoteExit.hostOom.killedPid}, supervisor exited (code=${code}, signal=${signal})`
      );
      attachErrorClassification(error, {
        errorKind: "host_oom",
        agentId: this.profile.id,
        exitCode: code,
        signal,
        sourceKind: "kernel_oom",
        details: `bridge '${remoteExit.bridgeId}' matched kernel OOM evidence to this slot's process tree`,
      });
      return error;
    }
    if (remoteExit) {
      if (remoteExit.stderrTail && !this.remoteStderrRetained) {
        this.remoteStderrRetained = true;
        this.stderrRing.push(...remoteExit.stderrTail.split("\n").filter(Boolean));
      }
      // A remote code=1/signal=null describes the ACP supervisor, not
      // necessarily the descendant that failed (#516). When the bridge says
      // why, that reason is the cause; without one, say only what is known.
      const context =
        `remote agent supervisor exited ${phase} on host '${remoteExit.bridgeId}' `
        + `(code=${code}, signal=${signal})`;
      // Keep the child diagnostic ahead of context in bounded status text.
      const reason = remoteExit.reason ?? this.stderrRing.join("\n").trim().split("\n").at(-1);
      const error = new Error(
        reason ? `${reason}; ${context}` : `${context}; the bridge reported no reason`
      );
      attachErrorClassification(error, {
        errorKind: "agent_exit",
        agentId: this.profile.id,
        exitCode: code,
        signal,
        sourceKind: "remote_supervisor_exit",
        details: remoteExit.reason
          ?? `bridge '${remoteExit.bridgeId}' observed the supervisor exit; descendant cause was not proven`,
      });
      return error;
    }
    return new Error(`agent process exited ${phase} (code=${code}, signal=${signal})`);
  }

  private connectClient(
    child: ReturnType<AgentAdapter["spawn"]>,
    observeWrites: boolean,
    adopted = false,
  ): ClientSideConnection {
    child.on("exit", (code, signal) => {
      // 130 = SIGINT, 143 = SIGTERM, etc. Surface the agent's own stderr tail on
      // any abnormal exit so we can tell a self-interrupt/timeout from a crash.
      const abnormal = (code !== 0 && code !== null) || signal != null;
      const stderrTail = this.stderrRing.slice(-40).join("\n").slice(-4000);
      this.logger.warn(
        { code, signal, ...(abnormal && stderrTail ? { stderrTail } : {}) },
        abnormal ? "agent process exited abnormally" : "agent process exited"
      );
      // Reject any in-flight prompt FIRST so a turn awaiting it unblocks
      // immediately. Without this, an abnormal child exit leaves the
      // orchestrator's `await prompt()` pending forever (the SDK doesn't
      // reliably reject pending RPCs on a hard exit): the runtime gets evicted
      // but the channel queue wedges — card stuck "working", activeTurns never
      // decrements, no new turn starts, and `/seam cancel` reports "no active
      // turn" (the runtime is already gone). Previously only a restart cleared it.
      this.rejectInFlightPrompt?.(this.processExitError(child, code, signal, "mid-turn"));
      // If initialize already completed, notify the router so it can evict
      // this runtime and attempt session/load on the next incoming message.
      if (this.connection !== undefined) {
        this.onDead?.();
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const line = chunk.trimEnd();
      if (line) {
        this.logger.debug({ stderr: line }, "agent stderr");
        this.stderrRing.push(line);
        if (this.stderrRing.length > 100) this.stderrRing.splice(0, this.stderrRing.length - 100);
      }
    });

    const writable = Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>;
    const readable = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
    const raw = ndJsonStream(writable, readable);
    const wire = adopted ? adoptedAcpStream(raw) : raw;
    const stream = observeWrites ? observePromptWrites(wire, params => {
      const evidence = this.submissionRequests.get(params);
      if (!evidence) return undefined;
      return async phase => {
        evidence.phase = phase;
        if (phase === "local_write_started") evidence.localWriteStartedUtc = new Date().toISOString();
        else evidence.localWriteCompletedUtc = new Date().toISOString();
        await this.publishSubmission(evidence);
      };
    }) : wire;
    const app = client()
      .onNotification("_claude/sdkMessage", (params: unknown) => params, async ({ params }) => {
        const evidence = this.receivingSubmission;
        if (evidence && this.profile.submissionSignals === "claude_sdk"
          && observeClaudeSubmission(evidence, params)) await this.publishSubmission(evidence);
      })
      .onRequest(methods.client.session.requestPermission, ({ params, requestId, signal }) =>
        this.permissionPolicy(params, { requestId, signal })
      )
      .onNotification(methods.client.session.update, async ({ params }) => {
        await this.handleSessionUpdate(params.update, params.sessionId);
      })
      .onNotification("_x.ai/session/update", (params: unknown) => params, async ({ params }) => {
        await this.handleGrokSessionUpdate(params);
      })
      .onRequest(methods.client.elicitation.create, async ({ params, requestId, signal }) => {
        if (!this.elicitationHandler) return { action: "decline" };
        const context: ElicitationRequestContext = { requestId, signal, isDetached: () => this.detached };
        return this.elicitationHandler(params, context);
      })
      .onNotification(methods.client.elicitation.complete, async ({ params }) => {
        await this.completeElicitationHandler?.(params);
      });
    this.transportConnection = app.connect(stream);
    const agent = this.transportConnection.agent;
    const connection = {
      initialize: (params: Parameters<ClientSideConnection["initialize"]>[0]) =>
        agent.request(methods.agent.initialize, params),
      newSession: (params: Parameters<ClientSideConnection["newSession"]>[0]) =>
        agent.request(methods.agent.session.new, params),
      loadSession: (params: Parameters<ClientSideConnection["loadSession"]>[0]) =>
        agent.request(methods.agent.session.load, params),
      prompt: (params: Parameters<ClientSideConnection["prompt"]>[0]) =>
        agent.request(methods.agent.session.prompt, params),
      setSessionMode: (params: Parameters<ClientSideConnection["setSessionMode"]>[0]) =>
        agent.request(methods.agent.session.setMode, params),
      setSessionConfigOption: (
        params: Parameters<ClientSideConnection["setSessionConfigOption"]>[0]
      ) => agent.request(methods.agent.session.setConfigOption, params),
      cancel: (params: Parameters<ClientSideConnection["cancel"]>[0]) =>
        agent.notify(methods.agent.session.cancel, params),
      request: <T = unknown>(method: string, params?: unknown) =>
        agent.request<T>(method, params),
    } as unknown as ClientSideConnection;
    this.connection = connection;
    return connection;
  }

  /** Start the agent process and complete ACP `initialize`. */
  async start(): Promise<void> {
    return this.withClassifiedErrors("start", () => this.startUnclassified());
  }

  private async startUnclassified(): Promise<void> {
    if (this.connection) return;
    const child = await this.spawnFn(this.modelOverride, this.effortOverride);
    this.child = child;
    const cwdFallback = (child as { cwdFallback?: unknown }).cwdFallback;
    if (cwdFallback && typeof cwdFallback === "object"
      && typeof (cwdFallback as { requested?: unknown }).requested === "string"
      && typeof (cwdFallback as { used?: unknown }).used === "string") {
      this.cwdFallback = cwdFallback as { requested: string; used: string };
      this.cwdFallbackPending = true;
    } else {
      const hostNotice = (child as { hostNotice?: unknown }).hostNotice;
      if (typeof hostNotice === "string") this.pendingRecoveryNotices.push(hostNotice);
    }

    // Capture spawn errors (ENOENT, EACCES, etc.) so they surface as a
    // rejected start() promise instead of letting the ACP handshake hang
    // indefinitely on a stdout that will never produce data.
    // Ring buffer of the agent's recent stderr so an abnormal exit can report
    // WHY it died (agent stderr is otherwise debug-only, dropped at info level).
    // Bounded to the last ~100 lines.
    const stderrRing = this.stderrRing;
    // `this.connection` is assigned synchronously below, before any exit can
    // be observed, so it cannot tell "initialize not done yet" (#610).
    let initialized = false;

    let spawnError: Error | undefined;
    const errorWaiter = new Promise<never>((_resolve, reject) => {
      child.once("error", (err: NodeJS.ErrnoException) => {
        spawnError = err;
        const hint =
          err.code === "ENOENT"
            ? ` (binary not found on PATH; did you 'npm i -g' the agent's CLI?)`
            : "";
        reject(new Error(`agent spawn failed: ${err.message}${hint}`));
      });
      child.once("exit", (code, signal) => {
        if (!spawnError && !initialized) {
          // Process died before initialize completed.
          reject(this.processExitError(child, code, signal, "before initialize"));
        }
      });
    });

    const connection = this.connectClient(child, true);

    // A hang produces no exit, so the timeout wins; attach the stderr we hold
    // rather than guess at a cause (#602, #610).
    const initResult = await Promise.race([
      connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: ACP_CLIENT_CAPABILITIES,
      }),
      errorWaiter,
      withTimeout(
        START_TIMEOUT_MS,
        `ACP initialize timed out after ${START_TIMEOUT_MS / 1000}s: ` +
          `agent '${this.profile.id}' neither answered nor exited`
      ),
    ]).catch((error: unknown) => {
      const enriched = withRetainedStderr(error, stderrRing);
      if (enriched !== error) {
        this.logger.warn(
          { agentId: this.profile.id },
          "agent start failed; retained stderr attached to the error",
        );
      }
      throw enriched;
    });
    initialized = true;
    this.sessionFailuresSupported = supportsSessionFailures(initResult);
    this.promptCapabilities =
      initResult.agentCapabilities?.promptCapabilities ?? undefined;
    this.loadSessionSupported = initResult.agentCapabilities?.loadSession === true;
    this.sessionForkSupported = !!(initResult.agentCapabilities as { sessionCapabilities?: { fork?: unknown } } | undefined)
      ?.sessionCapabilities?.fork;
    this.providerIdentity = JSON.stringify(initResult.agentInfo ?? null);
    this.logger.debug(
      { promptCapabilities: this.promptCapabilities },
      "acp initialized"
    );
  }

  /** Capabilities advertised by the agent during `initialize`. */
  getPromptCapabilities(): PromptCapabilities | undefined {
    return this.promptCapabilities;
  }

  supportsSessionLoad(): boolean { return this.loadSessionSupported; }

  supportsSessionFork(): boolean { return this.sessionForkSupported; }

  private cwdForHost(requested: string): string {
    return this.cwdFallback?.requested === requested ? this.cwdFallback.used : requested;
  }

  /** Copy a session's conversation into a new session; returns the new id. */
  async forkSession(opts: { sessionId: string; cwd: string }): Promise<string> {
    const conn = this.requireConnection() as unknown as {
      request<T>(method: string, params: unknown): Promise<T>;
    };
    const cwd = this.cwdForHost(opts.cwd);
    const result = await conn.request<{ sessionId?: unknown }>("session/fork", {
      sessionId: opts.sessionId,
      cwd,
      mcpServers: this.profile.mcpServersAtSpawn ? [] : this.mcpServers,
    });
    if (typeof result?.sessionId !== "string" || !result.sessionId) throw new Error("session/fork returned no session id");
    return result.sessionId;
  }

  /** Local transport process identity only; never an environment/process dump. */
  getProcessId(): number | undefined { return this.child?.pid; }

  /** Mux slot when this runtime was spawned over a bridge; unset locally. */
  getSlot(): number | undefined {
    const slot = (this.child as { slot?: unknown } | undefined)?.slot;
    return typeof slot === "number" ? slot : undefined;
  }
  getProviderIdentity(): string | undefined { return this.providerIdentity; }

  /** Send an arbitrary ACP JSON-RPC method on the live connection (e.g. grok
   *  `_x.ai/billing`). The session need not exist — initialize is enough. */
  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    return this.requireConnection().request<T>(method, params);
  }

  /** Create a new ACP session in `cwd`. */
  async newSession(opts: NewSessionOptions): Promise<SessionInfo> {
    return this.withClassifiedErrors("session/new", () => this.newSessionUnclassified(opts));
  }

  private async newSessionUnclassified(opts: NewSessionOptions): Promise<SessionInfo> {
    // Fresh session: no history to replay, so never gate. (A prior failed
    // loadSession may have toggled the load flags without setting justResumed;
    // reset defensively so a fresh session can't inherit stale resume state.)
    this.justResumed = false;
    this.replayLoadedDuringLoad = false;
    this.suppressResumeReplay = false;
    const conn = this.requireConnection();
    const meta: Record<string, unknown> = {
      ...(this.profile.newSessionMeta?.(opts.model, opts.effort) ?? {}),
      ...(opts.meta ?? {}),
    };
    const cwd = this.cwdForHost(opts.cwd);

    const result = await Promise.race([
      conn.newSession({
        cwd,
        mcpServers: this.profile.mcpServersAtSpawn ? [] : this.mcpServers,
        ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
      }),
      withTimeout<never>(
        NEW_SESSION_TIMEOUT_MS,
        `ACP session/new timed out after ${NEW_SESSION_TIMEOUT_MS / 1000}s ` +
          `(agent '${this.profile.id}' did not create a session — check auth and cwd)`
      ),
    ]);

    this.sessionCwd = cwd;
    this.sessionId = result.sessionId;
    this.sessionConfigOptions = result.configOptions ?? [];
    this.sessionInfo = this.buildSessionInfo(result);
    await this.applyPermissionMode();

    // Apply model override after session creation if requested and supported.
    const wantedModel = opts.model ?? this.profile.defaultModel;
    // Do NOT require `currentModelId` here: some ACP agents' session/new (and
    // loadSession) returns no `models`, so currentModelId is undefined — gating
    // on it would skip set_model entirely and leave the agent on its own built-in
    // default. `wantedModel !== undefined` is true, so we (re)apply; if it
    // already matches the reported current model we still skip the redundant call.
    if (wantedModel && wantedModel !== this.sessionInfo.currentModelId) {
      const isExplicit = opts.model !== undefined;
      const isAvailable = this.sessionInfo.availableModels.some((m) => m.modelId === wantedModel);
      if (isExplicit || isAvailable) {
        try {
          await this.setModel(wantedModel, { allowFallback: !opts.strictModel && !opts.acquisitionModelFallback, effort: opts.effort });
        } catch (err) {
          if (opts.acquisitionModelFallback && readErrorClassification(err)?.errorKind === "model_not_found") throw err;
          if (opts.strictModel) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(`failed to set initial model "${wantedModel}" for agent "${this.profile.id}": ${detail}`);
          }
          this.logger.warn({ err, wantedModel }, "failed to set initial model");
          this.queueRejectedModelNotice(wantedModel, err);
        }
      }
    }

    // Apply reasoning effort for agents that take it as a config option (Copilot).
    await this.applyConfigOptionEffort(opts.effort, opts.reportRefusedEffort);

    // #37: Fast mode is a session-start dimension — this is the ONLY place it
    // is applied, and only against the options this fresh session advertised.
    await this.applyFastMode(opts.fastMode);

    return this.sessionInfo;
  }

  /** Resume an existing ACP session. */
  async loadSession(opts: {
    acquisitionModelFallback?: boolean;
    sessionId: string;
    cwd: string;
    model?: string;
    effort?: string;
    /**
     * The thread's PERSISTED Fast request (#37). Never applied on resume — it
     * is only used to report a divergence between what the thread asked for and
     * what the resumed session is actually serving.
     */
    fastMode?: boolean;
    /** Isolated ingest: fail the load instead of warning on setModel. */
    strictModel?: boolean;
    reportRefusedEffort?: boolean;
  }): Promise<SessionInfo> {
    return this.withClassifiedErrors("session/load", () => this.loadSessionUnclassified(opts))
      .catch(error => {
        const retained = withRetainedStderr(error, this.stderrRing);
        throw this.reauthPark(retained, undefined) ?? retained;
      });
  }

  /** Recognizes a "not found" load answer about the session being loaded.
   *
   * Copilot names it in the message, which is enough. Claude's wrapper says
   * "Resource not found" for a missing conversation and also when Claude exits
   * cleanly while starting (#1308); `session/status` looks for the transcript on
   * the agent's host, so there only its answer counts. */
  private async checkMissingSession(error: unknown, sessionId: string): Promise<void> {
    const { code, message } = error as { code?: unknown; message?: string };
    if (code !== -32002) return;
    if (message === `Resource not found: Session ${sessionId} not found`) {
      attachErrorClassification(error as object,
        classified(this.profile.id, "session_gone", { details: message }));
      return;
    }
    if (errorData(error)?.sessionId !== sessionId && message !== `Resource not found: ${sessionId}`) return;
    let missing = false;
    try {
      await Promise.race([
        this.requireConnection().request("session/status", { sessionId }),
        withTimeout(15_000, "session/status timed out"),
      ]);
    } catch (statusError) {
      const status = (statusError as { code?: unknown }).code;
      // No such method: this agent can't confirm, so its own classifier decides.
      if (status === -32601) return;
      missing = status === -32002;
      if (!missing) this.logger.warn({ err: statusError, sessionId }, "session/status failed; keeping the saved session");
    }
    attachErrorClassification(error as object, missing
      ? classified(this.profile.id, "session_gone", { details: message, sourceKind: "session_status" })
      : classified(this.profile.id, "unclassified",
        { details: "session/status did not report the saved session missing", sourceKind: "session_kept" }));
  }

  private async loadSessionUnclassified(opts: Parameters<AgentRuntime["loadSession"]>[0]): Promise<SessionInfo> {
    const conn = this.requireConnection();
    const meta: Record<string, unknown> = {
      ...(this.profile.newSessionMeta?.(opts.model, opts.effort) ?? {}),
    };
    const cwd = this.cwdForHost(opts.cwd);
    // Bracket the load call: any history the wrapper replays arrives while this
    // await runs. `handleSessionUpdateInner` drops replayed content in that
    // window and records `replayLoadedDuringLoad` so the first prompt below can
    // tell whether it still needs to gate its own preamble.
    this.loadReplayInProgress = true;
    this.replayLoadedDuringLoad = false;
    let result: import("@agentclientprotocol/sdk").LoadSessionResponse;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        result = await Promise.race([
          conn.loadSession({
            sessionId: opts.sessionId,
            cwd,
            mcpServers: this.profile.mcpServersAtSpawn ? [] : this.mcpServers,
            ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
          }),
          new Promise<never>((_resolve, reject) => {
            // #307: this deadline refuses only the current session resume;
            // deleting it lets paginated history hold a worker slot forever.
            timer = setTimeout(
              () => reject(new SessionLoadTimeoutError(this.loadSessionTimeoutMs, this.profile.id)),
              this.loadSessionTimeoutMs
            );
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (error) {
      await this.checkMissingSession(error, opts.sessionId);
      if (cwd !== opts.cwd && readErrorClassification(error)?.sourceKind === "session_cwd") {
        // The host lacks the folder, so this load ran in a substitute and says
        // nothing about the conversation. It loads again once the folder is back.
        const details = `\`${opts.cwd}\` isn't on this host right now`;
        const refusal = new Error(details, { cause: error });
        attachErrorClassification(refusal, classified(this.profile.id, "invalid_request", { details }));
        throw refusal;
      }
      throw error;
    } finally {
      this.loadReplayInProgress = false;
    }
    const freshProcess = this.sessionId === undefined;
    this.sessionCwd = cwd;
    this.sessionId = opts.sessionId;
    this.sessionConfigOptions = result.configOptions ?? [];
    this.sessionInfo = {
      sessionId: opts.sessionId,
      availableModels: this.toAvailableModels(result.configOptions),
      currentModelId: this.toCurrentModelId(result.configOptions),
      availableModes: this.toAvailableModes(result.modes),
      currentModeId: this.toCurrentModeId(result.modes),
    };
    this.rememberLegacyMode();
    await this.modeWrites.run(() => this.applyMode(undefined, freshProcess));

    // Re-apply model preference on resume — Claude Code sessions don't persist
    // the model choice across subprocess restarts, so it would otherwise revert
    // to whatever is in settings.json (typically the default model, not the
    // per-session override the user selected).
    const wantedModel = opts.model ?? this.profile.defaultModel;
    // Forward explicit model choices even when ACP omits the current model.
    if (wantedModel && wantedModel !== this.sessionInfo.currentModelId) {
      const isExplicit = opts.model !== undefined;
      const isAvailable = this.sessionInfo.availableModels.some((m) => m.modelId === wantedModel);
      if (isExplicit || isAvailable) {
        try {
          await this.setModel(wantedModel, { allowFallback: !opts.strictModel && !opts.acquisitionModelFallback, effort: opts.effort });
        } catch (err) {
          if (opts.acquisitionModelFallback && readErrorClassification(err)?.errorKind === "model_not_found") throw err;
          if (opts.strictModel) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(
              `failed to re-apply model "${wantedModel}" for agent "${this.profile.id}" on session load: ${detail}`
            );
          }
          this.logger.warn({ err, wantedModel }, "failed to re-apply model on session load");
          this.queueRejectedModelNotice(wantedModel, err);
        }
      }
    }

    // Reapply effort because session settings can be lost on subprocess restart.
    await this.applyConfigOptionEffort(opts.effort, opts.reportRefusedEffort);

    // Claude resumes observe only; live descriptors can restore the saved flag.
    if (this.profile.fastMode?.applicationMode === "live") await this.applyFastMode(opts.fastMode);
    else this.observeFastMode(opts.fastMode === true);

    // Mark the resume so the NEXT prompt gates its replay preamble (see the
    // resume-replay fields). Scoped to exactly the first following prompt.
    this.justResumed = true;

    return this.sessionInfo;
  }

  getSessionInfo(): SessionInfo | undefined {
    return this.sessionInfo;
  }

  /** Live values for one ACP select option, including model-dependent effort. */
  getConfigSelectValues(configId: string): ReadonlyArray<string> {
    const option = this.sessionConfigOptions.find((candidate) => candidate.id === configId);
    if (option?.type === "boolean") return ["off", "on"];
    if (!option || option.type !== "select") return [];
    return flattenConfigSelectOptions(option.options).map((candidate) => candidate.value);
  }

  private async armRemoteRecovery(
    send: BridgeHealthSource["sendCmd"], slot: number, acpSessionId: string, submissionId: string
  ): Promise<unknown> {
    const arm = () => send("armRung1Recovery", {
      slot, submissionId, acpSessionId, continuation: CONTINUE_PROMPT,
    });
    try {
      return await arm();
    } catch (error) {
      if (errorMessage(error) !== "rung-1 recovery already owns this slot submission") throw error;
      try {
        const listed = await send("listSlots", {}) as { health?: BridgeSlotHealth[] } | undefined;
        const owner = listed?.health?.find(row => row.slot === slot && row.alive)?.recovery;
        if (!isRemoteRecoverySnapshot(owner) || owner.phase !== "armed"
          || owner.acpSessionId !== acpSessionId) throw error;
        // An arm of ours whose reply was lost. Nothing has been sent on it.
        if (owner.submissionId === submissionId) return owner;
        const isAbandoned = this.isAbandonedRecoveryArm;
        if (!isAbandoned?.(acpSessionId, owner.submissionId)) throw error;
        // The child also refuses disarm if it observed any input.
        const result = await send("disarmRung1Recovery", { slot, submissionId: owner.submissionId });
        if (result?.disarmed !== true) throw error;
        this.logger.info({ slot, submissionId: owner.submissionId }, "released abandoned pre-submit recovery arm");
      } catch (recoveryError) {
        if (recoveryError instanceof BridgeUnreachableError) throw recoveryError;
        if (recoveryError !== error) {
          this.logger.warn({ err: recoveryError, slot }, "abandoned pre-submit recovery could not be confirmed");
        }
        throw error;
      }
      return arm();
    }
  }

  private abortRecovery(errorKind: "cancelled" | "connection_closed", message: string): void {
    const error = new Error(message);
    attachErrorClassification(error, { agentId: this.profile.id, errorKind, details: message });
    this.recoveryAbort?.abort(error);
  }

  /** Resolves only if the slot's owner proves this prompt never reached it. */
  private async promptNeverReceived(
    send: BridgeHealthSource["sendCmd"], child: NonNullable<AgentRuntime["child"]>,
    { slot, submissionId, acpSessionId }: RemoteRecoveryDelegation, signal: AbortSignal,
  ): Promise<"never-received"> {
    try {
      // Only a lost socket puts the write in doubt. After it, commands arrive behind anything that did.
      await once(child, "bridgeLost", { signal });
      let reported: string | undefined;
      for (;;) {
        await delay(1_000, undefined, { signal });
        try {
          const reply = await send("reconcileRung1Recovery", { slot, submissionId, acpSessionId }) as { state?: string };
          const listed = await send("listSlots", {}) as { health?: BridgeSlotHealth[] };
          const recovery = listed.health?.find(row => row.slot === slot)?.recovery;
          if (recovery?.submissionId === submissionId && recovery.phase !== "armed") {
            if (recovery.terminalReason === "prompt_not_received") return "never-received";
            break;
          }
          if (reply.state === "missing" || (recovery && recovery.submissionId !== submissionId)) break;
        } catch (error) {
          // A timeout or an error reply is no answer, so ask again. A slot that is gone ends the turn itself.
          if (!(error instanceof BridgeUnreachableError) && errorMessage(error) !== reported) {
            reported = errorMessage(error);
            this.logger.warn({ err: error, slot }, "could not check whether the agent got this prompt; asking again");
          }
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        this.logger.warn({ err: error, slot }, "could not confirm the agent got this prompt; waiting for its reply");
      }
    }
    return new Promise<never>(() => {});
  }

  /** A refused arm is not worth repeating once the slot's process has exited (#1480). */
  private async throwIfAgentGone(send: BridgeHealthSource["sendCmd"], slot: number, refusal: unknown): Promise<void> {
    const code = (refusal as { code?: unknown } | null)?.code;
    if (code !== "slot_not_alive" && code !== "slot_not_found") return;
    let listed: { health?: BridgeSlotHealth[] } | undefined;
    try {
      listed = await send("listSlots", {}) as { health?: BridgeSlotHealth[] } | undefined;
    } catch (error) {
      if (error instanceof BridgeUnreachableError) throw error;
      this.logger.warn({ err: error, slot }, "could not check whether the refused slot is still alive");
      return;
    }
    if (!listed?.health) return;
    // `alive: false` without an exit record can be a process that could not be identified just now.
    const row = listed.health.find(row => row.slot === slot);
    if (row && (row.alive !== false || (row.exitCode === undefined && row.signal === undefined))) return;
    try { this.child?.kill(); } catch { /* already gone */ }
    // The exit may not have been reported, so evict here too.
    this.onDead?.();
    const error = new Error(`the agent process exited before this message was sent (${errorMessage(refusal)})`,
      { cause: refusal });
    attachErrorClassification(error, { agentId: this.profile.id, errorKind: "agent_exit", details: error.message });
    throw error;
  }

  private async armUnsentRecovery(
    send: BridgeHealthSource["sendCmd"], slot: number, sid: string,
    evidence: SubmissionEvidence, signal: AbortSignal,
  ): Promise<unknown> {
    const child = this.child;
    let firstRefusal: unknown;
    // The prompt is not sent until the arm is acknowledged, so a lost bridge only means waiting.
    let bridgeLost: unknown;
    try {
      const snapshot = await runBoundedRecovery({
        signal,
        windowMs: error => error instanceof BridgeUnreachableError
          ? BRIDGE_RECONNECT_WAIT_MS : providerRetryWindow("unclassified"),
        // Polls for the bridge do not use up the refusal schedule.
        kind: error => error instanceof BridgeUnreachableError ? "bridge_lost" : "refused",
        delays: error => {
          if (error instanceof BridgeUnreachableError) {
            bridgeLost ??= error;
            return [1_000];
          }
          // sessiond refused before writing any control bytes; an absent ACK is not this proof.
          if ((error as { code?: unknown } | null)?.code !== "slot_not_alive") return [];
          firstRefusal ??= error;
          return providerRetryBackoff("unclassified") ?? [];
        },
        run: async () => {
          signal.throwIfAborted();
          if (firstRefusal || bridgeLost) {
            if (this.child !== child || this.sessionId !== sid || this.getSlot() !== slot) {
              throw new Error("pre-submit recovery attachment changed; input was not submitted",
                { cause: firstRefusal ?? bridgeLost });
            }
            const listed = await send("listSlots", {}) as { health?: BridgeSlotHealth[] } | undefined;
            signal.throwIfAborted();
            const ownerSid = listed?.health?.find(row => row.slot === slot)?.session?.acpSessionId;
            if (ownerSid && ownerSid !== sid) {
              throw new Error(`pre-submit recovery slot belongs to ACP session ${ownerSid}, expected ${sid}`,
                { cause: firstRefusal ?? bridgeLost });
            }
          }
          try {
            return await this.armRemoteRecovery(send, slot, sid, evidence.id);
          } catch (refusal) {
            await this.throwIfAgentGone(send, slot, refusal);
            throw refusal;
          }
        },
        onRetry: async (error, retry, delayMs) => {
          const away = error instanceof BridgeUnreachableError;
          if (away) {
            // Waiting for the bridge is not agent silence. Say so once, not on every poll.
            this.touchActivity();
            if (error !== bridgeLost) return;
          }
          evidence.outcome = "not_sent";
          evidence.acceptance = { state: "not_accepted", scope: "provider_submission", reason: "rpc_never_invoked" };
          await this.publishSubmission(evidence);
          if (away) {
            const message = `Reconnecting to session… The message will be sent when the bridge is back.\n${errorMessage(error)}`;
            this.logger.warn({ err: error, slot, sessionId: sid }, message);
            await this.emit({ kind: "recovery", message });
            return;
          }
          const message = `Reconnecting to the same session before submitting; retry in ${delayMs / 1000}s.\n${errorMessage(firstRefusal)}`;
          this.logger.warn({ err: error, firstRefusal, slot, sessionId: sid, retry, delayMs }, message);
          await this.emit({ kind: "recovery", message });
        },
      });
      if (firstRefusal || bridgeLost) {
        evidence.outcome = "unknown";
        evidence.acceptance = { state: "unknown", scope: "provider_submission", reason: "no_correlated_provider_ack" };
      }
      return snapshot;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "slot_not_alive") {
        signal.throwIfAborted();
        throw firstRefusal ?? error;
      }
      if (error instanceof BridgeUnreachableError) signal.throwIfAborted();
      throw error;
    }
  }

  async prompt(
    text: string,
    attachments?: ReadonlyArray<MessageAttachment>,
    opts?: PromptOptions
  ): Promise<PromptOutcome> {
    const receipt = { submission: opts?.submissionEvidence ?? newSubmissionEvidence(this.sessionId ?? null) };
    receipt.submission.adapterId = this.profile.id;
    if (this.eventHandler) this.submissionSinks.set(receipt.submission, this.eventHandler);
    this.receivingSubmission = undefined;
    await this.publishSubmission(receipt.submission);
    try {
      const result = await this.withClassifiedErrors("session/prompt", () => this.promptUnclassified(receipt, text, attachments, opts), true);
      receipt.submission.outcome = result.cancelled ? "cancelled" : "completed";
      return result;
    } catch (error) {
      if (receipt.submission.phase === "intent") receipt.submission.outcome = "not_sent";
      else receipt.submission.outcome = "failed";
      receipt.submission.failure ??= { kind: readErrorClassification(error)?.errorKind ?? "unclassified" };
      throw error;
    } finally {
      const evidence = receipt.submission;
      if (evidence.phase === "intent") {
        evidence.acceptance = { state: "not_accepted", scope: "provider_submission", reason: "rpc_never_invoked" };
      }
      evidence.finishedUtc = new Date().toISOString();
      await this.publishSubmission(evidence);
      // RPC/transport callbacks populate this field across the await above.
      const receiving = this.receivingSubmission as SubmissionEvidence | undefined;
      if (receiving === evidence
        || receiving?.id === evidence.retry?.previousSubmissionId) this.receivingSubmission = undefined;
    }
  }

  /** #440/#441: one adapter report for each failure escaping the runtime.
   * Missing/broken classifiers refuse only certainty, not the original error or
   * recovery. Include every agent in the unclassified-rate denominator. Existing
   * prompt recovery consumes classifications here, never English downstream. */
  private async withClassifiedErrors<T>(operation: string, run: () => Promise<T>, alreadyClassified = false): Promise<T> {
    try {
      return await run();
    } catch (original) {
      // The prompt owner already decided this is a parked re-auth. Reclassifying
      // the park would turn it back into an ordinary provider error.
      if (original instanceof ReauthParked) throw original;
      // A prompt attempt was already classified before its recovery decision.
      if (alreadyClassified && readErrorClassification(original)) throw original;
      const raw = original && typeof original === "object" ? original as Record<string, unknown> : {};
      const data = errorData(original);
      const cause = {
        errorMessage: errorMessage(original) || String(original),
        errorCode: raw.code ?? data?.code ?? null,
        errorStatus: raw.status ?? raw.statusCode ?? raw.httpStatus ?? raw.http_status
          ?? data?.status ?? data?.statusCode ?? data?.httpStatus ?? data?.http_status ?? null,
        errorData: data,
      };
      // ACP normally throws mutable RequestError. Primitive/frozen rejections
      // must also carry data without masking their cause with an assignment error.
      let error: object = original && typeof original === "object" && Object.isExtensible(original)
        ? original : Object.assign(new Error(
          original instanceof Error ? original.message : String(original), { cause: original }),
          original && typeof original === "object" ? original : {});
      let classification: AdapterErrorClassification;
      // A kind already attached by this agent is the observation. Re-deriving
      // it from the message would turn the hang probe's "event loop did not
      // answer" back into unclassified, and unclassified retries — which is
      // the wrong response for a wedged process. Profiles that go through
      // classifyWith already keep an existing kind; this covers the rest.
      const existing = readErrorClassification(error);
      if (existing && existing.agentId === this.profile.id) {
        classification = existing;
      } else {
        try {
          classification = this.profile.classifyError?.(error) ?? unclassified(this.profile.id);
        } catch {
          // Adapter failure must remain attributable without replacing the provider
          // error with a classifier bug. No downstream English parsing fallback.
          classification = unclassified(this.profile.id, "adapter classifier threw");
        }
      }
      classification = { ...classification, agentId: this.profile.id };
      const slot = this.getSlot();
      if (classification.errorKind === "agent_exit" && slot !== undefined && this.bridgeHealth?.sendCmd) {
        // #487: native AGY exited_early arrived as an ACP error while its
        // bridge-owned adapter was alive. Refuse only the false process-death
        // diagnosis: the failed turn still surfaces and recovery keeps working.
        // Query the owner before resolution, not a cached reconnect snapshot.
        // sendCmd is bounded (15s); old bridges / failed probes have no opinion.
        try {
          const reply: unknown = await this.bridgeHealth.sendCmd("listSlots", {});
          const health = reply && typeof reply === "object" && "health" in reply && Array.isArray(reply.health)
            ? reply.health.find((entry: unknown) => entry && typeof entry === "object"
              && "slot" in entry && entry.slot === slot && "alive" in entry && typeof entry.alive === "boolean")
            : undefined;
          this.logger.warn({ slot, operation, alive: health?.alive ?? null, reportedErrorKind: classification.errorKind },
            "bridge slot health consulted before exit classification");
          if (health?.alive === true) {
            // An ACP error / broken stream is not an adapter-process exit.
            // The nested provider turn may still have failed: retain its error
            // message, code and evidence rather than reporting a successful turn.
            classification = { ...classification, errorKind: "protocol_error",
              sourceKind: classification.sourceKind ?? "agent_exit",
              details: [classification.details, `bridge slot ${slot} is alive; agent_exit is not adapter-process death`]
                .filter(Boolean).join("; ") };
          }
        } catch (err) {
          this.logger.warn({ err, slot, operation }, "bridge slot health unavailable; no process-liveness opinion");
        }
      }
      try {
        attachErrorClassification(error, classification);
      } catch {
        error = Object.assign(new Error(
          original instanceof Error ? original.message : String(original), { cause: original }), error);
        attachErrorClassification(error, classification);
      }
      this.logger.warn({ agentId: this.profile.id, errorKind: classification.errorKind, operation, ...cause },
        "adapter error classified");
      // Preserve the ACP cause before classification replaces a generic detail.
      const detail = (typeof data?.details === "string" ? data.details.trim() : "") || classification.details;
      if (error instanceof Error && error.message === "Internal error" && detail && detail !== error.message) {
        error.message = `Internal error: ${redactProbeText(detail, process.env)}`;
      }
      throw error;
    }
  }

  private async promptUnclassified(
    receipt: { submission: SubmissionEvidence },
    text: string,
    attachments?: ReadonlyArray<MessageAttachment>,
    opts?: PromptOptions
  ): Promise<PromptOutcome> {
    await this.retainedPromptCompletion;
    const conn = this.requireConnection();
    const sid = this.requireSessionId();
    await this.applyPermissionMode();
    // Remember delivery so a controller can reattach without resending the pick.
    if (this.sentMode?.sessionId === sid) {
      this.carriedMode?.set(this.sentMode);
      this.sentMode = undefined;
    }
    await this.applyUnsentSettings();

    if (this.cwdFallbackPending && this.cwdFallback) {
      this.cwdFallbackPending = false;
      await this.emit({ kind: "cwd-fallback", ...this.cwdFallback });
    }

    for (const message of this.pendingRecoveryNotices.splice(0)) {
      await this.emit({ kind: "recovery", message });
    }
    for (const slot of ["startNotice", "modelNotice", "effortNotice"] as const) {
      const notice = this[slot];
      if (!notice) continue;
      this[slot] = undefined;
      await this.emit({ kind: "recovery", message: notice.message });
      notice.sent();
    }
    // The card starts from what is saved; correct it to what is running.
    const model = this.refusedModel?.running;
    if (model) await this.emit({ kind: "model-changed", modelId: model });
    if (this.refusedEffort || model) {
      await this.emit({ kind: "effort-changed",
        effort: this.refusals?.kept().effort ?? this.refusedEffort?.running });
    }

    const prompt: Array<import("@agentclientprotocol/sdk").ContentBlock> = [];
    if (text) prompt.push({ type: "text", text });

    let rejected: RejectedAttachment[] | undefined;
    if (attachments && attachments.length > 0) {
      const mapped = await mapAttachmentsToBlocks(attachments, {
        capabilities: this.promptCapabilities,
        logger: this.logger,
      });
      prompt.push(...mapped.blocks);
      if (mapped.rejected.length > 0) rejected = mapped.rejected;
    }

    if (prompt.length === 0) {
      // Caller passed empty text and no usable attachments.
      return {
        stopReason: "end_turn",
        cancelled: false,
        ...(rejected ? { rejectedAttachments: rejected } : {}),
      };
    }

    // Cold-resume gating: the FIRST prompt after a `loadSession` may be preceded
    // by the wrapper replaying prior history. Arm suppression BEFORE the RPC (so
    // it's in place when the first replayed update arrives) — but only for the
    // wrapper variant that replays as a prompt preamble. If the replay already
    // happened during loadSession, this prompt is fully live: do NOT gate it,
    // else with no echo to un-gate on we'd eat the response.
    const firstResumedPrompt = this.justResumed;
    this.touchActivity();
    this.promptInFlight = true;
    const recoveryAbort = this.recoveryAbort = new AbortController();
    // #443/#575: every production child belongs to a bridge slot. The watch
    // asks that child owner; it does not
    // decide from silence. Aborting it when the turn ends is what keeps a
    // finished prompt from being restarted.
    const hangAbort = new AbortController();
    if (this.bridgeHealth?.sendCmd) {
      void this.watchInFlightHang(hangAbort.signal);
    }
    let remoteRecoveryDelegated = false;
    let remoteRecoveryBinding: RemoteRecoveryDelegation | undefined;
    const slot = this.getSlot();
    // Captured so the teardown fail-safe below can tell a CLEAN completion
    // (end_turn) from an abnormal one (cancel/abort/error). Stays undefined if
    // the RPC rejects (dispose/child-death) — which is itself an abnormal end.
    let outcomeStopReason: string | undefined;
    let lastErrorKind: string | undefined;
    const turn = {};
    try {
      const delegate = async (send: BridgeHealthSource["sendCmd"], slot: number): Promise<void> => {
        try {
          const snapshot = await this.armUnsentRecovery(send, slot, sid, receipt.submission, recoveryAbort.signal);
          if (!isRemoteRecoverySnapshot(snapshot)
            || snapshot.submissionId !== receipt.submission.id
            || snapshot.acpSessionId !== sid
            || snapshot.phase !== "armed") {
            throw new Error("remote rung-1 recovery acknowledgement was invalid");
          }
          recoveryAbort.signal.throwIfAborted();
          const binding: RemoteRecoveryDelegation = {
            version: 1,
            slot,
            submissionId: receipt.submission.id,
            acpSessionId: sid,
            delegatedUtc: snapshot.updatedUtc,
            ...(this.fastModeAtStart !== undefined ? { fastModeAtStart: this.fastModeAtStart } : {}),
            ...(this.lastModelFallbackNotice ? { modelFallbackNotice: this.lastModelFallbackNotice } : {}),
          };
          await opts!.onRemoteRecovery!(binding);
          remoteRecoveryDelegated = true;
          remoteRecoveryBinding = binding;
          this.delegatedTurn = true;
          recoveryAbort.signal.throwIfAborted();
        } catch (error) {
          if (this.detached) throw error;
          // No prompt RPC was invoked; the child decides whether this exact arm is still unsent.
          const disarmed = await send("disarmRung1Recovery", {
            slot, submissionId: receipt.submission.id,
          }).catch(err => this.logger.warn({ err, slot }, "pre-submit recovery disarm could not be confirmed"));
          if (disarmed?.disarmed === true && remoteRecoveryBinding) {
            try { await opts!.onRemoteRecoveryReleased!(remoteRecoveryBinding); }
            catch (err) { this.logger.warn({ err, slot }, "pre-submit recovery release could not be confirmed"); }
          }
          throw error;
        }
      };
      if (
        slot !== undefined
        && (this.child as { remoteRung1Recovery?: unknown } | undefined)?.remoteRung1Recovery === true
        && this.bridgeHealth?.sendCmd
        && opts?.onRemoteRecovery
        && opts.onRemoteRecoveryReleased
      ) {
        await delegate(this.bridgeHealth.sendCmd, slot);
      }

      // Race the ACP prompt RPC against a death/dispose rejection. Storing the
      // reject lets the child-exit handler (and dispose) force this await to
      // settle instead of hanging when the connection dies without a clean
      // close. On normal completion the RPC resolves first.
      let continuing = false;
      const sendPrompt = (): Promise<{ stopReason: string }> =>
        new Promise<{ stopReason: string }>((resolve, reject) => {
          this.rejectInFlightPrompt = reject;
          this.providerReplyGate = this.profile.id === "copilot" ? new CopilotReplyGate()
            : this.profile.id === "codex" && !this.sessionFailuresSupported ? new CodexReplyGate() : undefined;
          const context = (this.profile.harness === "agy" || this.profile.id === "agy") ? this.catalogContext?.(
            this.sessionInfo?.currentModelId ?? this.modelOverride ?? this.profile.defaultModel ?? "default") : undefined;
          const meta = {
            ...(opts?.jsonSchema ? { [SEAM_AGY_JSON_SCHEMA_META]: opts.jsonSchema } : {}),
            ...(context ? { [SEAM_AGY_CONTEXT_WINDOW_META]: context } : {}),
          };
          const params = {
            sessionId: sid,
            // Unknown acceptance continues the same transcript, never the brief.
            prompt: continuing ? [{ type: "text" as const, text: this.continuationText }] : prompt,
            ...(Object.keys(meta).length ? { _meta: meta } : {}),
          };
          if (firstResumedPrompt && this.justResumed) {
            this.justResumed = false; // consume only when the prompt is invoked
            if (!this.replayLoadedDuringLoad) {
              this.suppressResumeReplay = true;
              this.resumeLiveSegment = true; // no replayed user echo yet ⇒ treat as live
              this.resumeSawUserEcho = false;
              this.resumePreEchoBuffer = [];
              this.resumeEchoBuffer = "";
              // Attachment-only input has no user echo to match.
              this.resumePromptText = text.trim() || undefined;
            }
          }
          this.submissionRequests.set(params, receipt.submission);
          // Unless the caller gave this turn up, what arrives from here answers it.
          if (this.lateTurn !== turn) {
            this.turn = turn;
            this.lateTurn = undefined;
            this.betweenTurns?.turnStarted(sid, opts?.origin);
          }
          conn.prompt(params).then(async result => {
            await this.sessionUpdates.idle();
            const failure = sessionFailureError(result) ?? this.providerReplyGate?.failure();
            if (failure) throw failure;
            const tail = this.providerReplyGate?.flush();
            if (tail) await this.handleContentBlock({ type: "text", text: tail }, "message");
            return result;
          }).then(resolve, reject);
        });

      // After the arm, so the bridge's replay of unread output has arrived.
      await this.flushBetweenTurns();

      // #448: one prompt owner replaces both #404's credential-file gate and
      // the orchestrator's rate-limit loop. Adapters own classification; a cold
      // credential cache or English prose cannot silently disable recovery.
      // Only rung 1 executes here. Session/model-changing rungs need upstream
      // identity transactions; #467 owns the eventual daemon executor.
      let retryBudget = 0;
      const run = async () => {
          recoveryAbort.signal.throwIfAborted();
          const evidence = receipt.submission;
          evidence.phase = "rpc_invoked";
          evidence.rpcInvokedUtc = new Date().toISOString();
          this.receivingSubmission = evidence;
          await this.publishSubmission(evidence);
          try {
            recoveryAbort.signal.throwIfAborted();
          } catch (error) {
            evidence.phase = "intent";
            delete evidence.rpcInvokedUtc;
            throw error;
          }
          return this.withClassifiedErrors("session/prompt", sendPrompt);
        };
      let res: { stopReason: string };
      if (remoteRecoveryDelegated) {
        try {
          for (;;) {
            const send = this.bridgeHealth!.sendCmd!;
            const settled = new AbortController();
            const lost = this.promptNeverReceived(send, this.child!, remoteRecoveryBinding!,
              AbortSignal.any([settled.signal, recoveryAbort.signal]));
            const answer = await Promise.race([run(), lost]).finally(() => settled.abort());
            if (answer !== "never-received") { res = answer; break; }
            // The agent's process never got it: give up that arm and send the same input again.
            const unsent = receipt.submission;
            unsent.outcome = "not_sent";
            unsent.acceptance = { state: "not_accepted", scope: "provider_submission", reason: "rpc_never_invoked" };
            await this.publishSubmission(unsent);
            await opts!.onRemoteRecoveryReleased!(remoteRecoveryBinding!);
            remoteRecoveryBinding = undefined;
            const sink = this.submissionSinks.get(unsent);
            receipt.submission = newSubmissionEvidence(sid,
              { number: 1, delayMs: 0, mode: "resend", previousSubmissionId: unsent.id });
            receipt.submission.adapterId = this.profile.id;
            if (sink) this.submissionSinks.set(receipt.submission, sink);
            await this.publishSubmission(receipt.submission);
            const message = "The bridge dropped before the agent got this message. Sending it again.";
            this.logger.warn({ slot, sessionId: sid }, message);
            this.touchActivity();
            await this.emit({ kind: "recovery", message });
            await delegate(send, slot!);
          }
        } catch (error) {
          // Only a positive bridge disarm releases ownership before error handling.
          // Detached runtimes leave running work on the bridge.
          if (this.detached) throw error;
          const release = remoteRecoveryBinding && opts?.onRemoteRecoveryReleased;
          let disarmed: unknown;
          if (release && remoteRecoveryBinding && this.bridgeHealth?.sendCmd) {
            try {
              disarmed = await this.bridgeHealth.sendCmd("disarmRung1Recovery", {
                slot: remoteRecoveryBinding.slot,
                submissionId: remoteRecoveryBinding.submissionId,
              });
            } catch {
              // Unknown means retain the bridge owner. Local recovery may not
              // infer that the unobserved acknowledgement was negative.
            }
          }
          if (release && disarmed !== null && typeof disarmed === "object"
            && !Array.isArray(disarmed)
            && (disarmed as { disarmed?: unknown }).disarmed === true) {
            await release(remoteRecoveryBinding!);
          }
          throw error;
        }
      } else {
        res = await runBoundedRecovery({
        run,
        onProgress: reset => {
          this.recoveryProgress = reset;
          return () => { this.recoveryProgress = undefined; };
        },
        signal: recoveryAbort.signal,
        windowMs: error => providerRetryWindow(readErrorClassification(error)?.errorKind ?? "unclassified"),
        delays: error => {
          const resolution = resolveError(readErrorClassification(error) ?? unclassified(this.profile.id), DEFAULT_ERROR_RULES);
          const directive = buildRecoveryDirective(resolution,
            sid.startsWith("dispatch:") || opts?.recoveryScope === "ephemeral" ? "ephemeral" : "conversation");
          this.logger.warn({ sessionId: sid, resolution, directive }, "turn recovery resolved");
          lastErrorKind = resolution.errorKind;
          const evidence = receipt.submission;
          evidence.failure = { kind: resolution.errorKind };
          evidence.outcome = "failed";
          evidence.finishedUtc = new Date().toISOString();
          // The callback is synchronous policy; publishing is chained by the
          // subsequent onRetry/finally before any replacement submission.
          const step = directive.steps.find(step => step.rung === 1);
          const schedule = step?.backoffMs.slice(0, step.retryCount) ?? [];
          retryBudget = schedule.length;
          return schedule;
        },
        onRetry: async (error, retry, delayMs) => {
          retryBudget = Math.max(retryBudget, retry);
          // #536/#467: unknown acceptance makes RESEND unsafe, not continue.
          // Only positive rpc_never_invoked evidence permits original replay.
          continuing = receipt.submission.acceptance.state !== "not_accepted";
          if (continuing && (opts?.retryOriginalOnly || errorData(error)?.continuationUnavailable)) throw error;
          await this.publishSubmission(receipt.submission);
          const previousSubmissionId = receipt.submission.id;
          const sink = this.submissionSinks.get(receipt.submission);
          receipt.submission = newSubmissionEvidence(sid, {
            number: retry, delayMs, mode: continuing ? "continue" : "resend", previousSubmissionId,
          });
          receipt.submission.adapterId = this.profile.id;
          if (sink) this.submissionSinks.set(receipt.submission, sink);
          await this.publishSubmission(receipt.submission);
          // This owner only executes rung 1. The note and the continuation
          // prompt are the same facts (#451). A retry that resends the
          // original request does not append them to that request.
          const story = recoveryStory({
            cause: "classified_retry",
            errorKind: lastErrorKind,
            agentId: this.profile.id,
            rung: 1,
            retry,
            retryBudget,
            backoffSeconds: delayMs / 1000,
            alreadyProducedOutput: continuing,
            promptStarted: true,
          });
          this.continuationText = story.prompt;
          if (continuing && this.suppressResumeReplay) {
            // The next echo is the continuation we are about to send, not the
            // first request. The boundary has to name that text or the
            // recovered answer is held as replay (#64/#448).
            this.resumePromptText = story.prompt;
            this.resumeEchoBuffer = "";
          }
          const cause = errorMessage(error);
          this.logger.warn({ sessionId: sid, retry, delayMs, continuing, errorMessage: cause }, story.note);
          await this.emit({ kind: "recovery", message: `${story.note}\n${cause}` });
        },
        });
      }
      outcomeStopReason = res.stopReason;
      return {
        stopReason: res.stopReason,
        cancelled: res.stopReason === "cancelled",
        ...(rejected ? { rejectedAttachments: rejected } : {}),
      };
    } catch (error) {
      if (receipt.submission.phase === "intent") throw error;
      if (readErrorClassification(error)?.errorKind === "quota_exhausted") {
        await this.emit({ kind: "notice", agent: this.profile.id, severity: "warning",
          title: "Paused — quota or balance exhausted", description: `${errorMessage(error)}\nRetry after the reset or top-up; no further automatic retries.` });
      }
      const parked = this.reauthPark(error, lastErrorKind);
      if (parked) throw parked;
      throw error;
    } finally {
      hangAbort.abort();
      this.providerReplyGate = undefined;
      this.promptInFlight = false;
      this.delegatedTurn = false;
      this.recoveryAbort = undefined;
      this.touchActivity();
      this.rejectInFlightPrompt = undefined;
      if (firstResumedPrompt) {
        // Let any updates still queued for this turn finish processing under the
        // current suppression state (the SerialQueue can lag the prompt RPC),
        // then tear the resume gate down so the NEXT turn is never suppressed.
        await this.sessionUpdates.idle().catch(() => {});
        // Fail-safe: a resumed first prompt that NEVER echoed a user message is
        // not a replay preamble at all — it's a fully-live turn whose leading
        // agent content we optimistically held. No boundary means no history to
        // drop, so flush the held content in arrival order rather than eat it —
        // BUT ONLY when the turn ended cleanly (end_turn). An INTERRUPTED turn
        // (#67: cancel/abort, or any error/dispose that leaves stopReason unset)
        // is exactly a cancelled/never-echoed turn: flushing could surface stale
        // replayed history that was held precisely because it wasn't yet decided
        // to be live. On an abnormal teardown, DROP the buffer instead (#64).
        if (!this.resumeSawUserEcho && this.resumePreEchoBuffer.length > 0) {
          const held = this.resumePreEchoBuffer;
          this.resumePreEchoBuffer = [];
          if (outcomeStopReason === "end_turn") {
            for (const u of held) {
              await this.dispatchSessionUpdate(u).catch(() => {});
            }
          } else {
            this.logger.debug(
              { stopReason: outcomeStopReason ?? "(none)" },
              "resume-replay: abnormal teardown — dropped held pre-echo buffer instead of flushing"
            );
          }
        } else if (this.suppressResumeReplay && !this.resumeLiveSegment) {
          // Armed, saw a replayed user echo, but the current-prompt echo never
          // matched a boundary. Any content after that failed echo was suppressed
          // as replay — surface it rather than fail silently.
          this.logger.warn(
            {},
            "resume-replay: current-prompt echo never matched; suppression released"
          );
        }
        this.suppressResumeReplay = false;
        this.resumeLiveSegment = false;
        this.resumeSawUserEcho = false;
        this.resumePreEchoBuffer = [];
        this.resumeEchoBuffer = "";
        this.resumePromptText = undefined;
      }
      // What is already queued is still this turn's.
      await this.sessionUpdates.idle();
      this.settleTurn(turn);
    }
  }

  /**
   * Park only a provider authentication failure the turn cannot answer.
   * Contention that the prompt owner can still retry, an unreadable or
   * still-valid refresh token, an unclassified error, and bridge close
   * 4001 all return null so the original error keeps its existing path.
   * A remote Claude process is not this machine's credential file.
   */
  private reauthPark(error: unknown, lastErrorKind: string | undefined): ReauthParked | null {
    const classified = readErrorClassification(error);
    const kind = classified?.errorKind ?? lastErrorKind;
    const message = error instanceof Error ? error.message : String(error);
    const details = classified?.details;
    const decision = negotiateReauth({
      errorKind: kind,
      agentId: classified?.agentId ?? this.profile.id,
      message: details && details !== message ? `${message}\n${details}` : message,
      bridgeCloseCode: bridgeCloseCode(error),
      claudeCredentials: this.credentialFactsFor(kind),
    });
    if (decision.action !== "park") return null;
    return new ReauthParked(decision, error);
  }

  private credentialFactsFor(kind: string | undefined): ClaudeCredentialFacts | undefined {
    if (kind !== "auth_expired" && kind !== "auth_required" && kind !== "auth_contention") return undefined;
    if (this.claudeCredentialFacts) {
      try { return this.claudeCredentialFacts(); }
      catch { return { refreshTokenExpiresAt: null }; }
    }
    return undefined;
  }

  /**
   * #443/#575: quiet bridged turn. Restart kills this slot only, and only after
   * this runtime has answered a probe and then missed two in a row.
   * `retry` rejects the in-flight prompt with `errorKind: "timeout"` and
   * lets the existing recovery ladder decide whether anything is sent
   * again. It does not re-prompt on its own. Anything we could not measure
   * leaves the turn running — silence and a dead websocket are not evidence
   * the child is hung. Other slots and a bridge that does
   * not know `probeHang` are unchanged.
   */
  watchInFlightHang(signal: AbortSignal,
    onFailure?: (error: Error, action: "retry" | "restart") => void | Promise<void>): Promise<void> {
    const slot = this.getSlot();
    let notedUnavailable = false;
    return watchRemoteHang({
      silenceMs: this.hangSilenceMs,
      signal,
      lastActivityAt: () => this.lastActivityMs,
      inFlight: () => this.promptInFlight && !this.detached,
      probe: async () => {
        try {
          return readHangProbeReport(await this.bridgeHealth?.sendCmd?.("probeHang", { slot }));
        } catch (err) {
          if (!notedUnavailable) {
            notedUnavailable = true;
            this.logger.debug({ err, slot }, "hang probe unavailable; silence is not a verdict");
          }
          return null;
        }
      },
      onAction: (action) => {
        if (signal.aborted || !this.promptInFlight || this.detached) return;
        return this.applyHangAction(action, onFailure);
      },
    });
  }

  private applyHangAction(action: HangAction,
    onFailure?: (error: Error, action: "retry" | "restart") => void | Promise<void>): void | Promise<void> {
    if (action === "leave") return;
    const agentId = this.profile.id;
    if (action === "restart") {
      const err = new Error("agent event loop did not answer seam/hangProbe; restarting this slot");
      attachErrorClassification(err, { errorKind: "connection_closed", agentId, details: err.message });
      this.logger.warn({ slot: this.getSlot(), action }, err.message);
      if (onFailure) return onFailure(err, action);
      this.rejectInFlightPrompt?.(err);
      try { this.child?.kill(); } catch { /* the process is already gone */ }
      // Mux kill does not emit exit, so the router would keep this runtime
      // and send the next turn to a dead slot. Evict it. One session.
      this.onDead?.();
      return;
    }
    const err = new Error("provider socket stopped progressing while the agent event loop answered seam/hangProbe");
    attachErrorClassification(err, { errorKind: "timeout", agentId, details: err.message });
    this.logger.warn({ slot: this.getSlot(), action }, err.message);
    if (onFailure) return onFailure(err, action);
    this.rejectInFlightPrompt?.(err);
  }

  /** Whether a prompt is currently in flight (turn running). */
  get busy(): boolean {
    return this.promptInFlight;
  }

  /** Monotonic-enough wall-clock marker for the idle-runtime reaper. */
  get lastActivityAtMs(): number {
    return this.lastActivityMs;
  }

  /** Mark the runtime as claimed by an incoming turn before prompt() starts.
   * This closes the narrow getOrStartRuntime → prompt race with idle reaping. */
  markActivity(): void {
    this.touchActivity();
  }

  /** Wait for all asynchronous session updates to be processed. */
  async idle(): Promise<void> {
    await this.sessionUpdates.idle();
  }

  getLastModelFallbackNotice(): string | undefined {
    return this.lastModelFallbackNotice;
  }

  /** Rehydrated by Seam after acquisition; the original notice survives restart. */
  queueModelFallbackNotice(notice: string): void {
    this.lastModelFallbackNotice = notice;
    this.pendingRecoveryNotices.push(notice);
  }

  /** Delivered with the next prompt; `sent` runs once it has been. */
  queueStartNotice(message: string, sent: () => void): void {
    this.startNotice = { message, sent };
  }

  private queueRejectedModelNotice(modelId: string, error: unknown): void {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const codeDetail = typeof code === "number" || typeof code === "string" ? ` (code ${code})` : "";
    const selected = this.sessionInfo?.currentModelId;
    this.pendingRecoveryNotices.push(
      `⚠️ Could not apply requested model \`${modelId}\` for agent \`${this.profile.id}\`: ${errorMessage(error) || String(error)}${codeDetail}. ` +
      `Continuing with ${selected ? `the provider-selected model \`${selected}\`` : "the provider's current model"}.`
    );
  }

  async setModel(modelId: string, opts?: { allowFallback?: boolean; effort?: string }): Promise<void> {
    // ACP 1.x: model selection is a session config option (configId "model");
    // the old `unstable_setSessionModel` RPC is gone. Full canonical IDs
    // exact-match the agent's advertised option values and bypass the fuzzy
    // resolver; aliases (e.g. "default") fall through to it agent-side.
    let alternatives: ModelFallbackPlan["alternatives"] = [];
    this.lastModelFallbackNotice = undefined;
    if (opts?.allowFallback !== false) {
      try { alternatives = this.modelFallbacks?.(modelId, this.observedContextUsed, opts?.effort)?.alternatives ?? []; }
      catch (err) {
        // A broken metadata cache refuses substitution, not the requested model.
        this.logger.warn({ err, modelId }, "model fallback metadata unavailable; trying requested model");
      }
    }
    const candidates = [{ model: modelId, notice: undefined as string | undefined },
      ...alternatives.filter(option => option.applicationMode === "live")];
    let selected = modelId;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      try {
        await this.withClassifiedErrors("session/set_config_option:model", () => this.setConfigOption("model", candidate.model));
      } catch (err) {
        // Only a rejected model selection can advance this list. Auth, transport,
        // cancellation and unknown failures retain their cause and session. No
        // prompt is retried and no process/session is replaced here (#448/#467).
        if (readErrorClassification(err)?.errorKind !== "model_not_found" || i + 1 === candidates.length) {
          const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
          if (readErrorClassification(err)?.errorKind === "model_not_found" || code === -32602) {
            const message = `Agent "${this.profile.id}" rejected model "${candidate.model}": ${errorMessage(err) || String(err)}`;
            throw Object.assign(new Error(message, { cause: err }), err, { message, cause: err });
          }
          throw err;
        }
        continue;
      }
      selected = candidate.model;
      if (candidate.notice) {
        this.lastModelFallbackNotice = candidate.notice;
        this.logger.warn({ requestedModel: modelId, selectedModel: selected }, candidate.notice);
        if (this.eventHandler) await this.emit({ kind: "recovery", message: candidate.notice });
        else this.pendingRecoveryNotices.push(candidate.notice);
      }
      break;
    }
    if (this.sessionInfo) {
      this.sessionInfo = { ...this.sessionInfo, currentModelId: selected };
    }
    // #37: Fast availability is per MODEL, and a Claude model switch is
    // live-config — the same session now advertises a different option set.
    // Recompute from it, or the card keeps rendering "⚡ fast on" for a model
    // that just dropped the option: an active false confirmation.
    this.reconcileFastModeForCurrentOptions();
  }

  /**
   * Stop a stale applied state surviving a model change; never sets an option.
   */
  private reconcileFastModeForCurrentOptions(): void {
    const spec = this.profile.fastMode;
    if (!spec || !this.fastModeOutcome) return;
    const requested = this.fastModeOutcome.requested;
    if (!this.lastConfigOptionRefreshed) {
      // The switch told us nothing new, so the cached options describe the OLD
      // model. Undetermined beats reporting a state we did not observe.
      this.fastModeOutcome = {
        requested,
        applied: null,
        ...(requested
          ? {
              error:
                `Fast mode could not be re-checked after the model changed — the ` +
                `session did not report its options, so it is not confirmed.`,
            }
          : {}),
      };
      return;
    }
    const current = this.getConfigCurrentValue(spec.configId);
    if (current === undefined) {
      this.fastModeOutcome = {
        requested,
        applied: false,
        ...(requested
          ? {
              error:
                `Fast mode is no longer offered by this session (the current model ` +
                `does not advertise "${spec.configId}"), so it is not in effect.`,
            }
          : {}),
      };
      return;
    }
    const on = current !== spec.offValue;
    this.fastModeOutcome = {
      requested,
      applied: on,
      ...(requested && !on
        ? {
            error:
              `Fast mode is requested but this session now reports "${current}". ` +
              (spec.applicationMode === "live" ? `Reapply Fast to this live session.` : `Toggle Fast off and on to start a fresh session with it.`),
          }
        : {}),
    };
  }

  get agentId(): string { return this.profile.id; }

  applyPermissionMode(approved?: { mode: string | undefined }): Promise<string | undefined> {
    return this.modeWrites.run(() => this.applyMode(approved));
  }

  private async applyMode(approved?: { mode: string | undefined }, freshProcess = false): Promise<string | undefined> {
    if (!this.permissionMode || (!approved && this.modeOwned?.() === false)) return;
    const claude = this.profile.harness === "claude";
    if (approved) {
      this.sentMode = undefined;
      this.rejectedMode = undefined;
    }
    const pick = approved ? approved.mode ?? (claude ? "default" : undefined) : this.unsentPick(freshProcess);
    let refusal: string | undefined;
    if (pick) {
      try {
        if (this.sessionInfo?.currentModeId !== pick) await this.setMode(pick);
        const carried = { sessionId: this.requireSessionId(), modeId: pick };
        // Plan can be entered and left during the same reply.
        if (pick === "plan") this.carriedMode?.set(carried);
        else this.sentMode = carried;
      } catch (error) {
        this.rejectedMode = pick;
        this.logger.warn({ err: error, mode: pick }, "session mode could not be set");
        refusal = `Could not apply mode ${pick}. ${errorMessage(error) || String(error)}`;
      }
    }
    if (claude && (!pick || refusal)) await this.applyClaudeManualMode();
    if (this.profile.id === "codex") {
      await this.applyCodexSandbox(this.permissionMode());
      const current = this.sessionInfo?.currentModeId;
      if (pick && !refusal && current !== pick) {
        refusal = `Could not apply mode ${pick}. The thread's permission policy uses mode ${current}.`;
      }
    }
    if (refusal && !approved) this.pendingRecoveryNotices.push(refusal);
    return refusal;
  }

  /** Codex approvals and its sandbox are separate controls. */
  private async applyCodexSandbox(policy: PermissionPolicyMode): Promise<void> {
    const info = this.sessionInfo;
    if (!info) throw new Error(`Codex session has no advertised modes for permission policy "${policy}"`);
    const fullAccess = info.availableModes.find(mode => mode.id === "agent-full-access");
    if (policy === "always" && !fullAccess) {
      throw new Error(`Codex permission policy "always" cannot be applied: session advertised no full-access mode (availableModes: ${info.availableModes.map(mode => mode.id).join(", ") || "none"})`);
    }
    if (policy === "always" || (fullAccess && info.currentModeId === fullAccess.id)) {
      const selected = policy === "always" ? fullAccess : info.availableModes.find(mode => mode.id === "agent");
      if (!selected) throw new Error(`Codex session advertised no sandboxed agent mode for permission policy "${policy}"`);
      if (info.currentModeId !== selected.id) await this.setMode(selected.id);
    }
    this.onSessionModes?.(this.sessionInfo!);
  }

  private rememberLegacyMode(): void {
    const modeId = this.chosenMode?.();
    if (this.sessionId && modeId && this.carriedMode && !this.carriedMode.get()) {
      this.carriedMode.set({ sessionId: this.sessionId, modeId, legacy: true });
    }
  }

  private unsentPick(freshProcess: boolean): string | undefined {
    if (!this.carriedMode) return undefined;
    const saved = this.carriedMode.get();
    const chosen = this.chosenMode?.();
    // Old rows have no owner. These Claude IDs are distinct from the shared ACP IDs.
    if (chosen && (!saved || saved.legacy) && this.profile.harness !== "claude" && CLAUDE_ONLY_MODES.has(chosen)) return;
    // A new process has not received the pick. Claude keeps its reload rules.
    const carried = freshProcess && this.profile.harness !== "claude" && !saved?.legacy ? undefined : saved;
    const last = [this.sentMode, carried].find(mode => mode && mode.sessionId === this.sessionId);
    const held = last?.modeId;
    const cleared = this.profile.harness === "claude" && held !== undefined && held !== "default";
    const pick = chosen || (cleared ? "default" : undefined);
    return pick === held || pick === this.rejectedMode ? undefined : pick;
  }

  /** Claude's Auto mode refuses actions itself; Manual mode asks Seam, which applies the policy. */
  private async applyClaudeManualMode(): Promise<void> {
    const chosen = this.chosenMode?.();
    const current = this.sessionInfo?.currentModeId;
    if (chosen === "auto") return;
    if (chosen === "plan" || (chosen && chosen === this.rejectedMode)) {
      if (current === "auto") await this.trySetMode("default");
      return;
    }
    const carried = this.carriedMode?.get();
    if (carried?.legacy && carried.sessionId === this.sessionId && chosen === carried.modeId && current !== "auto") return;
    if (chosen && chosen !== "default" && CLAUDE_MODES.has(chosen)) {
      if (current !== "auto" && current !== undefined) return;
      if (await this.trySetMode(chosen)) return;
    } else if (current === "default" || current === "plan") {
      return;
    }
    await this.trySetMode("default");
  }

  private async trySetMode(modeId: string): Promise<boolean> {
    try {
      await this.setMode(modeId);
      return true;
    } catch (err) {
      this.logger.warn({ err, mode: modeId }, "session mode could not be set");
      return false;
    }
  }

  async setMode(modeId: string): Promise<void> {
    const conn = this.requireConnection();
    const sid = this.requireSessionId();
    await conn.setSessionMode({ sessionId: sid, modeId });
    if (this.sessionInfo) {
      this.sessionInfo = { ...this.sessionInfo, currentModeId: modeId };
      this.onSessionModes?.(this.sessionInfo);
    }
  }

  /** A re-attached agent has listed nothing, so the first write's reply is what says what it has. */
  private async applyUnsentSettings(): Promise<void> {
    if (!this.unsentSettings) return;
    const { fast, model, effort } = this.unsentSettings();
    // Throws: the message must not run on Fast when Fast is saved off.
    const fastWrite = (on: boolean) =>
      this.withClassifiedErrors("session/set_config_option:fast-mode", () => this.setFastMode(on));
    if (fast === false) await fastWrite(false).catch(error => {
      if (error instanceof Error) error.message =
        `Fast is saved off but could not be turned off, so this message was not sent: ${error.message}`;
      throw error;
    });
    const send = async (name: string, configId: string, value: string, write: () => Promise<void>) => {
      if (this.getConfigCurrentValue(configId) === value) return;
      try { await write(); }
      catch (error) { await this.reportUnapplied(name, value, error); }
    };
    if (model && this.refusedModel?.value !== model) {
      await send("model", "model", model, () => this.applySavedModel(model, { allowFallback: false }));
    }
    // An effort saved with a refused model is not sent to the one still running.
    const held = model !== undefined && this.refusedModel?.value === model;
    if (effort && !held && this.refusedEffort?.value !== effort.value) {
      await send("effort", effort.configId, effort.value,
        () => this.applyEffort(effort.configId, effort.value));
    }
    if (fast) await fastWrite(true).catch(error => this.reportUnapplied("Fast mode", "on", error));
    this.unsentSettings = undefined;
  }

  private async reportUnapplied(name: string, value: string, error: unknown): Promise<void> {
    this.logger.warn({ err: error, name, value }, "saved setting could not be applied after re-attach");
    await this.emit({ kind: "recovery",
      message: `⚠️ Could not apply the saved ${name} \`${value}\` after reconnecting: ${errorMessage(error) || String(error)}` });
  }

  async setConfigOption(
    configId: string,
    value: string | boolean
  ): Promise<void> {
    const conn = this.requireConnection();
    const sid = this.requireSessionId();
    const result = typeof value === "boolean"
      ? await conn.setSessionConfigOption({
        sessionId: sid,
        configId,
        type: "boolean",
        value,
      })
      : await conn.setSessionConfigOption({
        sessionId: sid,
        configId,
        value,
      });
    // Cached readbacks may be stale unless the response refreshes configOptions.
    this.lastConfigOptionRefreshed = Boolean(result?.configOptions);
    if (result?.configOptions) {
      this.sessionConfigOptions = result.configOptions;
    }
    const kept = this.refusals?.kept();
    if (configId === "model") {
      this.refusedModel = undefined;
      this.modelNotice = undefined;
      if (kept?.refusedModel || kept?.model) this.refusals?.keep({ refusedModel: undefined, model: undefined });
    }
    // A level the agent took ends an earlier refusal, and a later one is news again.
    if (configId === this.catalogEffort?.configId) {
      this.refusedEffort = undefined;
      this.effortNotice = undefined;
      if (this.refusals?.get()) this.refusals.set(undefined);
      if (kept && Object.keys(kept).length > 0) this.refusals?.keep({ effort: String(value) });
    }
  }

  /** Apply reasoning effort for agents that take it as an ACP config option
   *  (e.g. Copilot's "reasoning_effort"). Claude folds effort into `_meta` via
   *  newSessionMeta instead; modelBaked/none agents have nothing to set. Must
   *  run after the session exists — config options require a live session. */
  private async applyConfigOptionEffort(effort?: string, report?: boolean): Promise<void> {
    const eff = this.catalogEffort;
    if (!eff || eff.mechanism !== "configOption" || !eff.configId) return;
    const declared = eff.choices.map((choice) => choice.raw ?? choice.id);
    if (!effort || effort === "default" || !declared.includes(effort)) return;
    if (report) return this.applyEffort(eff.configId, effort);
    const runtimeValues = this.getConfigSelectValues(eff.configId);
    if (runtimeValues.length > 0 && !runtimeValues.includes(effort)) {
      throw new Error(
        `runtime/catalog drift: config option ${eff.configId} does not advertise pinned effort ${effort}`
      );
    }
    await this.setConfigOption(eff.configId, effort);
  }

  /** A saved model sent to a re-attached agent: a refusal is reported, not thrown, so
   * the message runs on what the process has. */
  async applySavedModel(modelId: string, opts: { effort?: string; allowFallback?: boolean },
    running: { model?: string; effort?: string } = {}): Promise<void> {
    try {
      await this.setModel(modelId, opts);
    } catch (error) {
      if (!isRefusal(error) && readErrorClassification(error)?.errorKind !== "model_not_found") throw error;
      const kept = this.refusals?.kept();
      const model = kept?.model ?? running.model;
      this.refusedModel = { value: modelId, running: model };
      this.refusals?.keep({ model, effort: kept?.effort ?? running.effort });
      this.logger.warn({ err: error, modelId }, "agent refused the saved model");
      if (kept?.refusedModel === modelId) return;
      this.modelNotice = {
        message: `⚠️ Could not apply the saved model \`${modelId}\`: ${errorMessage(error) || String(error)}. ` +
          `Continuing with ${model ? `\`${model}\`` : "the model the agent already had"}.`,
        sent: () => this.refusals?.keep({ refusedModel: modelId }),
      };
    }
  }

  /** Whether this process kept another model in place of `modelId`. */
  refusesModel(modelId: string): boolean {
    return this.refusedModel?.value === modelId || this.refusals?.kept().refusedModel === modelId;
  }

  /** A refused level is reported, not thrown: the message runs on what the agent has. */
  async applyEffort(configId: string, value: string, running?: string): Promise<void> {
    const key = `${this.profile.id}:${this.refusals?.model()}:${value}`;
    this.effortNotice = undefined;
    try {
      await this.withClassifiedErrors("session/set_config_option:effort",
        () => this.setConfigOption(configId, value));
    } catch (error) {
      if (!isRefusal(error)) throw error;
      const actual = this.getConfigCurrentValue(configId) ?? this.refusals?.kept().effort ?? running;
      this.refusedEffort = { value, running: actual };
      this.refusals?.keep({ effort: actual });
      this.logger.warn({ err: error, value }, "agent refused the saved effort");
      if (this.refusals?.get() === key) return;
      this.effortNotice = {
        message: `⚠️ Could not apply the saved effort \`${value}\`: ${errorMessage(error) || String(error)}. ` +
          `Continuing with ${actual ? `\`${actual}\`` : "the agent's current effort"}.`,
        sent: () => this.refusals?.set(key),
      };
    }
  }

  /** Live current value of one ACP select option (e.g. `fast` → `"on"`). */
  getConfigCurrentValue(configId: string): string | undefined {
    const option = this.sessionConfigOptions.find((c) => c.id === configId);
    if (option?.type === "boolean") return option.currentValue ? "on" : "off";
    if (!option || option.type !== "select") return undefined;
    return typeof option.currentValue === "string" ? option.currentValue : undefined;
  }

  /**
   * What Fast mode actually ended up as on this runtime's session (#37).
   * `applied: null` means "not determined here" — a resumed session that never
   * re-advertised the option, which is deliberately distinct from "off".
   */
  getFastModeOutcome(): FastModeOutcome | undefined {
    return this.fastModeOutcome;
  }

  getFastModeAvailability(): { available: boolean; reason?: string } {
    const spec = this.profile.fastMode;
    const eligibility = checkFastModeEligibility({ requested: true, agentId: this.profile.id, descriptor: spec });
    if (!eligibility.ok) return { available: false, reason: eligibility.error };
    // A re-attached session has advertised nothing yet; `setFastMode` asks it.
    if (spec!.applicationMode === "live" && !this.sessionConfigOptions.length) return { available: true };
    const values = this.getConfigSelectValues(spec!.configId);
    return fastModeOnValue(values) ? { available: true } : { available: false,
      reason: fastModeUnsupportedRefusal(this.profile.id, this.sessionInfo?.currentModelId ?? this.modelOverride ?? this.profile.defaultModel, values, spec!.configId) };
  }

  /** Live-capable profiles keep their ACP; setters must echo the applied state. */
  async setFastMode(requested: boolean): Promise<void> {
    const spec = this.profile.fastMode;
    // A re-attached session has advertised nothing, and a model without Fast omits the option
    // while codex-acp keeps the tier it had. Neither means off: write off and read the reply.
    if (spec?.applicationMode === "live" && (requested
      ? !this.sessionConfigOptions.length
      : !this.getConfigSelectValues(spec.configId).length)) {
      await this.writeFastOff(spec, requested);
    }
    if (requested) {
      const available = this.getFastModeAvailability();
      if (!available.available) throw new Error(available.reason);
    }
    await this.applyFastMode(requested);
    if (this.fastModeOutcome?.applied !== requested || this.fastModeOutcome?.error) {
      throw new Error(this.fastModeOutcome?.error ?? "The live session did not report its applied Fast state.");
    }
  }

  private async writeFastOff(spec: FastModeDescriptor, requested: boolean): Promise<void> {
    try {
      await this.setConfigOption(spec.configId, spec.offValue);
      if (!this.lastConfigOptionRefreshed) {
        throw new Error(`The session did not report its options after "${spec.configId}" was set to ` +
          `"${spec.offValue}", so Fast mode is not confirmed off.`);
      }
    } catch (error) {
      this.fastModeOutcome = { requested, applied: null,
        error: error instanceof Error ? error.message : String(error) };
      throw error;
    }
  }

  /** Apply at creation, or live/resume for live-capable profiles; verify the echo. */
  private async applyFastMode(requested: boolean | undefined): Promise<void> {
    const spec = this.profile.fastMode;
    const want = requested === true;

    if (!spec) {
      // Agent has no Fast concept. Silence unless something was asked for.
      this.fastModeOutcome = want
        ? {
            requested: true,
            applied: false,
            error: fastModeAgentRefusal(this.profile.id),
          }
        : undefined;
      return;
    }

    const advertised = this.getConfigSelectValues(spec.configId);
    const wanted = want ? fastModeOnValue(advertised) : spec.offValue;
    if (!wanted || !advertised.includes(wanted)) {
      // The environment kill switch and unsupported models both land here: the
      // wrapper simply omits the option. Off is the backend default, so a
      // not-requested Fast on a session without the option is plain `off`.
      // The env kill switch and an ineligible model are indistinguishable on the
      // wire (both just omit the option), so disambiguate here — "pin a
      // different model" is useless advice when the deployment disabled Fast.
      this.fastModeOutcome = want
        ? {
            requested: true,
            applied: false,
            error: spec.configId === FAST_MODE_CONFIG_ID && isFastModeDisabledByEnv()
              ? fastModeEnvRefusal()
              : fastModeUnsupportedRefusal(
                  this.profile.id,
                  this.sessionInfo?.currentModelId ?? this.modelOverride ?? this.profile.defaultModel,
                  advertised, spec.configId
                ),
          }
        : { requested: false, applied: false };
      if (want) {
        this.logger.warn(
          { configId: spec.configId, advertised },
          "fast mode requested but not advertised by this session"
        );
      }
      return;
    }

    const current = this.getConfigCurrentValue(spec.configId);
    const unconfirmed = this.fastModeOutcome?.applied === null;

    // Default/off must be SILENT on the wire: a thread that never asked for Fast
    // issues no `set_config_option` at all. `off` is the backend default, so the
    // only case that needs an explicit write is a session that came up `on`.
    if (!want && (current === undefined || current === spec.offValue) && !unconfirmed) {
      this.fastModeOutcome = { requested: false, applied: false };
      return;
    }

    // Skip a redundant RPC when the session already reports the wanted value.
    if (current === wanted && !unconfirmed) {
      this.fastModeOutcome = { requested: want, applied: want };
      return;
    }

    try {
      const option = this.sessionConfigOptions.find(option => option.id === spec.configId);
      await this.setConfigOption(spec.configId, option?.type === "boolean" ? want : wanted);
      // Read back Fast because the agent can accept the RPC and still leave it off.
      const echoed = this.lastConfigOptionRefreshed
        ? this.getConfigCurrentValue(spec.configId)
        : undefined;
      if (echoed === undefined) {
        // The wrapper accepted the call but told us nothing about the resulting
        // state. That is UNDETERMINED, never a confirmation: `applied: null`
        // makes every `applied !== true` check (status card, both rollback
        // paths) treat it as not-in-Fast, so no surprise bill can hide here.
        this.fastModeOutcome = {
          requested: want,
          applied: null,
          ...(want
            ? {
                error:
                  `Fast mode was accepted but the session did not report its ` +
                  `resulting "${spec.configId}" state, so it cannot be confirmed.`,
              }
            : {}),
        };
      } else {
        const actual = echoed !== spec.offValue;
        this.fastModeOutcome = {
          requested: want,
          applied: actual,
          ...(want && !actual
            ? {
                error:
                  `Fast mode was accepted but the session reports "${echoed}" — ` +
                  `the backend declined to stay in Fast for this model/account.`,
              }
            : {}),
        };
      }
      this.logger.info(
        { configId: spec.configId, value: wanted, reported: echoed },
        "applied fast mode"
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (spec.applicationMode === "live") {
        this.fastModeOutcome = { requested: want, applied: null, error: detail };
        throw err;
      }
      this.fastModeOutcome = {
        requested: want,
        applied: false,
        ...(want ? { error: `Fast mode could not be enabled: ${detail}` } : {}),
      };
      this.logger.warn({ err, configId: spec.configId, value: wanted }, "failed to apply fast mode");
    }
  }

  /** Claude resumes keep their existing serving mode; do not reprice context. */
  private observeFastMode(requested: boolean): void {
    const spec = this.profile.fastMode;
    if (!spec) {
      this.fastModeOutcome = requested
        ? { requested: true, applied: false, error: fastModeAgentRefusal(this.profile.id) }
        : undefined;
      return;
    }
    const current = this.getConfigCurrentValue(spec.configId);
    if (current === undefined) {
      // Session did not report the option. `applied: null` is "undetermined",
      // deliberately not "off" — the card renders "requested · not applied"
      // rather than silently claiming Fast is off.
      this.fastModeOutcome = requested ? { requested: true, applied: null } : undefined;
      return;
    }
    const on = current !== spec.offValue;
    this.fastModeOutcome = {
      requested: requested || on,
      applied: on,
      ...(requested && !on
        ? {
            error:
              `This thread requests Fast mode, but the resumed session is serving ` +
              `"${current}". Toggle Fast off and on to start a fresh session with it.`,
          }
        : {}),
    };
  }

  async cancel(): Promise<void> {
    this.abortRecovery("cancelled", "prompt cancelled before submission");
    await this.cancelElicitations?.(this.sessionId).catch((err) => {
      this.logger.warn({ err }, "elicitation cancellation failed");
    });
    if (!this.connection || !this.sessionId) return;
    await this.connection.cancel({ sessionId: this.sessionId });
  }

  /** True while a prompt runs whose result the bridge will capture (#467). */
  hasDelegatedTurnInFlight(): boolean {
    return this.promptInFlight && this.delegatedTurn;
  }

  /**
   * Release this controller's side. On shutdown the bridge keeps the session for
   * adoption. An explicit move can queue a stop for the slot when it reconnects.
   */
  async detach(opts?: { stopWhenReachable?: boolean }): Promise<void> {
    this.detached = true;
    this.abortRecovery("connection_closed", "controller detached before prompt submission");
    const child = this.child as
      { detach?: (opts?: { holdAck?: boolean }) => (() => void) | undefined } | undefined;
    // With no turn to rebuild, what was read is posted here, and acked only once it is:
    // the next controller is sent it again after a failed send, and not otherwise.
    const between = this.betweenTurns !== undefined && this.turnEnded && !this.turn;
    // Keep the operator's kill in the mux and remove the binding now.
    if (opts?.stopWhenReachable) {
      this.holdKill();
      this.child?.kill();
    }
    const acknowledge = child?.detach?.(between ? { holdAck: true } : undefined);
    if (between && await this.flushBetweenTurns()) acknowledge?.();
    this.transportConnection?.close();
    this.transportConnection = undefined;
    this.connection = undefined;
    this.sessionId = undefined;
    this.sessionInfo = undefined;
    this.sessionConfigOptions = [];
    this.child = undefined;
  }

  async dispose(): Promise<void> {
    await this.disposeWithOutcome();
  }

  async disposeWithOutcome(): Promise<"clean" | "sigterm" | "sigkill" | "unconfirmed"> {
    let outcome: "clean" | "sigterm" | "sigkill" | "unconfirmed" = "clean";
    if (this.sessionId) {
      try {
        await Promise.race([
          this.cancel(),
          new Promise((_, reject) => setTimeout(() => reject(new Error("cancel timeout")), 2000))
        ]);
      } catch (err) {
        this.logger.warn({ err }, "cancel during dispose timed out or failed");
      }
    }
    const child = this.child;
    if (child && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      const exited = child.exitCode != null || child.signalCode != null;
      // A bridge slot reports a stop asked for here as "killed", not as an exit,
      // so nothing that watches for a crash hears it.
      let killed = false;
      let unwatch: (() => void) | undefined;
      const exitPromise = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.once("error", () => resolve());
        unwatch = (child as { onKilled?: (done: () => void) => () => void })
          .onKilled?.(() => { killed = true; resolve(); });
      });

      // Production children are bridge slots; the bridge's sessiond owns the
      // real process group, so a kill here is a request to it (#593).
      try {
        child.kill("SIGTERM");
        outcome = "sigterm";
      } catch {
        /* ignore */
      }

      // Wait up to 3 seconds for graceful exit
      let limit: ReturnType<typeof setTimeout> | undefined;
      if (!exited) {
        await Promise.race([
          exitPromise,
          new Promise((resolve) => { limit = setTimeout(resolve, 3000); })
        ]);
      }
      clearTimeout(limit);
      unwatch?.();

      // The bridge owns escalation even after this controller stops waiting.
      if (!killed && child.exitCode === null && child.signalCode === null) {
        if (unwatch) outcome = "unconfirmed";
        else {
          try {
            child.kill("SIGKILL");
            outcome = "sigkill";
          } catch { /* ignore */ }
        }
      } else if (child.exitCode !== null && child.signalCode === null) {
        outcome = "clean";
      }
    }
    this.transportConnection?.close();
    this.transportConnection = undefined;
    this.connection = undefined;
    this.sessionId = undefined;
    this.sessionInfo = undefined;
    this.sessionConfigOptions = [];
    this.child = undefined;
    await this.flushBetweenTurns();
    return outcome;
  }

  // --- internals ---

  private requireConnection(): ClientSideConnection {
    if (!this.connection) throw new Error("AgentRuntime not started");
    return this.connection;
  }

  private requireSessionId(): string {
    if (!this.sessionId) throw new Error("No active session");
    return this.sessionId;
  }

  /** Post what arrived between turns, before the next message or letting the agent go. */
  private async flushBetweenTurns(): Promise<boolean> {
    if (!this.betweenTurns || !this.turnEnded || this.turn) return false;
    // Frames the bridge has just replayed may still be on their way to the queue.
    await new Promise<void>(resolve => setImmediate(resolve));
    await this.sessionUpdates.idle();
    return this.betweenTurns.end();
  }

  private async emit(event: AgentEvent): Promise<void> {
    this.touchActivity();
    if (this.betweenTurns && this.turnEnded && !this.turn) {
      const late = this.lateTurn !== undefined;
      if (event.kind === "agent-text" || event.kind === "agent-file") {
        if (this.betweenTurns.feed(event, late)) {
          // Only the agent: cancel() would also abort a turn that is starting. Sent in the same tick
          // as the `!this.turn` check, so it is on the wire before that turn's prompt.
          void this.connection?.cancel({ sessionId: this.sessionId! })
            .catch(err => this.logger.warn({ err }, "cancel after loop failed"));
        }
        this.onResumedOutput?.();
        return;
      }
      if (event.kind === "tool-start") this.betweenTurns.feed(event, late);
    }
    if (!this.eventHandler) return;
    try {
      for (const message of this.pendingRecoveryNotices.splice(0)) {
        await this.eventHandler({ kind: "recovery", message });
      }
      await this.eventHandler(event);
    } catch (err) {
      this.logger.error({ err, event }, "event handler failed");
    }
  }

  private touchActivity(): void {
    this.lastActivityMs = Date.now();
  }

  /** True when the accumulated echoed user text matches the in-flight prompt —
   *  i.e. the replay stream has reached the current turn's boundary and what
   *  follows is the live response.
   *
   *  Robust to the ways a wrapper mangles the echo (#64): whitespace is
   *  normalized before comparing, so a reformatted (re-wrapped, newline-collapsed)
   *  multi-line prompt still matches; and beyond exact/suffix matching we accept a
   *  stable PREFIX of the prompt appearing in the echo. The prefix path is what
   *  survives a `watchFeedback` handoff, whose sent prompt has a standing
   *  instruction appended (`applyWatchFeedback`) that the wrapper may echo back
   *  reworded — a differing TAIL must not defeat the boundary. The prefix is long
   *  enough (`RESUME_ECHO_MIN_PREFIX`) to stay distinctive from prior turns. */
  private resumeEchoMatchesPrompt(): boolean {
    const want = normalizeEcho(this.resumePromptText ?? "");
    if (!want) return false;
    const got = normalizeEcho(this.resumeEchoBuffer);
    if (!got) return false;
    if (got === want || got.endsWith(want)) return true;
    // Fall back to a stable leading prefix so an appended/reworded tail (or any
    // divergence past the prompt's opening) doesn't defeat the boundary.
    const prefix = want.slice(0, Math.min(want.length, RESUME_ECHO_PREFIX_LEN));
    return prefix.length >= RESUME_ECHO_MIN_PREFIX && got.includes(prefix);
  }

  private handleGrokSessionUpdate(params: unknown): Promise<void> {
    const notification = objectRecord(params);
    // Grok replays this extension alongside ordinary updates during session/load.
    if (this.profile.id !== "grok" || this.loadReplayInProgress ||
        typeof notification?.sessionId !== "string" || notification.sessionId !== this.sessionId) {
      return Promise.resolve();
    }
    const update = objectRecord(notification.update);
    let state: string;
    switch (update?.sessionUpdate) {
      case "auto_compact_started": state = "Compacting memory…"; break;
      case "auto_compact_completed": state = "Compaction complete · continuing…"; break;
      case "auto_compact_cancelled": state = "Compaction cancelled"; break;
      case "auto_compact_failed":
        state = typeof update.error === "string" ? `Compaction failed: ${update.error}` : "Compaction failed";
        break;
      default: return Promise.resolve();
    }
    return this.sessionUpdates.run(() => this.emit({ kind: "agent-state", state }));
  }

  /** True when `text` starts with a slash command this session's agent advertised. */
  advertisesCommand(text: string): boolean {
    const name = slashCommandName(text);
    return name !== undefined && this.commandNames.has(name);
  }

  private handleSessionUpdate(update: SessionUpdate, sessionId = this.sessionId): Promise<void> {
    // The first list can arrive before session/new replies, so it is keyed by the notification's id.
    if (update.sessionUpdate === "available_commands_update") {
      const names = update.availableCommands.map((command) => command.name);
      this.commandNames = new Set(names);
      if (sessionId) this.onCommands?.(sessionId, names);
    }
    const evidence = this.receivingSubmission;
    if (evidence && !evidence.observedUpdateTypes.includes(update.sessionUpdate)) {
      evidence.observedUpdateTypes.push(update.sessionUpdate);
      void this.publishSubmission(evidence);
    }
    // Noted on arrival: resume-replay handling can drop the message carrying it.
    const fallback = objectRecord(objectRecord(update._meta)?.[SEAM_AGY_STDOUT_FALLBACK_META]);
    // Refuse only malformed/foreign telemetry. The answer and existing caveat
    // still flow; neither prose nor an unrelated adapter can assert this fact.
    if ((this.profile.harness === "agy" || this.profile.id === "agy") &&
        (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") &&
        typeof fallback?.code === "string" && permitsAgyStdoutFallback(fallback.code)) {
      void this.emit({ kind: "agy-stdout-fallback", code: fallback.code });
    }
    // Process updates one at a time, in arrival order. See `sessionUpdates`.
    return this.sessionUpdates.run(() => this.handleSessionUpdateInner(update));
  }

  private async handleSessionUpdateInner(update: SessionUpdate): Promise<void> {
    // Resume-replay gate — active ONLY on the cold-resume path (both flags
    // false on warm turns, so this is a no-op there). Runs before any `emit()`
    // so replayed history is dropped in the runtime, not merely hidden
    // downstream: a caller streams/flushes agent-text as it arrives and cannot
    // un-post an already-flushed replay line. See the resume-replay fields.
    if (this.loadReplayInProgress) {
      // Wrapper replays history synchronously during loadSession. Everything
      // emitted in that window is prior conversation, not a live turn.
      if (
        update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "user_message_chunk"
      ) {
        this.replayLoadedDuringLoad = true;
      }
      if (
        REPLAY_SUPPRESSIBLE.has(update.sessionUpdate) ||
        update.sessionUpdate === "user_message_chunk"
      ) {
        return; // drop replayed content; usage/model/mode fall through below
      }
    } else if (this.suppressResumeReplay) {
      if (update.sessionUpdate === "user_message_chunk") {
        // A user-message boundary in the replay stream. Its very arrival proves
        // this prompt IS a replay preamble, so any leading agent content we held
        // (before knowing that) is stale history — drop it, never emit. The
        // current prompt echoed back marks the START of the live turn; a prior
        // (replayed) user message marks more history to drop. Re-evaluate which
        // segment we're in on every boundary; never emit the echo itself.
        this.resumeSawUserEcho = true;
        this.resumePreEchoBuffer = [];
        this.resumeEchoBuffer += textFromContent(update.content) ?? "";
        this.resumeLiveSegment = this.resumeEchoMatchesPrompt();
        return;
      }
      if (REPLAY_SUPPRESSIBLE.has(update.sessionUpdate)) {
        if (this.resumeLiveSegment) {
          if (!this.resumeSawUserEcho) {
            // Leading agent content on a resumed first prompt, before any user
            // echo: not yet decidable as live or replay. Hold it — if a boundary
            // echo follows it is replay (dropped above); if the prompt ends with
            // no echo it is a genuinely un-echoed live turn (flushed on teardown).
            this.resumePreEchoBuffer.push(update);
            return;
          }
          // Post-boundary live content — fall through to dispatch.
        } else {
          return; // replayed agent text / thought / tool call before the boundary
        }
      }
      // Live suppressible content (post-boundary) falls through to the switch;
      // usage/model/mode always fall through.
    }

    await this.dispatchSessionUpdate(update);
  }

  /** Route a session update to its downstream event(s). Split out from the
   *  resume-replay gate in `handleSessionUpdateInner` so buffered pre-echo
   *  content can be replayed through the SAME path on the fail-safe flush (a
   *  resumed first prompt that never echoes must still emit — see the flush in
   *  `prompt()`'s teardown). */
  private async dispatchSessionUpdate(update: SessionUpdate): Promise<void> {
    const failure = readSessionFailure(update);
    if (failure) this.logger.warn({ agentId: this.profile.id, ...failure }, "ACP session failure update");
    // Show a warning's own text, or a turn waiting on a retry just looks busy (#1519).
    // Adapters file their one-off notices under "unknown"; the other warnings are retries.
    if (failure?.severity === "warning") {
      await this.emit({ kind: "notice", agent: this.profile.id, severity: "warning",
        title: failure.title, description: failure.details ?? null,
        ...(failure.category !== "unknown" ? { retry: true as const } : {}) });
    }
    switch (update.sessionUpdate) {
      case "notice": {
        const notice = {
          agent: this.profile.id,
          severity: update.severity,
          title: update.title,
          description: update.description ?? null,
        };
        const level = update.severity === "error" ? "error" : update.severity === "warning" ? "warn" : "info";
        this.logger[level](notice, "ACP session notice");
        const retry = (update._meta as { seam?: { retry?: unknown } } | undefined)?.seam?.retry === true;
        await this.emit({ kind: "notice", ...notice, ...(retry ? { retry } : {}) });
        return;
      }
      case "agent_message_chunk": {
        const content = update.content.type === "text" && this.providerReplyGate
          ? { ...update.content, text: this.providerReplyGate.push(update.content.text, update.messageId) } : update.content;
        if (content.type === "text" && !content.text) return;
        const fromCli = this.profile.id === "copilot" && isCopilotCliLine(update);
        if (!fromCli && isSessionRecoveryProgress({ ...update, content })) this.recoveryProgress?.();
        await this.handleContentBlock(content, "message", {
          messageId: update.messageId ?? undefined,
          ...(fromCli ? { fromCli } : {}),
        });
        return;
      }
      case "agent_thought_chunk": {
        const text = textFromContent(update.content);
        if (isSessionRecoveryProgress(update)) this.recoveryProgress?.();
        if (text) await this.emit({ kind: "agent-thought", text });
        return;
      }
      case "tool_call": {
        if (isSessionRecoveryProgress(update)) this.recoveryProgress?.();
        await this.emit({
          kind: "tool-start",
          toolCallId: update.toolCallId,
          title: toolActivityLabel(update),
          kindLabel: update.kind,
        });
        if (Array.isArray(update.content)) {
          for (const tc of update.content) await this.handleToolCallContent(tc);
        }
        return;
      }
      case "tool_call_update": {
        if (isSessionRecoveryProgress(update)) this.recoveryProgress?.();
        await this.emit({
          kind: "tool-update",
          toolCallId: update.toolCallId,
          status: update.status ?? undefined,
          title: update.title ?? undefined,
        });
        if (Array.isArray(update.content)) {
          for (const tc of update.content) await this.handleToolCallContent(tc);
        }
        return;
      }
      case "current_mode_update": {
        // Claude also changes mode itself (plan approval, model fallback).
        if (this.profile.harness === "claude" && this.sessionInfo) {
          this.sessionInfo = { ...this.sessionInfo, currentModeId: update.currentModeId };
        }
        await this.emit({ kind: "mode-changed", modeId: update.currentModeId });
        return;
      }
      case "config_option_update": {
        // Track current model if present in the new options.
        const opts = (update as unknown as { configOptions?: unknown })
          .configOptions;
        if (Array.isArray(opts)) {
          this.sessionConfigOptions = opts as SessionConfigOption[];
        }
        const currentModel = extractCurrentModel(opts);
        if (currentModel && this.sessionInfo) {
          this.sessionInfo = {
            ...this.sessionInfo,
            currentModelId: currentModel,
          };
          await this.emit({ kind: "model-changed", modelId: currentModel });
        }
        await this.emit({ kind: "config-options", options: opts });
        const meta = (update as unknown as { _meta?: Record<string, unknown> | null })._meta;
        const catalog = meta?.[SEAM_AGY_CATALOG_REFRESH_META];
        if (catalog && this.onCatalogRefresh) {
          try {
            await this.onCatalogRefresh(typeof catalog === "object" ? catalog as unknown as AdapterCatalogCandidate : undefined);
          } catch (err) {
            // Blast radius: refuse only this catalog publication. The live AGY
            // session and its conservative in-session sizing keep working.
            this.logger.warn({ err }, "adapter catalog refresh signal failed");
          }
        }
        return;
      }
      case "usage_update": {
        const u = update as unknown as { used?: number; size?: number };
        if (typeof u.used === "number" && typeof u.size === "number" && u.size > 0) {
          this.observedContextUsed = Math.max(this.observedContextUsed ?? 0, u.used);
          await this.emit({ kind: "usage-update", used: u.used, size: u.size });
        }
        return;
      }
      default:
        // user_message_chunk, plan, session_info_update — currently ignored.
        return;
    }
  }

  /**
   * Inspect a single ContentBlock from an `agent_message_chunk` and emit the
   * right downstream event (text or file). Logs every non-text block at debug
   * level so we can observe what real agents actually send.
   */
  private async handleContentBlock(
    content: unknown,
    source: "message" | "tool",
    extra: { messageId?: string; fromCli?: true } = {}
  ): Promise<void> {
    if (!content || typeof content !== "object") return;
    const block = content as { type?: string };

    if (block.type === "text") {
      const text = (block as { text?: string }).text;
      if (typeof text === "string" && text.length > 0) {
        if (text === "Compacting...") {
          await this.emit({ kind: "agent-state", state: "Compacting memory…" });
          return;
        }
        if (source === "tool") {
          // Tool stdout/stderr (curl progress, file dumps, exit codes) is
          // NOT a model reply — never post it to chat, and don't scan it
          // for file paths either: that would upload every doc the agent
          // reads. Files the agent *produces* are caught by scanning the
          // assistant's message text below.
          return;
        }
        await this.emit({
          kind: "agent-text",
          text,
          ...(extra.messageId ? { messageId: extra.messageId } : {}),
          ...(extra.fromCli ? { fromCli: extra.fromCli } : {}),
        });
      }
      return;
    }

    this.logger.info(
      { source, blockType: block.type },
      "non-text content block from agent"
    );

    const file = blockToFile(block);
    if (file) {
      await this.emit({ kind: "agent-file", source, ...file });
      return;
    }

    if (block.type === "resource_link") {
      // Surface as inline text so users see it in the chat. Easier than
      // building a separate UI for it.
      const text = resourceLinkText(block as { name?: string; uri?: string }, source === "tool" ? "tool" : "agent");
      if (!text) return;
      await this.emit({
        kind: "agent-text",
        text,
        fromLink: true,
        ...(extra.messageId ? { messageId: extra.messageId } : {}),
      });
    }
  }

  /** Inspect a ToolCallContent entry; only the "content" variant interests us. */
  private async handleToolCallContent(tc: unknown): Promise<void> {
    if (!tc || typeof tc !== "object") return;
    const t = tc as { type?: string; content?: unknown };
    // Trace what shape arrives from each tool — invaluable for figuring out
    // why an MCP server's image / file output isn't surfacing as an upload.
    const inner = (t.content as { type?: string } | undefined)?.type;
    this.logger.debug(
      { tcType: t.type, contentType: inner },
      "tool_call content entry"
    );
    if (t.type !== "content") {
      // diff / terminal — handled elsewhere or ignored for now.
      return;
    }
    await this.handleContentBlock(t.content, "tool");
  }

  private buildSessionInfo(
    result: import("@agentclientprotocol/sdk").NewSessionResponse
  ): SessionInfo {
    return {
      sessionId: result.sessionId,
      availableModels: this.toAvailableModels(result.configOptions),
      currentModelId: this.toCurrentModelId(result.configOptions),
      availableModes: this.toAvailableModes(result.modes),
      currentModeId: this.toCurrentModeId(result.modes),
    };
  }

  /** Locate the model selector among the agent's session config options
   *  (ACP 1.x: models moved from a dedicated `models` field into
   *  `configOptions` with category/id "model"). */
  private findModelOption(
    configOptions:
      | ReadonlyArray<import("@agentclientprotocol/sdk").SessionConfigOption>
      | null
      | undefined
  ): import("@agentclientprotocol/sdk").SessionConfigOption | undefined {
    if (!configOptions) return undefined;
    return configOptions.find((o) => o.category === "model" || o.id === "model");
  }

  private toAvailableModels(
    configOptions:
      | ReadonlyArray<import("@agentclientprotocol/sdk").SessionConfigOption>
      | null
      | undefined
  ): ReadonlyArray<AvailableModel> {
    // Runtime-advertised options are execution evidence only. Operational UI
    // enumeration comes exclusively from ModelCatalogService.
    const opt = this.findModelOption(configOptions);
    if (!opt || opt.type !== "select") return [];
    return flattenConfigSelectOptions(opt.options).map((o) => ({
      modelId: o.value,
      name: o.name,
    }));
  }

  private toCurrentModelId(
    configOptions:
      | ReadonlyArray<import("@agentclientprotocol/sdk").SessionConfigOption>
      | null
      | undefined
  ): string | undefined {
    const opt = this.findModelOption(configOptions);
    if (!opt || opt.type !== "select") return undefined;
    return typeof opt.currentValue === "string" ? opt.currentValue : undefined;
  }

  private toAvailableModes(
    modes: import("@agentclientprotocol/sdk").NewSessionResponse["modes"]
  ): ReadonlyArray<AvailableMode> {
    if (!modes) return [];
    const list = (modes as { availableModes?: Array<AvailableMode> })
      .availableModes;
    return Array.isArray(list) ? list : [];
  }

  private toCurrentModeId(
    modes: import("@agentclientprotocol/sdk").NewSessionResponse["modes"]
  ): string | undefined {
    if (!modes) return undefined;
    return (modes as { currentModeId?: string }).currentModeId;
  }
}

/** Session-update kinds that carry a turn's OUTPUT (assistant text, reasoning,
 *  tool activity) and so must be dropped while replaying resume history. Usage,
 *  model, mode and config updates are deliberately excluded — they are state,
 *  not turn output, and are preserved even during suppression. */
const REPLAY_SUPPRESSIBLE: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
]);

/** Longest leading slice of the prompt compared against the echo in the prefix
 *  fallback of `resumeEchoMatchesPrompt`. Comfortably longer than any appended
 *  boilerplate's prefix reach, so the compared span stays within the operator's
 *  own prompt text. */
const RESUME_ECHO_PREFIX_LEN = 200;
/** Minimum prefix length for the prefix fallback to fire. Short prompts fall back
 *  to exact/suffix matching (already whitespace-normalized); the loose prefix
 *  match only engages once there's enough text to be distinctive from prior
 *  replayed turns, avoiding false boundaries. */
const RESUME_ECHO_MIN_PREFIX = 40;

/** Collapse all whitespace runs to single spaces and trim, so a prompt echoed
 *  back re-wrapped / newline-collapsed still compares equal to what was sent. */
function normalizeEcho(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function textFromContent(content: unknown): string | undefined {
  if (!content || typeof content !== "object") return undefined;
  const c = content as { type?: string; text?: string };
  if (c.type === "text" && typeof c.text === "string") return c.text;
  return undefined;
}

function extractCurrentModel(options: unknown): string | undefined {
  if (!Array.isArray(options)) return undefined;
  const modelOpt = options.find(
    (o): o is { id?: string; currentValue?: string } =>
      typeof o === "object" &&
      o !== null &&
      (o as { id?: string }).id === "model"
  );
  return modelOpt?.currentValue;
}

export { RequestError };
