import path from "node:path";
import { detectSessionReset } from "./config-mutation.js";
import { fastModeNeedsFreshSession } from "./fast-mode.js";
import { AgentRuntime, type SavedSettings, type BetweenTurnsOutput, type BridgeHealthSource } from "../agents/agent-runtime.js";
import {
  UNKNOWN_AGENT_IDENTITY,
  asRemoteCatalogAdapter,
  type AgentAdapter,
  type AgentClientMetadata,
  type CatalogModelEvidence,
  type ThreadIdentity,
  type BridgeSlotHealth,
  isRemoteRecoverySnapshot,
} from "@seam/adapters";
import type { Logger } from "../lib/logger.js";
import type { SessionStore, SessionBindingChange } from "./session-store.js";
import type { SessionRecord, SessionConfigState, PermissionPolicyMode, StatusCardStyle, KeptSettings } from "./types.js";
import { defaultMessagesWhileBusy, defaultSessionConfig, resolvePermissionMode } from "./types.js";
import { makeSessionId } from "./session-store.js";
import { resolveChannelPreset, resolveThreadLocation } from "../config.js";
import { formatAgentAtLocation } from "./location.js";
import type { ChannelPreset, ThreadPreset } from "../config.js";
import { retiredAgentMessage } from "./retired-agents.js";
import { GROK_DISABLED_MESSAGE, assertGrokEnabled, isGrokDisabled } from "./parked-agents.js";
import { lacksEffort, resolveForStart, type ModelCatalogService } from "./model-catalog/service.js";
import { controllerMetadataAdapter } from "../agents/controller-metadata.js";
import type { CatalogEffort } from "@seam/adapters";

import type { SeamTokenRegistry } from "./mcp/token-registry.js";
import type {
  CompleteElicitationNotification,
  CreateElicitationRequest,
  CreateElicitationResponse,
  McpServer,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import type { ElicitationRequestContext } from "./elicitation/types.js";
import { handleElicitationWithPermissionPolicy } from "./elicitation/approval-policy.js";
import {
  planSeamMcpInjection,
  spawnRemoteSlot,
  DEFAULT_REMOTE_RUNG1_POLICY,
  type MuxHandle,
} from "./remote-spawn.js";
import { planModelFallbacks, type ModelFallbackPlan } from "./model-fallback.js";
import type { ModelMetadataStore } from "./model-metadata/store.js";
import { matchesContextBudget, validContextUsage } from "./context-budget.js";
import { acquireWithModelFallback, matchingModelAcquisition } from "./model-acquisition.js";
import { executionIdentity, parseExecutionIdentity, type ExecutionIdentity } from "./dispatch/execution-identity.js";

export class DefaultAgentUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DefaultAgentUnavailableError";
  }
}

/**
 * Wiring for the per-session seam-MCP surface. The token identifies the
 * Discord session, not the ACP subprocess — start reuses it (reuseToken) so
 * Grok HTTP MCP reconnects after redeploy still resolve. `getPort` is
 * late-bound because the shared server binds after the router is constructed.
 */
export interface SeamMcpWiring {
  registry: SeamTokenRegistry;
  getPort: () => number | undefined;
  /** Full MCP URL for a non-local bridge spawn; never 127.0.0.1 when that is local-only. */
  getPublicUrl?: () => string | undefined;
  /** True when this session's agent process runs on a bridge (#84/#575). */
  isBridgeSession?: (sessionId: string) => boolean;
  /**
   * Hub helper: mint X-Seam-Session + execution-host-reachable MCP URL.
   * Local receives loopback; remote hosts receive the public URL.
   */
  mcpServersForBridgeSpawn?: (sessionId: string) => McpServer | undefined;
  /** Mux of the connected bridge this session is bound to, if any. */
  muxForSession?: (sessionId: string) => (MuxHandle & Partial<BridgeHealthSource>) | undefined;
  /** Connection selected by execution location, independent of a live session's map. */
  muxForLocation?: (location: string) => (MuxHandle & Partial<BridgeHealthSource>) | undefined;
  /**
   * Bind `sessionId` to its execution bridge. Local is a real bridge (#575).
   */
  bindSessionLocation?: (sessionId: string, location: string) => void;
}

/** Execution transport is required even when the optional MCP tools are off. */
export type ExecutionBridgeWiring = Required<Pick<SeamMcpWiring, "isBridgeSession" | "muxForLocation">> & Pick<SeamMcpWiring, "muxForSession">;

/** Inputs `startRuntime` uses to construct and spawn an AgentRuntime. */
export interface RuntimeSpawnPlan {
  agentId: string;
  /** Exact catalog binding host; never inferred again after planning. */
  location: string;
  profile: AgentAdapter;
  model: string;
  /** Conservative capacity floor until this runtime observes its own usage. */
  fallbackContextTokens?: number | null;
  effort?: string;
  /** Set when `model` lacks the saved level and starts on its default instead. */
  effortFallback?: { model: string; saved: string; used: string };
  effortDescriptor?: CatalogEffort;
  /** Claude Fast mode (#37). Only ever true when the profile declares Fast —
   *  the live session's advertised options are still the final authority. */
  fastMode: boolean;
  cwd: string;
  mcpServers: McpServer[];
  bridgeHealth?: Partial<BridgeHealthSource>;
  spawnChild: (
    model?: string,
    effort?: string
  ) => ReturnType<AgentAdapter["spawn"]> | Promise<ReturnType<AgentAdapter["spawn"]>>;
}

export type AskUserFn = (
  record: SessionRecord,
  req: RequestPermissionRequest,
  context: { requestId: string | number | null; signal: AbortSignal }
) => Promise<RequestPermissionResponse>;
export type ElicitUserFn = (
  record: SessionRecord,
  request: CreateElicitationRequest,
  context: ElicitationRequestContext
) => Promise<CreateElicitationResponse>;
export type CompleteElicitationFn = (
  record: SessionRecord,
  notification: CompleteElicitationNotification
) => Promise<void>;
export type CancelElicitationsFn = (
  record: SessionRecord,
  reason: "cancelled" | "interrupted",
  detail: string
) => Promise<void>;

export type UnattachedSlots = {
  /** Stops the thread's leftover slots, busy ones only if `stopBusy`. `busy`: one was left running. */
  retire(record: SessionRecord, stopBusy: boolean): Promise<{ busy: boolean }>;
  /** `beforeAttach` runs right before attaching, with nothing awaited in between. */
  reattachBusy(record: SessionRecord, beforeAttach?: () => void): Promise<boolean>;
  /** The thread's host, when it is disconnected and a reply is still due from it. */
  offlineReplyHost(record: SessionRecord, location?: string): string | undefined;
};

export type SessionInvalidationOptions = {
  clearStartFailure?: boolean;
  /** #580: positive operator intent that the outgoing ACP conversation is
   * being replaced. Omitting it keeps timeout/finalizer/eviction work eligible
   * for recovery and warning; `clearAcpSession` alone is not this evidence. */
  operatorIntent?: "replace-session";
  /** Release the controller side of an explicitly replaced reply on an absent host. */
  leaveOfflineReply?: boolean;
  /** A person's switch or folder change: stop a slot nothing is attached to even mid-turn. */
  stopUnattached?: boolean;
  /** The conversation being left, when the thread already names the new one. */
  outgoingSessionId?: string;
} & ({ clearAcpSession: true; bindingChange: SessionBindingChange }
  | { clearAcpSession?: false; bindingChange?: never });

/**
 * Which configuration layer supplied an effective value. Mirrors the precedence
 * the runtime actually applies in `startRuntime`: a channel/thread preset (the
 * presets-file source of truth) wins over the DB-backed session config, which
 * wins over the bot-wide default. This provenance is the genuinely useful part
 * of `config_describe` (#58 P1): it answers "why is my cwd/model wrong?" — and
 * it is the same machinery every future mutation response needs for the
 * silent-no-op traps (report the EFFECTIVE value + which layer won, not the
 * value that was requested).
 */
export type ConfigLayer =
  | "thread preset"
  | "channel preset"
  | "session config"
  | "default";

export interface ResolvedSetting<T> {
  value: T;
  source: ConfigLayer;
}

/**
 * Cwd ownership (#207).
 *
 * `record.repoPath` is a session-scope overlay, not the thread's working
 * directory. Effective cwd is:
 *
 *   1. explicit session overlay (`repoPath` written at session scope)
 *   2. thread-preset cwd
 *   3. channel-preset cwd
 *   4. `defaultCwd` (production: REPOS_ROOT)
 *
 * A session overlay is explicit when `sessionCwdExplicit` is set, or when
 * `repoPath` is a path other than `defaultCwd`. Rows whose `repo_path` was
 * only the `ensureSessionRecord` creation default (`REPOS_ROOT`) are not
 * overlays: they used to permanently shadow a later thread-scope selection.
 */
export function sameResolvedPath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

export function isExplicitSessionCwd(
  repoPath: string | null | undefined,
  defaultCwd: string,
  sessionCwdExplicit?: boolean
): boolean {
  if (!repoPath) return false;
  if (sessionCwdExplicit === true) return true;
  return !sameResolvedPath(repoPath, defaultCwd);
}

export function resolveSessionCwd(opts: {
  repoPath: string | null | undefined;
  sessionCwdExplicit?: boolean;
  threadCwd?: string | null;
  channelCwd?: string | null;
  defaultCwd: string;
}): ResolvedSetting<string> {
  if (isExplicitSessionCwd(opts.repoPath, opts.defaultCwd, opts.sessionCwdExplicit)) {
    return { value: opts.repoPath!, source: "session config" };
  }
  if (opts.threadCwd) {
    return { value: opts.threadCwd, source: "thread preset" };
  }
  if (opts.channelCwd) {
    return { value: opts.channelCwd, source: "channel preset" };
  }
  return { value: opts.defaultCwd, source: "default" };
}

/** Effective, provenance-tagged configuration for one session/thread. */
export interface ConfigDescription {
  sessionId: string;
  channelRef: string;
  parentRef: string | null;
  agent: ResolvedSetting<string>;
  model: ResolvedSetting<string>;
  /** Free-form naming role; null means slot 3 and enumeration are absent. */
  role: ResolvedSetting<string | null>;
  /** `value` is null when no effort applies (agent has none / nothing set). */
  effort: ResolvedSetting<string | null>;
  cwd: ResolvedSetting<string>;
  permission: ResolvedSetting<PermissionPolicyMode>;
  /** Whether the calling channel is locked (read-only over MCP; D2). */
  locked: boolean;
  /**
   * Whether this thread is detached (#80): allowlisted chat, no bot replies,
   * no session bind. `true` is always sourced from the thread preset; `false`
   * is the default (attached). Not a channel-level flag.
   */
  detached: ResolvedSetting<boolean>;
  /**
   * Outbound TTS for this thread. Default off. Thread-preset only.
   */
  tts: ResolvedSetting<boolean>;
  /** Per-thread Gemini TTS voice. `null` = env default (usually Kore). */
  ttsVoice: ResolvedSetting<string | null>;
  ttsPace: ResolvedSetting<"slow" | "natural" | "fast" | "faster">;
  ttsStyle: ResolvedSetting<"neutral" | "warm" | "clear">;
  /**
   * Host binding (D10 / #86). `local` is the default when the thread preset
   * omits `location`. Always a ResolvedSetting so config_describe can show it.
   */
  location: ResolvedSetting<string>;
  /** Operational catalog provenance used by this effective selection. */
  catalog: {
    state: "ready" | "stale" | "warming" | "drift";
    generation: number | null;
    source: string | null;
    fetchedAt: string | null;
    /**
     * The SELECTED model's per-model description/evidence (#236), read
     * cache-only from the published generation. This is the production
     * inspection path config_describe / status / audit render, so provenance is
     * visible where a human actually looks instead of only inside the snapshot.
     * Evidence was screened by the portable parser before persistence, so it is
     * safe to render.
     */
    model: {
      id: string;
      description: string | null;
      evidence: ReadonlyArray<CatalogModelEvidence>;
    } | null;
  };
  /**
   * Preamble riders (#90). Channel and thread riders STACK (channel first,
   * then thread) — they are not a single-winner overlay. `describeConfig`
   * therefore reports both raw strings rather than a ResolvedSetting.
   * The visual editor writes the **thread** rider only.
   */
  rider?: { channel?: string; thread?: string };
  /**
   * Set when a preset requested an effort level the resolved agent cannot honor
   * (Trap 2). The preset value is silently dropped at runtime; surfacing it here
   * keeps `config_describe` from reporting a personality the agent won't deliver.
   */
  effortIgnoredNote?: string;
  /**
   * Status-card layout (#96 / channel inherit). Session overlay wins, then
   * thread preset, then channel preset, then `"full"`. Read at render time so
   * a channel change applies to existing threads with no per-thread re-apply.
   */
  statusCardStyle: ResolvedSetting<StatusCardStyle>;
  /**
   * Random GIF thumbnail on the simple status card. Same precedence as
   * statusCardStyle. Default `false`.
   */
  simpleCardGif: ResolvedSetting<boolean>;
  /** OR-composed session/thread/channel opt-out from automatic thread naming. */
  disableThreadPrefix: ResolvedSetting<boolean>;
  /**
   * Per-session opt-in, distinct from model and effort. Default false;
   * the live session must advertise the profile's option before it can apply.
   */
  fastMode: ResolvedSetting<boolean>;
  fastModeDescriptor?: import("@seam/adapters").FastModeDescriptor;
  messagesWhileBusy?: ResolvedSetting<"interrupt" | "queue" | "inbox">;
}

/** Preview inherited or explicitly selected values through the same resolver. */
export interface ConfigResolution {
  inherit?: boolean;
  agent?: string;
  model?: string;
  effort?: string | null;
  location?: string;
  /** Presets about to be saved, in place of the loaded ones. */
  presets?: { channelPresets: Map<string, ChannelPreset>; threadPresets: Map<string, ThreadPreset> };
}

/** Layout the status card should render. Always `"full"` or `"simple"`. */
export function statusCardStyleForRender(d: ConfigDescription): StatusCardStyle {
  return d.statusCardStyle?.value === "simple" ? "simple" : "full";
}

/** Whether the simple card should show a random GIF thumbnail. */
export function simpleCardGifForRender(d: ConfigDescription): boolean {
  return d.simpleCardGif?.value === true;
}

/**
 * Holds one AgentRuntime per chat session id, with:
 *  - a per-session creation lock so two concurrent messages don't both spawn
 *    new agents
 *  - a 30-second cooldown after a failed start so we don't hammer a broken
 *    agent
 *
 * This is a port of the runtime-management bits of SessionRuntimeManager.cs.
 */
/**
 * How long to wait for the cancel SIGNAL itself before proceeding (#581).
 *
 * ACP `session/cancel` is a notification, and `AgentRuntime.cancel()` also
 * awaits elicitation cancellation. Neither is bounded by the protocol, so a
 * hung connection makes the await permanent. `dispose()` has raced this call
 * at 2s since it was written; this matches it so abortTurn can always reach
 * its escalation.
 */
export const CANCEL_SIGNAL_TIMEOUT_MS = 2000;

/** The step of a waiting change that only restarts the process. */
const reloadOnly = async (): Promise<void> => {};

export class SessionRouter {
  private readonly logger: Logger;
  private readonly store: SessionStore;
  private readonly profileById: Map<string, AgentAdapter>;
  private readonly profileIds?: (location: string) => Iterable<string>;
  private readonly profileCatalog?: (id: string, location: string) => AgentAdapter["catalog"] | undefined;
  private readonly profileSessions?: (id: string, location: string) => AgentAdapter["sessionManager"];
  private readonly modelCatalog: ModelCatalogService;
  private readonly profileMetadata?: (id: string, location: string, retained?: boolean) => AgentClientMetadata | undefined;
  private readonly claudeSessionOptions?: AgentClientMetadata["claudeSessionOptions"];
  private readonly modelMetadata?: Pick<ModelMetadataStore, "getAll">;
  private readonly defaultAgentId: string;
  private readonly defaultPermissionMode: PermissionPolicyMode;
  private readonly defaultPermissionModes: ReadonlyMap<string, PermissionPolicyMode>;
  private readonly mcpServers: McpServer[];
  private readonly seamMcp?: SeamMcpWiring;
  private readonly executionBridge?: ExecutionBridgeWiring;
  private readonly defaultAgentDisabledReason?: string;
  private readonly grokEnabled?: boolean;
  private readonly agyMigrationErrors: ReadonlyMap<string, string>;
  private readonly bindSessionLocationFn?: (sessionId: string, location: string) => void;
  private readonly channelPresets: Map<string, ChannelPreset>;
  private readonly threadPresets: Map<string, ThreadPreset>;
  /** Fallback cwd when no session/thread/channel overlay applies. Production
   *  supplies REPOS_ROOT so a missing overlay is not `process.cwd()`. */
  private readonly defaultCwd: string;
  private askUser?: AskUserFn;
  private elicitUser?: ElicitUserFn;
  private completeElicitation?: CompleteElicitationFn;
  private cancelElicitations?: CancelElicitationsFn;

  private readonly runtimes = new Map<string, AgentRuntime>();
  private readonly runtimeLocations = new WeakMap<AgentRuntime, string>();
  private readonly creationLocks = new Map<string, Promise<AgentRuntime>>();
  private readonly lastStartFailure = new Map<string, { at: number; cause: string }>();
  private readonly startFailureCooldownMs = 30_000;
  /** A retiring runtime stays here until its process tree is fully gone. New
   * turns wait on this barrier before respawning the same durable session. */
  private readonly retirements = new Map<string, Promise<void>>();
  private readonly pendingRuntimeTransitions = new Map<string, {
    apply: (keepSessionOnCwdChange?: boolean) => Promise<void>;
    applying?: Promise<void>;
    reload?: boolean;
    keepSessionOnCwdChange?: boolean;
  }>();
  private readonly runtimeIdleTtlMs: number;
  private readonly turnStalenessBoundMs: number;
  private readonly runtimeIdleSweepMs: number;
  private readonly sessionLoadTimeoutMs: number | undefined;
  private readonly midturnReplyMode: "queue" | "abort" | "inbox";
  private idleReaperTimer?: ReturnType<typeof setInterval>;
  private idleSweepInFlight = false;

  constructor(opts: {
    logger: Logger;
    store: SessionStore;
    profiles: AgentAdapter[];
    modelCatalog: ModelCatalogService;
    profileMetadata?: (id: string, location: string, retained?: boolean) => AgentClientMetadata | undefined;
    claudeSessionOptions?: AgentClientMetadata["claudeSessionOptions"];
    profileIds?: (location: string) => Iterable<string>;
    profileCatalog?: (id: string, location: string) => AgentAdapter["catalog"] | undefined;
    profileSessions?: (id: string, location: string) => AgentAdapter["sessionManager"];
    modelMetadata?: Pick<ModelMetadataStore, "getAll">;
    defaultAgentId: string;
    defaultAgentDisabledReason?: string;
    grokEnabled?: boolean;
    agyMigrationErrors?: ReadonlyMap<string, string>;
    defaultModel: string;
    defaultPermissionMode?: PermissionPolicyMode;
    defaultPermissionModes?: ReadonlyMap<string, PermissionPolicyMode>;
    mcpServers?: McpServer[];
    seamMcp?: SeamMcpWiring;
    executionBridge?: ExecutionBridgeWiring;
    bindSessionLocation?: (sessionId: string, location: string) => void;
    channelPresets?: Map<string, ChannelPreset>;
    threadPresets?: Map<string, ThreadPreset>;
    /**
     * Default cwd when no overlay applies, and the creation-default path
     * treated as a non-overlay on existing rows (#207). Production passes
     * `REPOS_ROOT`.
     */
    defaultCwd?: string;
    /** 0 disables warm-runtime retirement. Production supplies the configured
     * TTL; tests and embedders remain opt-in. */
    runtimeIdleTtlMs?: number;
    runtimeIdleSweepMs?: number;
    /** Test/embedding override forwarded to AgentRuntime. */
    sessionLoadTimeoutMs?: number;
    midturnReplyMode?: "queue" | "abort" | "inbox";
    /** #442: silence past this means a `busy` belief is stale. Derived from
     *  TURN_TIMEOUT_SECONDS by the caller; 0 disables the staleness verdict. */
    turnStalenessBoundMs?: number;
  }) {
    this.logger = opts.logger.child({ comp: "session-router" });
    this.store = opts.store;
    this.profileById = new Map(opts.profiles.map((p) => [p.id, p]));
    this.modelCatalog = opts.modelCatalog;
    this.profileMetadata = opts.profileMetadata;
    this.claudeSessionOptions = opts.claudeSessionOptions;
    this.profileIds = opts.profileIds;
    this.profileCatalog = opts.profileCatalog;
    this.profileSessions = opts.profileSessions;
    this.modelMetadata = opts.modelMetadata;
    this.defaultAgentId = opts.defaultAgentId;
    this.defaultAgentDisabledReason = opts.defaultAgentDisabledReason;
    this.grokEnabled = opts.grokEnabled;
    this.agyMigrationErrors = opts.agyMigrationErrors ?? new Map();
    this.defaultPermissionMode = opts.defaultPermissionMode ?? "ask";
    this.defaultPermissionModes = opts.defaultPermissionModes ?? new Map();
    this.mcpServers = opts.mcpServers ?? [];
    this.seamMcp = opts.seamMcp;
    this.executionBridge = opts.executionBridge ?? (opts.seamMcp?.isBridgeSession && opts.seamMcp.muxForLocation
      ? { isBridgeSession: opts.seamMcp.isBridgeSession, muxForLocation: opts.seamMcp.muxForLocation } : undefined);
    this.bindSessionLocationFn = opts.bindSessionLocation ?? opts.seamMcp?.bindSessionLocation;
    this.channelPresets = opts.channelPresets ?? new Map();
    this.threadPresets = opts.threadPresets ?? new Map();
    this.defaultCwd = opts.defaultCwd ?? process.cwd();
    this.midturnReplyMode = opts.midturnReplyMode ?? "abort";
    this.runtimeIdleTtlMs = Math.max(0, opts.runtimeIdleTtlMs ?? 0);
    this.turnStalenessBoundMs = Math.max(0, opts.turnStalenessBoundMs ?? 0);
    this.runtimeIdleSweepMs = Math.max(
      1_000,
      opts.runtimeIdleSweepMs ?? Math.min(300_000, Math.max(30_000, Math.floor(this.runtimeIdleTtlMs / 4)))
    );
    this.sessionLoadTimeoutMs = opts.sessionLoadTimeoutMs;
  }

  /** Start the unref'd warm-runtime reaper. Durable session rows and ACP ids
   * are never touched; only idle process trees are retired. */
  startIdleReaper(): void {
    if (this.runtimeIdleTtlMs <= 0 || this.idleReaperTimer) return;
    this.idleReaperTimer = setInterval(
      () => void this.sweepIdleRuntimes(),
      this.runtimeIdleSweepMs
    );
    this.idleReaperTimer.unref?.();
    this.logger.info(
      { ttlMs: this.runtimeIdleTtlMs, sweepMs: this.runtimeIdleSweepMs },
      "idle runtime reaper started"
    );
  }

  stopIdleReaper(): void {
    if (this.idleReaperTimer) clearInterval(this.idleReaperTimer);
    this.idleReaperTimer = undefined;
  }

  /**
   * Provide the callback that prompts a real user for an approval decision.
   * Used only when a session's permission policy is "ask". If unset, "ask"
   * behaves like "deny".
   */
  setAskUser(fn: AskUserFn): void {
    this.askUser = fn;
  }

  private betweenTurnsOutput?: (record: SessionRecord) => BetweenTurnsOutput;

  /** Where each thread's runtime sends what its agent writes between turns. */
  setBetweenTurnsOutput(create: (record: SessionRecord) => BetweenTurnsOutput): void {
    this.betweenTurnsOutput = create;
  }

  private unattached?: UnattachedSlots;

  /** Slots outlive the runtime attached to them, for instance across a controller restart. */
  onUnattachedSlots(handlers: UnattachedSlots): void {
    this.unattached = handlers;
  }

  /** Attach to a turn still running where nothing is attached, so a change waits for it.
   * True also while recovery has still to attach it: there is no runtime yet, but don't apply. */
  async reattachBusy(sessionId: string): Promise<boolean> {
    const record = this.store.get(sessionId);
    if (!record || this.runtimes.has(sessionId)) return false;
    return (await this.unattached?.reattachBusy(record)) ?? false;
  }

  /** What to say about a change that waits for a reply on a disconnected host. */
  offlineWaitNote(record: SessionRecord): string | undefined {
    const saved = this.describeConfig(record);
    const destination = saved.location.value;
    const movingFrom = this.waitingOfflineMoveSource(record, destination);
    if (movingFrom) {
      const agent = formatAgentAtLocation(saved.agent.value, destination);
      return `\`${movingFrom}\` is offline, so the move to \`${destination}\` is waiting for the reply still running there. To move now and give up that reply, choose \`${agent}\` again.`;
    }
    const host = this.unattached?.offlineReplyHost(record);
    return host && `Saved. \`${host}\` is offline. The change starts after its current reply finishes. To carry on now, move this thread to another host.`;
  }

  /** An explicit move supersedes a reply still attached to this controller on the old host. */
  isLeavingOfflineReply(record: SessionRecord, previousLocation: string): boolean {
    if (!this.runtimes.get(record.id)?.busy) return false;
    const next = this.describeConfig(record).location.value;
    const host = this.runtimeLocation(record.id) ?? previousLocation;
    return next !== previousLocation && next !== host && this.unattached?.offlineReplyHost(record, host) === host;
  }

  waitingOfflineMoveSource(record: SessionRecord, destination: string): string | undefined {
    const host = this.runtimeLocation(record.id);
    if (host && this.hasPendingRuntimeTransition(record.id) && this.describeConfig(record).location.value === destination
      && this.isLeavingOfflineReply(record, host)) return host;
    return undefined;
  }

  private sessionReplaced?: (channel: { platform: string; id: string }, settled: string[]) => void;

  /** Called after an operator's replacement has retired a session that had work recorded on it. */
  onSessionReplaced(listener: (channel: { platform: string; id: string }, settled: string[]) => void): void {
    this.sessionReplaced = listener;
  }

  setElicitationHandlers(handlers: {
    create: ElicitUserFn;
    complete: CompleteElicitationFn;
    cancel: CancelElicitationsFn;
  }): void {
    this.elicitUser = handlers.create;
    this.completeElicitation = handlers.complete;
    this.cancelElicitations = handlers.cancel;
  }

  /** Host-advertised profiles; the registry supplies metadata, not availability. */
  listProfiles(location = "local"): AgentAdapter[] {
    const ids = this.profileIds?.(location) ?? this.profileById.keys();
    return [...ids].map(id => this.getProfile(id, location)).filter((p): p is AgentAdapter => !!p);
  }

  /** Client metadata from the host and its cache-backed catalog. */
  getProfile(id: string, location = "local", retained = false): AgentAdapter | undefined {
    // Retained-child adoption needs metadata even when new work is disabled.
    if (!retained && isGrokDisabled(id, this.grokEnabled)) return undefined;
    const known = this.profileById.get(id);
    const metadata = this.profileMetadata?.(id, location, retained);
    const snapshot = this.modelCatalog.lookup({ agentId: id, location }).snapshot;
    const cached = !known && !metadata && snapshot ? asRemoteCatalogAdapter(id, snapshot.candidate) : undefined;
    const catalog = this.profileCatalog?.(id, location) ?? cached?.catalog ?? known?.catalog;
    // A lazy catalog fetcher does not establish that the host offers this id.
    if (!known && !metadata && !cached
      && !(catalog && this.profileIds && [...this.profileIds(location)].includes(id))) return undefined;
    const profile = metadata || !known
      ? controllerMetadataAdapter(known ?? cached ?? { id, catalog: catalog! }, metadata, catalog, this.claudeSessionOptions)
      : { ...known, ...UNKNOWN_AGENT_IDENTITY, brand: undefined };
    const manager = this.profileSessions?.(id, location);
    return Object.assign(profile, { sessionManager: manager ?? known?.sessionManager });
  }

  /** #308: resolves only after enforcing the runtime channel allowlist; deleting
   * this check lets any caller resolve a barred agent outside its audit rule.
   * `retained` re-attaches a process that is already running, so it starts nothing. */
  resolveProfileForChannel(
    agentId: string,
    channelId: string | null | undefined,
    location = "local",
    retained = false,
  ): AgentAdapter | undefined {
    if (!retained) this.assertAgentAllowedForChannel(agentId, channelId);
    return this.getProfile(agentId, location, retained);
  }

  /** #308: protects every agent resolution from a prohibited channel; deleting
   * it lets a restricted agent run outside its audited allowlist. */
  assertAgentAllowedForChannel(agentId: string, channelId: string | null | undefined): void {
    const lookup = this.store.lookupAgentChannelRestriction(agentId);
    if (lookup.state === "absent" || lookup.state === "cleared") return;
    const actual = channelId?.trim() || "(no channel)";
    // #308: protects a corrupted current rule from failing open; deleting it
    // lets an unreadable restriction silently permit the agent to run.
    if (lookup.state === "unreadable") {
      throw new Error(
        `Refused: agent "${agentId}" cannot run in channel "${actual}" because its channel rule is unreadable.`
      );
    }
    const { rule } = lookup;
    if (rule.allowedChannelIds.includes(actual)) return;
    throw new Error(
      `Refused: agent "${agentId}" cannot run in channel "${actual}". ` +
        `Rule: "${agentId}" is allowed only in channel(s): ${rule.allowedChannelIds.join(", ")}.`
    );
  }

  /** Record-bound variant so thread turns consistently use their parent
   * channel (or the channel itself when not threaded). */
  assertAgentAllowedForRecord(record: SessionRecord, agentId: string): void {
    this.assertAgentAllowedForChannel(agentId, record.parentRef ?? record.channelRef);
  }

  /** Missing or retired ids are reported without controller-local availability rules. */
  unregisteredAgentMessage(agentId: string, fallback: string): string {
    if (isGrokDisabled(agentId, this.grokEnabled)) return GROK_DISABLED_MESSAGE;
    return retiredAgentMessage(agentId) ?? fallback;
  }

  unregisteredAgentSessionMessage(agentId: string, fallback: string): string {
    if (isGrokDisabled(agentId, this.grokEnabled)) return GROK_DISABLED_MESSAGE;
    return retiredAgentMessage(agentId) ?? fallback;
  }

  /** Read-only resolution shared by runtime spawning, config views and previews. */
  describeConfig(record: SessionRecord, selection: ConfigResolution = {}): ConfigDescription {
    const channelPresets = selection.presets?.channelPresets ?? this.channelPresets;
    const threadPresets = selection.presets?.threadPresets ?? this.threadPresets;
    const chan = record.parentRef
      ? channelPresets.get(record.parentRef)
      : undefined;
    const thread = selection.inherit ? undefined : threadPresets.get(record.channelRef);
    const preset = resolveChannelPreset(
      { channelPresets, threadPresets },
      record.parentRef ?? undefined,
      selection.inherit ? undefined : record.channelRef
    );
    const cfg: SessionConfigState = selection.inherit ? {} : this.store.readConfig(record);
    const previousAgent = preset.agent?.value ?? (selection.inherit ? this.defaultAgentId : record.agentId);
    const agentChanged = selection.agent !== undefined && selection.agent !== previousAgent;

    // agent — preset.agent ?? record.agentId (startRuntime).
    const agent: ResolvedSetting<string> = selection.agent !== undefined
      ? { value: selection.agent, source: "thread preset" }
      : thread?.agent
      ? { value: thread.agent.value, source: "thread preset" }
      : chan?.agent
        ? { value: chan.agent.value, source: "channel preset" }
        : selection.inherit
          ? { value: this.defaultAgentId, source: "default" }
          : { value: record.agentId, source: "session config" };

    const locationValue = selection.location ?? resolveThreadLocation(
      { threadPresets },
      record.channelRef
    );
    const channelMatchesAgent = (chan?.agent?.value ?? this.defaultAgentId) === agent.value;
    const sessionMatchesAgent = !agentChanged && agent.value === record.agentId;
    const catalogDefault = this.modelCatalog.model(
      { agentId: agent.value, location: locationValue },
      "default"
    )?.id ?? "default";

    // model — preset.model ?? cfg.model ?? catalog-designated default.
    const model: ResolvedSetting<string> = selection.model !== undefined
      ? { value: selection.model, source: "thread preset" }
      : !agentChanged && thread?.model
      ? { value: thread.model.value, source: "thread preset" }
      : channelMatchesAgent && chan?.model
        ? { value: chan.model.value, source: "channel preset" }
        : sessionMatchesAgent && cfg.model
          ? { value: cfg.model, source: "session config" }
          : { value: catalogDefault, source: "default" };

    const sessionRole = normalizeRole(cfg.role);
    const threadRole = normalizeRole(thread?.role?.value);
    const channelRole = normalizeRole(chan?.role?.value);
    const role: ResolvedSetting<string | null> = sessionRole
      ? { value: sessionRole, source: "session config" }
      : threadRole
        ? { value: threadRole, source: "thread preset" }
        : channelRole
          ? { value: channelRole, source: "channel preset" }
          : { value: null, source: "default" };

    // Unsupported preset effort falls back to the matching session or default.
    const catalogEfforts = this.modelCatalog.effortChoices(
      { agentId: agent.value, location: locationValue },
      model.value
    );
    const presetEffort = selection.effort !== undefined
      ? { value: selection.effort ?? "auto" }
      : (!agentChanged ? thread?.effort : undefined) ?? (channelMatchesAgent ? chan?.effort : undefined);
    const presetEffortSource: ConfigLayer | undefined = selection.effort !== undefined || (!agentChanged && thread?.effort)
      ? "thread preset"
      : channelMatchesAgent && chan?.effort
        ? "channel preset"
        : undefined;
    const presetEffortAuto = presetEffort?.value === "auto";
    const presetEffortUsable = !!(
      presetEffort?.value &&
      !presetEffortAuto &&
      catalogEfforts.includes(presetEffort.value)
    );
    let effort: ResolvedSetting<string | null>;
    let effortIgnoredNote: string | undefined;
    if (presetEffortAuto && presetEffortSource) {
      // `auto` is an explicit per-thread neutralizer used by cross-thread
      // control. It shadows a channel effort pin while leaving the backend at
      // its own default.
      effort = { value: null, source: presetEffortSource };
    } else if (presetEffortUsable && presetEffort && presetEffortSource) {
      effort = { value: presetEffort.value, source: presetEffortSource };
    } else {
      effort = sessionMatchesAgent && cfg.reasoningEffort
        ? { value: cfg.reasoningEffort, source: "session config" }
        : { value: null, source: "default" };
      if (presetEffort?.value && !presetEffortAuto && !presetEffortUsable) {
        effortIgnoredNote =
          `${presetEffortSource} sets effort "${presetEffort.value}", but agent ` +
          `"${agent.value}" does not support that level — it is ignored; ` +
          `effective effort is ${effort.value ? `"${effort.value}"` : "none"}.`;
      }
    }

    // cwd — explicit session overlay > thread preset > channel preset >
    // defaultCwd. See resolveSessionCwd (#207).
    const cwd = resolveSessionCwd({
      repoPath: selection.inherit ? null : record.repoPath,
      sessionCwdExplicit: cfg.sessionCwdExplicit === true,
      threadCwd: thread?.cwd?.value,
      channelCwd: chan?.cwd?.value,
      defaultCwd: this.defaultCwd,
    });

    // permission — resolvePermissionMode layering (session policy, then legacy
    // auto-approve, then platform/bot default). Presets do not carry permission.
    const permission: ResolvedSetting<PermissionPolicyMode> = cfg.permissionPolicy
      ? { value: cfg.permissionPolicy, source: "session config" }
      : cfg.autoApprovePermissions === true
        ? { value: "always", source: "session config" }
        : { value: this.permissionDefault(record.platform), source: "default" };

    const detached: ResolvedSetting<boolean> = thread?.detached
      ? { value: true, source: "thread preset" }
      : { value: false, source: "default" };

    const tts: ResolvedSetting<boolean> = thread?.tts
      ? { value: true, source: "thread preset" }
      : { value: false, source: "default" };

    // #37: thread-preset only, like `detached`/`tts`. Off is the default and the
    // only state an agent without Fast can be in.
    const fastMode: ResolvedSetting<boolean> = thread?.fastMode
      ? { value: true, source: "thread preset" }
      : { value: false, source: "default" };

    const ttsVoice: ResolvedSetting<string | null> = thread?.ttsVoice
      ? { value: thread.ttsVoice, source: "thread preset" }
      : { value: null, source: "default" };

    const ttsPace: ResolvedSetting<"slow" | "natural" | "fast" | "faster"> =
      thread?.ttsPace === "slow" || thread?.ttsPace === "fast" || thread?.ttsPace === "faster"
        ? { value: thread.ttsPace, source: "thread preset" }
        : { value: "natural", source: "default" };

    const ttsStyle: ResolvedSetting<"neutral" | "warm" | "clear"> =
      thread?.ttsStyle === "warm" || thread?.ttsStyle === "clear"
        ? { value: thread.ttsStyle, source: "thread preset" }
        : { value: "neutral", source: "default" };

    const location: ResolvedSetting<string> = selection.location !== undefined || thread?.location
      ? { value: locationValue, source: "thread preset" }
      : { value: locationValue, source: "default" };
    const catalogLookup = this.modelCatalog.lookup({
      agentId: agent.value,
      location: locationValue,
    });
    const catalogModel = this.modelCatalog.model(
      { agentId: agent.value, location: locationValue },
      model.value
    );
    const catalog = {
      state: catalogLookup.state,
      generation: catalogLookup?.snapshot?.generation ?? null,
      source: catalogLookup?.snapshot?.candidate.source ?? null,
      fetchedAt: catalogLookup?.snapshot?.candidate.fetchedAt ?? null,
      model: catalogModel
        ? {
            id: catalogModel.id,
            description: catalogModel.description ?? null,
            evidence: catalogModel.evidence ?? [],
          }
        : null,
    };

    const statusCardStyle: ResolvedSetting<StatusCardStyle> =
      cfg.statusCardStyle === "simple" || cfg.statusCardStyle === "full"
        ? { value: cfg.statusCardStyle, source: "session config" }
        : thread?.statusCardStyle?.value === "simple" || thread?.statusCardStyle?.value === "full"
          ? { value: thread.statusCardStyle.value, source: "thread preset" }
          : chan?.statusCardStyle?.value === "simple" || chan?.statusCardStyle?.value === "full"
            ? { value: chan.statusCardStyle.value, source: "channel preset" }
            : { value: "full", source: "default" };

    const simpleCardGif: ResolvedSetting<boolean> =
      typeof cfg.simpleCardGif === "boolean"
        ? { value: cfg.simpleCardGif, source: "session config" }
        : typeof thread?.simpleCardGif?.value === "boolean"
          ? { value: thread.simpleCardGif.value, source: "thread preset" }
          : typeof chan?.simpleCardGif?.value === "boolean"
            ? { value: chan.simpleCardGif.value, source: "channel preset" }
            : { value: false, source: "default" };

    const disableThreadPrefix: ResolvedSetting<boolean> = cfg.disableThreadPrefix === true
      ? { value: true, source: "session config" }
      : thread?.disableThreadPrefix?.value === true
        ? { value: true, source: "thread preset" }
        : chan?.disableThreadPrefix?.value === true
          ? { value: true, source: "channel preset" }
          : { value: false, source: "default" };

    return {
      sessionId: record.id,
      channelRef: record.channelRef,
      parentRef: record.parentRef,
      agent,
      model,
      role,
      effort,
      cwd,
      permission,
      locked: chan?.locked ?? false,
      detached,
      tts,
      ttsVoice,
      ttsPace,
      ttsStyle,
      location,
      catalog,
      rider: preset.ridersByScope,
      statusCardStyle,
      simpleCardGif,
      disableThreadPrefix,
      fastMode,
      fastModeDescriptor: this.getProfile(agent.value, location.value)?.fastMode,
      messagesWhileBusy: cfg.messagesWhileBusy
        ? { value: cfg.messagesWhileBusy, source: "session config" }
        : { value: defaultMessagesWhileBusy(this.midturnReplyMode), source: "default" },
      ...(effortIgnoredNote ? { effortIgnoredNote } : {}),
    };
  }

  /** Effective cwd for spawn, status cards, and other runtime-adjacent paths. */
  effectiveCwd(record: SessionRecord): string {
    return this.describeConfig(record).cwd.value;
  }

  /** Resolve creation defaults without writing a session row. */
  previewSessionRecord(opts: {
    platform: string;
    channelRef: string;
    parentRef?: string;
    cwd: string;
  }): SessionRecord {
    const id = makeSessionId(opts.platform, opts.channelRef);
    // Stamp the channel/thread preset agent/model into the record at creation
    // so capability lookups (`getProfile(record.agentId)`) match what will run.
    // Do NOT stamp cwd into `repoPath`: that column is a session-scope overlay,
    // and filling it with REPOS_ROOT (or a live preset cwd) made describeConfig
    // treat a creation default as a pin that later thread-scope selections
    // could never beat (#207). Effective cwd is re-resolved from live presets
    // on every describeConfig / planRuntimeSpawn.
    const preset = resolveChannelPreset(
      { channelPresets: this.channelPresets, threadPresets: this.threadPresets },
      opts.parentRef ?? undefined,
      opts.channelRef
    );
    if (!preset.agent && this.defaultAgentDisabledReason) throw new DefaultAgentUnavailableError(this.defaultAgentDisabledReason);
    const agentId = preset.agent?.value ?? this.defaultAgentId;
    const location = resolveThreadLocation(
      { threadPresets: this.threadPresets },
      opts.channelRef
    );
    const catalogDefault = this.modelCatalog.model({ agentId, location }, "default")?.id ?? "default";
    const cfg = defaultSessionConfig(preset.model?.value ?? catalogDefault, this.permissionDefault(opts.platform));
    const now = new Date().toISOString();
    // We don't yet know the ACP session id — it will be filled in by the
    // first runtime start. Store an empty marker for now. `opts.cwd` is the
    // caller-supplied creation default (typically REPOS_ROOT); it is NOT
    // written to `repoPath`. describeConfig uses `defaultCwd` instead.
    const record: SessionRecord = {
      id,
      platform: opts.platform,
      channelRef: opts.channelRef,
      parentRef: opts.parentRef ?? null,
      agentId,
      acpSessionId: "",
      repoPath: null,
      configJson: JSON.stringify(cfg),
      createdUtc: now,
      updatedUtc: now,
    };
    return record;
  }

  /** Look up or create the SessionRecord for a given chat channel. */
  ensureSessionRecord(opts: {
    platform: string;
    channelRef: string;
    parentRef?: string;
    cwd: string;
  }): SessionRecord {
    const id = makeSessionId(opts.platform, opts.channelRef);
    const existing = this.store.getByChannel(opts.platform, opts.channelRef) ?? this.store.get(id);
    if (existing) {
      if (!existing.parentRef && opts.parentRef) {
        const linked = { ...existing, parentRef: opts.parentRef, updatedUtc: new Date().toISOString() };
        this.store.upsert(linked);
        return linked;
      }
      return existing;
    }
    const record = this.previewSessionRecord(opts);
    this.store.upsert(record);
    return record;
  }

  /**
   * Get (or start) the runtime for a session. Honors the per-session creation
   * lock and the post-failure cooldown.
   */
  async getOrStartRuntime(
    record: SessionRecord,
    recovery?: { resumeSessionId: string },
    beforeCache?: () => void,
    /** A change waits on this start: a refused effort fails it, as it fails on a live agent. */
    requireEffort?: boolean,
    maintenanceCommandId?: string,
  ): Promise<AgentRuntime> {
    // Strict recovery still belongs to the original turn, not the next selection.
    if (!recovery && this.pendingRuntimeTransitions.has(record.id) && !this.runtimes.get(record.id)?.busy) {
      await this.applyPendingRuntimeTransition(record.id);
      Object.assign(record, this.store.get(record.id) ?? record);
    }
    const verify = (rt: AgentRuntime): AgentRuntime => {
      // #442: this checked IDENTITY only — is this the right ACP session —
      // and never whether the runtime could still answer. A cached runtime
      // whose in-flight reply was lost passes every identity check and then
      // hands the caller a session that is mid-turn forever. Health comes
      // from the one owner rather than being re-derived from `busy` here.
      const health = this.turnHealth(record.id);
      if (health.stalled) {
        throw new Error(`Cached runtime is believed mid-turn but has been silent for ${Math.round(health.silentMs / 1000)}s; refusing to reuse it`);
      }
      const current = recovery ? this.store.get(record.id) : undefined;
      if (recovery && current?.acpSessionId && current.acpSessionId !== recovery.resumeSessionId) {
        throw new Error("Strict resume refused: thread session changed during acquisition");
      }
      if (recovery && rt.getSessionInfo()?.sessionId !== recovery.resumeSessionId) {
        throw new Error("Strict resume refused: cached runtime has a different ACP session");
      }
      return rt;
    };
    if (recovery && record.acpSessionId && record.acpSessionId !== recovery.resumeSessionId) {
      throw new Error("Strict resume refused: thread now belongs to a different ACP session");
    }
    // #308: plan before the warm-cache return so a rule added at runtime blocks
    // the next turn; deleting this lets cached restricted agents bypass policy.
    this.planRuntimeSpawn(record);
    const retiring = this.retirements.get(record.id);
    if (retiring) {
      await retiring;
      return this.getOrStartRuntime(record, recovery, beforeCache, requireEffort, maintenanceCommandId);
    }

    const cached = this.runtimes.get(record.id);
    if (cached) {
      // #442: verify BEFORE touching. `markActivity()` moves
      // `lastActivityAtMs` to now, which is precisely the evidence the
      // staleness verdict reads — touching first erased the proof that the
      // runtime was stuck and made the check unreachable. Observe, then touch.
      const verified = verify(cached);
      verified.markActivity();
      return verified;
    }

    const inflight = this.creationLocks.get(record.id);
    if (inflight) {
      await inflight;
      return this.getOrStartRuntime(record, recovery, beforeCache, requireEffort, maintenanceCommandId);
    }

    const lastFail = this.lastStartFailure.get(record.id);
    if (lastFail && Date.now() - lastFail.at < this.startFailureCooldownMs) {
      const wait = Math.ceil(
        (this.startFailureCooldownMs - (Date.now() - lastFail.at)) / 1000
      );
      throw new Error(
        `Agent recently failed to start (${lastFail.cause}); waiting ${wait}s before retry.`
      );
    }

    const promise = this.startRuntime(record, recovery, requireEffort, maintenanceCommandId).then(
      async ({ runtime: rt, adopted }) => {
        try {
          // A cancelled acquisition may finish loading, but must not become a warm runtime.
          beforeCache?.();
          this.runtimes.set(record.id, rt);
          this.lastStartFailure.delete(record.id);
          return rt;
        } catch (err) {
          if (adopted) await rt.detach();
          else await rt.dispose();
          throw err;
        } finally {
          this.creationLocks.delete(record.id);
        }
      },
      (err) => {
        this.creationLocks.delete(record.id);
        const message = err instanceof Error ? err.message : String(err);
        this.lastStartFailure.set(record.id, {
          at: Date.now(),
          cause: (message.split("\n", 1)[0] ?? "").slice(0, 300),
        });
        throw err;
      }
    );
    this.creationLocks.set(record.id, promise);
    const runtime = await promise;
    if (!recovery && this.pendingRuntimeTransitions.has(record.id) && !runtime.busy) {
      await this.applyPendingRuntimeTransition(record.id);
      Object.assign(record, this.store.get(record.id) ?? record);
      return this.getOrStartRuntime(record, recovery, beforeCache, requireEffort, maintenanceCommandId);
    }
    return runtime;
  }

  hasPendingRuntimeTransition(sessionId: string): boolean { return this.pendingRuntimeTransitions.has(sessionId); }

  /** Apply before reuse, normally after a busy runtime finishes its prompt. */
  async transitionWhenIdle(sessionId: string, apply: (keepSessionOnCwdChange?: boolean) => Promise<void>, opts?: { replacePending?: boolean; reload?: boolean; cwdChanged?: boolean; keepSessionOnCwdChange?: boolean; leaveOfflineReply?: boolean }): Promise<void> {
    const applying = this.pendingRuntimeTransitions.get(sessionId)?.applying;
    if (applying) await applying;
    // The move resets the conversation and takes any earlier saved settings with it.
    this.queueRuntimeTransition(sessionId, apply, opts?.leaveOfflineReply ? { ...opts, replacePending: true } : opts);
    if (opts?.leaveOfflineReply || !this.runtimes.get(sessionId)?.busy) await this.applyPendingRuntimeTransition(sessionId);
  }

  /** Register a committed selection without touching its current execution. */
  queueRuntimeTransition(sessionId: string, apply: (keepSessionOnCwdChange?: boolean) => Promise<void>, opts?: { replacePending?: boolean; reload?: boolean; cwdChanged?: boolean; keepSessionOnCwdChange?: boolean }): void {
    // Coalesce saves; a seeded attachment supersedes an earlier reset.
    if (opts?.replacePending || !this.pendingRuntimeTransitions.has(sessionId)) {
      this.pendingRuntimeTransitions.set(sessionId, { apply, ...(opts?.reload ? { reload: true } : {}),
        ...(opts?.cwdChanged ? { keepSessionOnCwdChange: opts.keepSessionOnCwdChange === true } : {}) });
    } else {
      const pending = this.pendingRuntimeTransitions.get(sessionId)!;
      // A queued restart has no step of its own to keep.
      if (pending.apply === reloadOnly) pending.apply = apply;
      if (opts?.reload) pending.reload = true;
      if (opts?.cwdChanged) pending.keepSessionOnCwdChange = pending.keepSessionOnCwdChange !== false && opts.keepSessionOnCwdChange === true;
    }
  }

  /** Take before a change that may be rolled back; the result puts the queued change back as it was. */
  holdRuntimeTransition(sessionId: string): () => void {
    const held = this.pendingRuntimeTransitions.get(sessionId);
    const copy = held && { ...held };
    delete copy?.applying;
    return () => {
      if (copy) this.pendingRuntimeTransitions.set(sessionId, copy);
      else this.pendingRuntimeTransitions.delete(sessionId);
    };
  }

  /** Apply committed settings after the target's FIFO becomes idle, before reuse or rebuild. */
  async applyPendingRuntimeTransition(sessionId: string): Promise<void> {
    const pending = this.pendingRuntimeTransitions.get(sessionId);
    if (!pending) return;
    if (!pending.applying && this.unattached && !this.runtimes.has(sessionId)) {
      for (let held; (held = this.retired(sessionId));) await held;
      // Another caller may have attached the running turn meanwhile,
      // or a newer change may have replaced this one.
      if (await this.reattachBusy(sessionId) || this.runtimes.get(sessionId)?.busy) return;
      if (this.retirements.has(sessionId) || this.pendingRuntimeTransitions.get(sessionId) !== pending) {
        return this.applyPendingRuntimeTransition(sessionId);
      }
    }
    const runtime = this.runtimes.get(sessionId);
    pending.applying ??= Promise.resolve().then(async () => {
      await pending.apply(pending.keepSessionOnCwdChange);
      if (pending.reload && runtime && this.runtimes.get(sessionId) === runtime) {
        await this.invalidate(sessionId, { clearAcpSession: false });
      }
    }).catch(async err => {
      this.logger.warn({ err, sessionId }, "failed to apply saved runtime selection");
      const current = this.runtimes.get(sessionId);
      if (runtime && current === runtime) await this.invalidate(sessionId, { clearAcpSession: false });
      else if (current && this.pendingRuntimeTransitions.get(sessionId) === pending) {
        this.queueRuntimeTransition(sessionId, pending.apply, { replacePending: true, reload: pending.reload,
          cwdChanged: pending.keepSessionOnCwdChange !== undefined, keepSessionOnCwdChange: pending.keepSessionOnCwdChange });
      }
      throw err;
    }).finally(() => {
      if (this.pendingRuntimeTransitions.get(sessionId) === pending) this.pendingRuntimeTransitions.delete(sessionId);
    });
    await pending.applying;
  }

  private savedSelectionReset(before: ConfigDescription, after: ConfigDescription): ReturnType<typeof detectSessionReset> {
    const agentChanged = before.agent.value !== after.agent.value;
    const modelChanged = before.model.value !== after.model.value;
    const binding = { agentId: after.agent.value, location: after.location.value };
    return detectSessionReset({
      previousAgentId: before.agent.value,
      nextAgentId: after.agent.value,
      locationChanged: before.location.value !== after.location.value,
      modelChanged,
      modelApplicationMode: this.modelCatalog.model(binding, after.model.value)?.applicationMode ?? "reload",
      fastModeChanged: fastModeNeedsFreshSession({ descriptor: this.getProfile(after.agent.value, after.location.value)?.fastMode,
        nextFastMode: after.fastMode.value, fastModeChanged: before.fastMode.value !== after.fastMode.value,
        modelChanged, agentChanged }),
    });
  }

  /** Whether applying a saved change drops the thread's conversation. */
  startsNewConversation(before: ConfigDescription, after: ConfigDescription): boolean {
    return this.savedSelectionReset(before, after).sessionReset
      || before.cwd.value !== after.cwd.value;
  }

  /** The shared idle transition for a saved selection, including retained adoption. */
  async applySavedRuntimeSelection(record: SessionRecord, before: ConfigDescription, keepSessionOnCwdChange = false, leaveOfflineReply = false,
    /** After a restart, a refusal of what was already saved then is reported instead of thrown. */
    report?: { model: string; effort: string | null }): Promise<void> {
    const after = this.describeConfig(record);
    const cwdChanged = before.cwd?.value !== after.cwd?.value;
    const agentChanged = before.agent.value !== after.agent.value;
    const locationChanged = before.location.value !== after.location.value;
    const modelChanged = before.model.value !== after.model.value;
    const effortChanged = before.effort.value !== after.effort.value;
    const fastModeChanged = before.fastMode.value !== after.fastMode.value;
    if (!cwdChanged && !agentChanged && !locationChanged && !modelChanged && !effortChanged && !fastModeChanged) return;
    if (effortChanged) this.forgetEffortRefusal(record);

    const binding = { agentId: after.agent.value, location: after.location.value };
    const model = this.modelCatalog.model(binding, after.model.value);
    const reset = this.savedSelectionReset(before, after);
    if (reset.sessionReset) {
      await this.invalidate(record.id, {
        clearAcpSession: true,
        bindingChange: { source: "RuntimeTransition.applySavedSelection", cause: `saved selection requires ${reset.resetReason}` },
        clearStartFailure: true,
        operatorIntent: "replace-session",
        ...(locationChanged && leaveOfflineReply ? { leaveOfflineReply: true } : {}),
      });
      const current = this.store.get(record.id) ?? record;
      this.store.upsert({ ...current, acpSessionId: "", updatedUtc: new Date().toISOString() }, {
        source: "RuntimeTransition.applySavedSelection", cause: `saved selection requires ${reset.resetReason}`,
      });
      return;
    }

    if (cwdChanged) {
      if (keepSessionOnCwdChange) await this.invalidate(record.id, { clearAcpSession: false, clearStartFailure: true });
      else await this.invalidate(record.id, { clearAcpSession: true, clearStartFailure: true,
        bindingChange: { source: "RuntimeTransition.applySavedSelection", cause: "saved cwd changed" },
        operatorIntent: "replace-session" });
      return;
    }

    const mechanism = model?.effort.mechanism;
    // The default for a level the model lacks is chosen at start, so reload.
    const lacking = !!after.effort.value && lacksEffort(this.modelCatalog, binding, after.model.value, after.effort.value);
    if (
      (modelChanged && ((model?.applicationMode ?? "reload") === "reload" || lacking)) ||
      (effortChanged && (!model || mechanism === "meta" || mechanism === "spawnArgs" || after.effort.value === null || lacking))
    ) {
      await this.invalidate(record.id, { clearAcpSession: false });
      return;
    }

    const runtime = this.getRuntime(record.id);
    // Only a new model or level needs resolving: a saved level the model lacks would not.
    if (runtime && (modelChanged || effortChanged)) {
      const selection = this.modelCatalog.resolve(binding, {
        model: after.model.value,
        effort: after.effort.value ?? undefined,
      });
      if (modelChanged) {
        if (after.model.value === report?.model) {
          await runtime.applySavedModel(selection.raw.model, { effort: selection.raw.effort },
            { model: before.model.value, effort: before.effort.value ?? undefined });
        } else await runtime.setModel(selection.raw.model, { effort: selection.raw.effort });
      }
      if ((modelChanged || effortChanged) && mechanism === "configOption" && selection.raw.effort) {
        const configId = model!.effort.configId!;
        if (!report || after.effort.value !== report.effort) {
          await runtime.setConfigOption(configId, selection.raw.effort);
        } else if (!runtime.refusesModel(selection.raw.model)) {
          // An effort saved with a refused model is not sent to the one still running.
          await runtime.applyEffort(configId, selection.raw.effort, before.effort.value ?? undefined);
        }
      }
    }
  }


  /** Drop a runtime from the cache (e.g. on session/not-found).
   *  #76: MUST NOT clear turn-resume markers. User cancel and host shutdown
   *  both land here via dispose(); wiping markers would make resume a
   *  silent no-op on every graceful reboot. Command layer clears them. */
  /**
   * Give this thread its own copy of an ACP session another thread also uses
   * (#631). Returns the new session id, or undefined when the agent cannot
   * fork (the caller rebuilds from the thread's history instead).
   */
  async forkSharedSession(record: SessionRecord): Promise<string | undefined> {
    const shared = record.acpSessionId;
    const runtime = await this.getOrStartRuntime(record);
    if (!runtime.supportsSessionFork()) return undefined;
    const forked = await runtime.forkSession({ sessionId: shared, cwd: this.describeConfig(record).cwd.value });
    const live = this.store.get(record.id) ?? record;
    this.store.upsert({ ...live, acpSessionId: forked, updatedUtc: new Date().toISOString() }, {
      source: "SessionRouter.forkSharedSession", cause: "fork shared ACP conversation for this thread",
    });
    record.acpSessionId = forked;
    // The warm runtime is on the shared session; the next acquisition loads the fork.
    await this.invalidate(record.id, { clearAcpSession: false });
    return forked;
  }

  async invalidate(
    sessionId: string,
    opts?: SessionInvalidationOptions
  ): Promise<void> {
    // Keep the seam-MCP token. It identifies the Discord session; Grok (and
    // others) reconnect HTTP MCP with the header from session/new. A later
    // start reuses it (reuseToken). Revoke only when the session row is gone.
    const outgoing = this.store.get(sessionId);
    let settled: string[] = [];
    if (opts?.operatorIntent === "replace-session" && outgoing?.acpSessionId) {
      settled = this.store.turnAttempts.settleOperatorSessionReplacement(
        outgoing.channelRef,
        outgoing.acpSessionId,
        opts.leaveOfflineReply ? { leaveOfflineReply: true } : undefined,
      );
      if (settled.length > 0) {
        this.logger.info(
          { sessionId, settledAttempts: settled.length },
          "settled dispatches bound to operator-replaced ACP session"
        );
      }
    }

    const unattached = !this.runtimes.has(sessionId);
    for (let held; (held = this.retired(sessionId));) await held;

    const stopBusy = opts?.operatorIntent === "replace-session" || opts?.stopUnattached === true;
    const rt = this.runtimes.get(sessionId);
    if (rt && unattached && !stopBusy && rt.busy) {
      // Attached while this change waited: its turn is not this change's to end.
      this.queueRuntimeTransition(sessionId, reloadOnly, { reload: true });
    } else if (rt) {
      const record = this.store.get(sessionId);
      const acpSessionId = rt.getSessionInfo()?.sessionId ?? "";
      // Drop the old connection before waiting on card cleanup; it may reconnect.
      const detached = opts?.leaveOfflineReply ? this.retireRuntime(sessionId, rt, "offline_move") : undefined;
      if (record) {
        await this.cancelElicitations?.(
          { ...record, acpSessionId },
          "interrupted",
          "The agent session was replaced before this request completed."
        ).catch(() => {});
      }
      await (detached ?? this.retireRuntime(sessionId, rt, "invalidate"));
    } else if (outgoing && this.unattached) {
      const leaving = opts?.outgoingSessionId ?? outgoing.acpSessionId;
      if (leaving) await this.retireUnattached(this.unattached, { ...outgoing, acpSessionId: leaving }, stopBusy);
    }
    if (opts?.clearAcpSession) {
      const record = this.store.get(sessionId);
      if (record?.acpSessionId) {
        // Native AGY keeps its durable cascade key across fresh process spawns.
        // Invalidation leaves it available for the next turn.
        if (record.agentId === "agy" || this.getProfile(record.agentId, this.describeConfig(record).location.value)?.harness === "agy") {
          this.logger.info(
            { sessionId },
            "preserving agy acp/cascade id across invalidate (durable across agy -p spawns)"
          );
        } else {
          this.store.upsert({ ...record, acpSessionId: "", updatedUtc: new Date().toISOString() },
            opts.bindingChange);
        }
      }
    }
    if (opts?.clearStartFailure) {
      this.lastStartFailure.delete(sessionId);
    }
    if (settled.length && outgoing) this.sessionReplaced?.({ platform: outgoing.platform, id: outgoing.channelRef }, settled);
  }

  private retireUnattached(slots: UnattachedSlots, record: SessionRecord, stopBusy: boolean): Promise<void> {
    return this.holdStarts(record.id, async lift => {
      // A running turn is attached like any other, and replaced once it ends.
      const waiting = (!stopBusy && await slots.reattachBusy(record, lift))
        || (await slots.retire(record, stopBusy)).busy;
      if (waiting) this.queueRuntimeTransition(record.id, reloadOnly, { reload: true });
    });
  }

  /** As retireRuntime does: nothing starts or attaches while `work` runs, unless it calls `lift`.
   * Wait out `retired` first, with no await in between. */
  async holdStarts<T>(sessionId: string, work: (lift: () => void) => Promise<T>): Promise<T> {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    this.retirements.set(sessionId, barrier);
    const lift = () => {
      if (this.retirements.get(sessionId) === barrier) this.retirements.delete(sessionId);
      release();
    };
    try { return await work(lift); } finally { lift(); }
  }

  /** The hold on this thread, if any. Another may follow it, so wait until this returns nothing. */
  retired(sessionId: string): Promise<void> | undefined {
    return this.retirements.get(sessionId);
  }

  /** Cleanly abort the active turn for a session without terminating the agent process. */
  /** Abort the active turn for a session. Graceful by default (ACP cancel only,
   *  which a healthy turn honors). With `force`, escalate: if the turn is still
   *  running shortly after the cancel (a hung turn ignoring it), invalidate the
   *  runtime — which disposes it and force-kills the agent process group.
   *  `byPerson` (their Interrupt or Cancel) keeps that kill for an absent bridge.
   *  Returns "idle" | "cancelled" | "unacknowledged" | "killed". */
  async abortTurn(
    sessionId: string,
    opts?: { force?: boolean; graceMs?: number; byPerson?: boolean }
  ): Promise<"idle" | "cancelled" | "unacknowledged" | "killed"> {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return "idle";
    // Outstanding prompt RPC, including one `turnHealth` already calls stalled.
    // `isBusy` would read idle here and skip the force-kill.
    const wasBusy = rt.busy;
    // The cancel SIGNAL must be bounded, or this function cannot reach the
    // escalation below it. `AgentRuntime.cancel()` awaits an elicitation
    // cancellation and an ACP `session/cancel` write, and neither is bounded:
    // against a hung connection or a child that has stopped reading, it never
    // settles. `dispose()` already races this same call at 2s because it knew
    // that — this path did not, so a caller awaiting abortTurn hung forever.
    //
    // Observed 2026-09-23: a message arrived while a turn was active, the
    // handler called abortTurn(force:true) to make room for it, cancel never
    // returned, and the thread answered nothing further. Every later message
    // repeated it. The force-kill that would have recovered the thread sits
    // ten lines below and was never reached.
    const signal = await Promise.race([
      rt.cancel().then(() => ({ sent: true as const }), err => ({ sent: false as const, err })),
      new Promise<{ sent: false }>((resolve) =>
        setTimeout(() => resolve({ sent: false }), CANCEL_SIGNAL_TIMEOUT_MS).unref?.()
      ),
    ]);
    if (signal.sent) {
      this.logger.info({ sessionId }, "sent cancel signal to agent runtime");
    } else {
      // A failed write is not a sent signal; force callers can still escalate.
      this.logger.warn(
        { sessionId, ...("err" in signal ? { err: signal.err } : { timeoutMs: CANCEL_SIGNAL_TIMEOUT_MS }) },
        opts?.force ? "cancel signal did not complete; proceeding to escalation" : "cancel signal did not complete"
      );
    }
    if (!opts?.force && "err" in signal) throw signal.err;
    if (!wasBusy) return "idle";
    // A graceful caller cannot claim the turn stopped when the signal never
    // landed. Report the honest outcome so the caller can decide to force.
    if (!opts?.force) return signal.sent ? "cancelled" : "unacknowledged";

    // Escalation: give the graceful cancel a moment to actually end the turn.
    const graceMs = opts.graceMs ?? 3000;
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      if (!rt.busy) return "cancelled";
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!rt.busy) return "cancelled";
    // Still hung — force-kill by disposing the runtime (keeps the session id so
    // the next message can resume cleanly).
    this.logger.warn({ sessionId }, "turn did not cancel; force-killing runtime");
    if (opts.byPerson) rt.holdKill?.();
    await this.invalidate(sessionId, { clearAcpSession: false });
    return "killed";
  }

  /** Force-kill EVERY live runtime (and its agent process group). Returns how
   *  many were killed. Session ids are preserved so threads resume cleanly on
   *  their next message. Used by `/seam cancel scope:all`. */
  async killAll(opts?: { exceptId?: string }): Promise<number> {
    const ids = Array.from(this.runtimes.keys()).filter((id) => id !== opts?.exceptId);
    for (const id of ids) {
      this.runtimes.get(id)?.holdKill?.();
      await this.invalidate(id, { clearAcpSession: false }).catch((err) =>
        this.logger.warn({ err, id }, "killAll: invalidate failed")
      );
    }
    return ids.length;
  }

  private shuttingDown = false;

  /** This controller is letting go of its agents, so a write still waiting on one is cut off. */
  get detaching(): boolean { return this.shuttingDown; }

  /** Detach all runtimes (graceful shutdown / SIGTERM).
   *  #76: MUST NOT clear turn-resume markers — shutdown is the event
   *  resume exists for. */
  async disposeAll(): Promise<void> {
    this.shuttingDown = true;
    this.stopIdleReaper();
    const pending = [...this.retirements.values()];
    for (const [sessionId, rt] of [...this.runtimes]) {
      pending.push(this.retireRuntime(sessionId, rt, "shutdown"));
    }
    await Promise.all(pending);
  }

  /** Retire up to eight expired warm runtimes in one pass. Busy prompts are
   * never touched. Exposed for deterministic tests and diagnostics. */
  async sweepIdleRuntimes(nowMs = Date.now()): Promise<number> {
    if (this.runtimeIdleTtlMs <= 0 || this.idleSweepInFlight) return 0;
    this.idleSweepInFlight = true;
    try {
      const candidates: Array<[string, AgentRuntime]> = [];
      for (const [sessionId, rt] of this.runtimes) {
        if (candidates.length >= 8) break;
        // #442: was `if (rt.busy) continue`, which a stale `promptInFlight`
        // turned into a permanent exemption — the runtime nobody could reap
        // was exactly the one that would never finish. Asking the one owner
        // means a runtime believed busy but silent past any legal turn is
        // reapable, while one genuinely working is still protected.
        const health = this.turnHealth(sessionId, nowMs);
        if (health.busy && !health.stalled) continue;
        if (nowMs - rt.lastActivityAtMs < this.runtimeIdleTtlMs) continue;
        candidates.push([sessionId, rt]);
      }
      if (candidates.length === 0) return 0;

      await Promise.all(
        candidates.map(async ([sessionId, rt]) => {
          // Recheck immediately before the synchronous cache removal. No await
          // occurs between this guard and retireRuntime's ownership claim.
          // Re-checked against the same owner immediately before removal.
          const recheck = this.turnHealth(sessionId, nowMs);
          if (this.runtimes.get(sessionId) !== rt || (recheck.busy && !recheck.stalled)) return;
          if (nowMs - rt.lastActivityAtMs < this.runtimeIdleTtlMs) return;
          await this.retireRuntime(sessionId, rt, "idle_ttl");
        })
      );
      const reaped = candidates.filter(([sessionId]) => !this.runtimes.has(sessionId)).length;
      if (reaped > 0) {
        this.logger.info(
          { reaped, ttlMs: this.runtimeIdleTtlMs, remaining: this.runtimes.size },
          "idle runtimes reaped"
        );
      }
      return reaped;
    } finally {
      this.idleSweepInFlight = false;
    }
  }

  hasRuntime(sessionId: string): boolean {
    return this.runtimes.has(sessionId);
  }

  /** Live ACP runtimes currently held in memory. */
  liveRuntimeCount(): number {
    return this.runtimes.size;
  }

  /** The live runtime for this session, if one is already started. */
  getRuntime(sessionId: string): AgentRuntime | undefined {
    return this.runtimes.get(sessionId);
  }

  async applyPermissionMode(record: SessionRecord): Promise<void> {
    await this.runtimes.get(record.id)?.applyPermissionMode();
  }

  /** Whether a live turn is CURRENTLY running for this session (#73) — a DERIVED
   *  read over the runtime's internal `busy` flag, not new tracked state. False
   *  when no runtime is alive (nothing can be mid-turn without one), so a
   *  never-started or disposed thread truthfully reads idle. Companion to
   *  `hasRuntime`, which answers the weaker "runtime alive" question; this is the
   *  load-bearing signal `threads()` uses to steer send (pull-only) vs
   *  steer/handoff (interrupting). */
  /**
   * The one place that answers "is this session mid-turn?" (#442).
   *
   * Four call sites used to answer it independently, and all four read the
   * same boolean — `promptInFlight` — which goes stale the moment the
   * transport hiccups. A lost in-flight reply leaves it `true` forever: the
   * runtime is kept, the queue reads busy, the reaper skips it, and resume
   * hands the caller a runtime that will never answer.
   *
   * `busy` alone is a BELIEF. `lastActivityAtMs` is an OBSERVATION — it
   * advances on real agent output. Where they disagree past the point any
   * legal turn could still be running, the observation wins.
   *
   * The staleness bound is derived, not chosen. The prompt deadline ends a
   * turn that has been silent for `TURN_TIMEOUT_SECONDS`. The caller passes
   * that deadline plus the watchdog grace, so `stalled` is strictly later:
   * it fires only when that deadline did not clear the turn. It is not a
   * second kill on the same silence.
   */
  turnHealth(sessionId: string, nowMs = Date.now()): {
    busy: boolean;
    silentMs: number;
    stalled: boolean;
  } {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return { busy: false, silentMs: 0, stalled: false };
    const silentMs = Math.max(0, nowMs - rt.lastActivityAtMs);
    const bound = this.turnStalenessBoundMs;
    return {
      busy: rt.busy,
      silentMs,
      // Only a runtime we BELIEVE is working can be stalled. An idle runtime
      // that has been silent for an hour is just idle.
      stalled: rt.busy && bound > 0 && silentMs > bound,
    };
  }

  /**
   * True when the session is mid-turn AND we still have reason to believe it.
   * This is what every consumer should ask instead of reading `busy`.
   */
  isBusy(sessionId: string): boolean {
    const health = this.turnHealth(sessionId);
    return health.busy && !health.stalled;
  }

  /**
   * Warm-set (#452) resume: load an existing ACP session and never create a
   * new one. Falling through to session/new would start a conversation nobody
   * asked for. A missing or failed session is the caller's to mark cold.
   */
  async resumeExistingSession(record: SessionRecord): Promise<AgentRuntime> {
    if (!record.acpSessionId) {
      throw new Error("warm-set refused: no ACP session to resume");
    }
    return this.getOrStartRuntime(record, { resumeSessionId: record.acpSessionId });
  }

  /**
   * seam-MCP servers for a throwaway isolated run, reusing the session's
   * existing token so a concurrent live turn is not rotated off MCP.
   */
  reuseMcpServers(sessionId: string): McpServer[] {
    return planSeamMcpInjection({
      sessionId,
      globalMcpServers: this.mcpServers,
      seamMcp: this.seamMcp,
      reuseToken: true,
    }).mcpServers;
  }

  /** Fresh MCP token keyed by `sessionId` (ingest jobs use the dispatch id). */
  mintMcpServersForSession(sessionId: string): McpServer[] {
    return planSeamMcpInjection({
      sessionId,
      globalMcpServers: this.mcpServers,
      seamMcp: this.seamMcp,
      reuseToken: false,
    }).mcpServers;
  }

  revokeMcpSession(sessionId: string): void {
    this.seamMcp?.registry.revokeSession(sessionId);
  }

  /** Cached metadata only, evaluated BEFORE model selection. Reading the current
   * snapshots here makes catalog/enrichment refreshes visible to warm runtimes,
   * without a provider lookup in an error handler or another retry owner. */
  private planModelFallbacks(binding: { agentId: string; location: string }, model: string, effort: string | undefined, requiredContextTokens: number | null): ModelFallbackPlan {
    const { agentId, location } = binding;
    try {
      const catalog = this.modelCatalog.models({ agentId, location }, { includeHidden: true });
      return planModelFallbacks({ agentId, location, model, effort, requiredContextTokens,
        metadata: this.modelMetadata?.getAll() ?? [], catalog });
    } catch (err) {
      this.logger.warn({ err, agentId, location }, "fallback metadata unavailable; keeping requested model");
      return { version: 1, agentId, location, requestedModel: model, requiredContextTokens, alternatives: [] };
    }
  }

  adoptRecoveryRuntime(
    record: SessionRecord,
    child: Parameters<AgentRuntime["attachRecovery"]>[0],
    acpSessionId: string,
    retained?: { busy: boolean },
    submissionId?: string,
    executionLocation?: string,
    slotAgentId?: string,
  ): AgentRuntime {
    if (this.runtimes.has(record.id) || this.creationLocks.has(record.id) || this.retirements.has(record.id)) {
      throw new Error("thread runtime is already owned by this controller");
    }
    const location = executionLocation ?? this.bindRecordLocation(record);
    const runtime = this.makeAttachedRuntime(record, location, child, acpSessionId, retained, submissionId, slotAgentId);
    this.runtimes.set(record.id, runtime);
    this.bindRecordLocation(record);
    return runtime;
  }

  /** What a retained slot's turn was started with; saved settings may be newer. */
  private startedIdentity(record: SessionRecord, location: string, slot: number | undefined,
    acpSessionId: string, submissionId: string | undefined, slotAgentId: string | undefined): (ExecutionIdentity & { fastModeAtStart?: boolean }) | null {
    if (slot === undefined) return null;
    // A sign-in park releases the attempt's link. The slot then reports no submission, or, from a
    // restarted bridge replaying its output, the released one.
    const delegated = submissionId
      ? this.store.turnAttempts.findByRemoteSlot(location, slot, acpSessionId, submissionId) : null;
    const attempt = delegated ?? this.store.turnAttempts.findReleasedSlot(location, slot, acpSessionId);
    if (!attempt || attempt.spec.target !== record.channelRef) return null;
    const identity = parseExecutionIdentity(attempt.identity);
    if (identity?.location !== location) return null;
    // The attempt is recorded before its process starts, and migrate_self switches after that.
    // The slot's agent wins; a stale record's model and effort give way to the migration target,
    // or to the saved ones without it.
    const fastModeAtStart = delegated?.remoteRecovery?.fastModeAtStart;
    if (attempt.spec.kind !== "migrate_self" && (slotAgentId ?? identity.agent) === identity.agent) {
      return { ...identity, fastModeAtStart };
    }
    const saved = this.describeConfig(record);
    const target = attempt.spec.migration;
    const savedEffort = saved.effort.value ?? "";
    return { ...identity, fastModeAtStart, agent: slotAgentId ?? saved.agent.value, model: target?.model ?? saved.model.value,
      // An inherited selection saves no effort, so an unset one still matches the process.
      effort: target?.inheritSelection && !savedEffort ? "" : target?.effort ?? savedEffort };
  }

  /** Undefined means an older child has not supplied its session identity. */
  retainedSlotSession(location: string, slot: BridgeSlotHealth): SessionRecord | null | undefined {
    let identity = slot.session;
    if (!identity && isRemoteRecoverySnapshot(slot.recovery)) {
      const attempt = this.store.turnAttempts.findByRemoteSlot(location, slot.slot, slot.recovery.acpSessionId);
      const execution = attempt && parseExecutionIdentity(attempt.identity);
      if (attempt?.spec.session === "live" && execution && execution.location === location
        && attempt.remoteRecovery?.acpSessionId === slot.recovery.acpSessionId) {
        identity = { agentId: execution.agent, acpSessionId: slot.recovery.acpSessionId,
          threadId: attempt.spec.target, busy: !["succeeded", "exhausted"].includes(slot.recovery.phase),
          updatedUtc: slot.recovery.updatedUtc };
      } else return this.store.findByAcpSessionId(slot.recovery.acpSessionId)
        .some(record => this.describeConfig(record).location.value === location) ? undefined : null;
    }
    if (!identity) return undefined;
    return this.store.findByAcpSessionId(identity.acpSessionId).find(record => {
      const described = this.describeConfig(record);
      const started = this.startedIdentity(record, location, slot.slot, identity.acpSessionId,
        slot.recovery?.submissionId, slot.session?.agentId);
      return (started?.agent ?? described.agent.value) === identity.agentId
        && (started !== null || described.location.value === location)
        && (!identity.threadId || record.channelRef === identity.threadId);
    }) ?? null;
  }

  /** An abandoned arm reads as busy with no prompt behind it. The next arm releases it. */
  retainedBusy(record: SessionRecord, slot: BridgeSlotHealth): boolean {
    const arm = slot.recovery;
    if (arm?.phase === "armed" && this.store.turnAttempts.hasAbandonedRecoveryArm(
      record.channelRef, arm.acpSessionId, arm.submissionId)) return false;
    return slot.session?.busy ?? !!(arm && !["succeeded", "exhausted"].includes(arm.phase));
  }

  rebindRetainedSlot(record: SessionRecord, slot: BridgeSlotHealth, location: string): AgentRuntime | undefined {
    const cached = this.runtimes.get(record.id);
    if (cached || this.creationLocks.has(record.id) || this.retirements.has(record.id)) return cached;
    const mux = this.executionBridge?.muxForLocation(location);
    if (!mux?.adopt || mux.isBound?.(slot.slot)) return undefined;
    const busy = this.retainedBusy(record, slot);
    const child = mux.adopt(slot.slot, { allowAppTraffic: true, afterSeq: slot.outputAckedThrough });
    try {
      const runtime = this.adoptRecoveryRuntime(record, child, record.acpSessionId, { busy }, slot.recovery?.submissionId,
        location, slot.session?.agentId);
      this.logger.info({ sessionId: record.id, location, slot: slot.slot }, "reattached retained session");
      return runtime;
    } catch (error) { child.detach?.(); throw error; }
  }

  private makeAttachedRuntime(record: SessionRecord, location: string,
    child: Parameters<AgentRuntime["attachRecovery"]>[0], acpSessionId: string, retained?: { busy: boolean },
    submissionId?: string, slotAgentId?: string): AgentRuntime {
    // The running process keeps what it started with, not what was saved since.
    const started = this.startedIdentity(record, location, (child as { slot?: number }).slot, acpSessionId,
      submissionId, slotAgentId);
    const plan = this.planRuntimeSpawn(record, true, started ?? undefined);
    const runtime = this.makeRuntime(record, plan, plan.model, plan.effort, started?.fastModeAtStart, location);
    // Its turn may have timed out and finished while no controller was attached.
    const ended = retained && submissionId ? this.store.turnAttempts.findByRemoteSlot(
      location, (child as { slot?: number }).slot!, acpSessionId, submissionId)?.outcome?.error : undefined;
    const cfg = this.store.readConfig(this.store.get(record.id) ?? record);
    const modes = cfg.codexModes;
    const capabilities = cfg.acpPromptCapabilities;
    runtime.attachRecovery(child, acpSessionId, modes?.sessionId === acpSessionId ? modes : undefined,
      Date.parse(record.updatedUtc),
      retained && { ...retained, timedOut: /^(turn )?timed out/.test(ended ?? "") },
      capabilities?.sessionId === acpSessionId ? capabilities.capabilities ?? undefined : undefined,
      cfg.advertisedCommands?.sessionId === acpSessionId ? cfg.advertisedCommands.names : undefined);
    runtime.sendBeforeNextPrompt(() => this.liveSettings(record, { agentId: plan.agentId, location }));
    const current = this.describeConfig(record);
    // Compare explicit models and folders.
    const differs = (field: "model" | "cwd", was: string) =>
      current[field].source !== "default" && was !== (current[field].value ?? "");
    const startedCwd = started?.cwd || current.cwd.value;
    const cwdChanged = differs("cwd", startedCwd);
    const modelChanged = !!started && differs("model", started.model);
    // An ignored preset can look unset while the catalog catches up.
    const effortChanged = !!started && (current.effort.value !== null || !current.effortIgnoredNote)
      && (started.effort ?? "") !== (current.effort.value ?? "");
    const startedFastMode = started?.fastModeAtStart;
    const fastChanged = startedFastMode !== undefined && startedFastMode !== current.fastMode.value;
    if (started && (cwdChanged || modelChanged || effortChanged || fastChanged
      || started.agent !== current.agent.value || started.location !== current.location.value)) {
      const before = { ...current,
        cwd: cwdChanged ? { ...current.cwd, value: startedCwd } : current.cwd,
        agent: { ...current.agent, value: started.agent },
        location: { ...current.location, value: started.location },
        model: modelChanged ? { ...current.model, value: started.model } : current.model,
        effort: effortChanged ? { ...current.effort, value: started.effort || null } : current.effort,
        fastMode: fastChanged ? { ...current.fastMode, value: startedFastMode } : current.fastMode,
      };
      // Run this first and any change already waiting after it. Coalescing would drop this one,
      // and only this one knows what the process started with.
      const waiting = this.pendingRuntimeTransitions.get(record.id);
      this.queueRuntimeTransition(record.id, async keepSessionOnCwdChange => {
        const saved = this.store.get(record.id) ?? record;
        // A newer saved session (Migrate) is already the replacement: retire only the old process.
        if (saved.acpSessionId && saved.acpSessionId !== acpSessionId) {
          await this.invalidate(record.id, { clearAcpSession: false });
        } else await this.applySavedRuntimeSelection(saved, before, keepSessionOnCwdChange, false,
          { model: current.model.value, effort: current.effort.value });
        await waiting?.apply(waiting.keepSessionOnCwdChange);
      // The attempt does not say whether a folder save kept the conversation, so keep it.
      }, { replacePending: true, reload: waiting?.reload, cwdChanged, keepSessionOnCwdChange: true });
    }
    if (capabilities?.sessionId !== acpSessionId) {
      this.logger.warn({ sessionId: record.id, acpSessionId },
        "retained session has no recorded prompt capabilities; attachments use the existing file fallback");
    }
    return runtime;
  }

  /** Saved settings a running process can take without being replaced. */
  private liveSettings(record: SessionRecord, binding: { agentId: string; location: string }): SavedSettings {
    const saved = this.describeConfig(this.store.get(record.id) ?? record);
    // A saved switch of agent replaces the process instead.
    if (saved.agent.value !== binding.agentId) return {};
    const { model, raw } = resolveForStart(this.modelCatalog, binding,
      { model: saved.model.value, effort: saved.effort.value ?? undefined });
    const fast = this.getProfile(binding.agentId, binding.location)?.fastMode;
    const configId = model?.effort.mechanism === "configOption" ? model.effort.configId : undefined;
    return {
      // As above, a default is nobody's choice.
      ...(model?.applicationMode === "live" && saved.model.source !== "default" ? { model: raw.model } : {}),
      ...(configId && raw.effort && saved.effort.value && saved.effort.source !== "default"
        ? { effort: { configId, value: raw.effort } } : {}),
      ...(fast?.applicationMode === "live" ? { fast: saved.fastMode.value === true } : {}),
    };
  }

  releaseRecoveryRuntime(recordId: string, runtime: AgentRuntime, retainChild = false): boolean {
    const owned = this.runtimes.get(recordId) === runtime;
    if (owned && retainChild) {
      runtime.releaseRecovery(true);
      return true;
    }
    if (owned) this.runtimes.delete(recordId);
    runtime.releaseRecovery();
    return false;
  }

  /**
   * Resolve spawn inputs without starting the agent. #308: this is the runtime
   * gate for SessionRouter-managed turns: getOrStartRuntime calls it before the
   * warm-cache return, and startRuntime before spawning. Orchestrator checks
   * are courtesy refusals, not sufficient alone. Throwaway runtimes must call
   * assertAgentAllowedForChannel directly when they cannot use this plan.
   */
  planRuntimeSpawn(record: SessionRecord, retained = false, started?: ExecutionIdentity): RuntimeSpawnPlan {
    if (this.store.needsAgyIdentityRebuild(record.id)) {
      throw new Error("Native restoration requires Discord reconstruction before this session can run");
    }
    const location = this.bindRecordLocation(record, started?.location);
    const described = this.describeConfig(record);
    const agentId = started?.agent ?? described.agent.value;
    if (!retained) assertGrokEnabled(agentId, this.grokEnabled);
    const migrationError = this.agyMigrationErrors.get(record.id);
    if (migrationError && ["agy", "agy-old"].includes(agentId)) {
      throw new Error(migrationError);
    }
    // #308: protects normal live turns, queued prompts, wakes, and interrupt
    // redirects; deleting it lets those shared runtime paths bypass the rule.
    const profile = this.resolveProfileForChannel(agentId, record.parentRef ?? record.channelRef, location, retained);
    if (!profile) {
      // #220 / #12: a parked or retired agent gets a message that names the
      // state and the fix. We deliberately do NOT substitute the default
      // agent — that would silently run this thread's prompts on a model
      // nobody chose.
      throw new Error(
        this.unregisteredAgentSessionMessage(
          agentId,
          `Unknown agent profile "${agentId}" for session ${record.id}`
        )
      );
    }
    const cfg = this.store.readConfig(record);
    const wantedEffort = (started?.effort ?? described.effort.value) || undefined;
    const catalogSelection = resolveForStart(this.modelCatalog,
      { agentId, location },
      { model: started?.model ?? described.model.value, effort: wantedEffort }
    );
    const model = catalogSelection.raw.model;
    // Until this runtime observes usage, preserve capacity rather than guess
    // that a resumed history is empty. In particular an explicit switch to a
    // smaller requested model cannot redefine how much context history needs.
    // A legacy resume with no capacity record refuses only substitution.
    const budget = cfg.lastContextUsage?.budget;
    const budgetMatches = matchesContextBudget(budget, { agentId, location,
      acpSessionId: record.acpSessionId, model: catalogSelection.normalized.model,
      requestedTier: profile.requestedContextTier ?? null });
    const fallbackContextTokens = record.acpSessionId
      ? budgetMatches && budget && validContextUsage(budget.used, budget.promptBudget) ? budget.promptBudget : null
      : catalogSelection.model?.context.effective ?? null;
    const effort = catalogSelection.raw.effort;
    // A saved `default` asks for the model's default, so nothing is lacking.
    const { normalized } = catalogSelection;
    const effortFallback = wantedEffort && wantedEffort !== "default" && wantedEffort !== normalized.effort
      ? { model: normalized.model, saved: wantedEffort, used: normalized.effort } : undefined;
    // Null when the binding has no catalog yet (#339 rule 15). The runtime
    // treats an absent descriptor as "this agent advertises no effort control",
    // which is the same thing we would say about an agent that has none.
    const effortDescriptor = catalogSelection.model?.effort;
    const cwd = described.cwd.value;
    // #37: never request Fast from an agent that has no such concept — that
    // would be an un-actionable refusal on every single turn. Whether the live
    // session honors it is decided against its advertised config options.
    const fastMode = described.fastMode.value === true && profile.fastMode !== undefined;

    if (this.seamMcp && this.seamMcp.getPort() === undefined) {
      this.logger.warn(
        { session: record.id },
        "seam-mcp enabled but server port not yet available; skipping injection"
      );
    }

    const { mcpServers } = planSeamMcpInjection({
      sessionId: record.id,
      globalMcpServers: this.mcpServers,
      seamMcp: this.seamMcp,
      // Reuse the Discord-session token. Rotating on every runtime start
      // (redeploy, agent crash, invalidate) makes Grok's HTTP MCP reconnect
      // send a header the new process no longer knows.
      reuseToken: true,
    });
    // Every production runtime belongs to a bridge. Project MCP configuration
    // is therefore resolved on the execution host, including `local`; reading
    // it here would recreate the second spawn/configuration implementation
    // that #575 removes.
    if (!this.executionBridge?.isBridgeSession(record.id)) {
      throw new Error(`Session ${record.id} has no execution bridge binding`);
    }
    const mux = this.executionBridge.muxForLocation(location);
    if (!mux) {
      // Refuse this host-bound session only. Other bridge locations and all
      // non-agent control-plane surfaces remain available (#575 blast radius).
      throw new Error(`Session ${record.id} is bound to bridge "${location}" that is not connected`);
    }
    const bridgeHealth: RuntimeSpawnPlan["bridgeHealth"] = mux;
    const spawnChild: RuntimeSpawnPlan["spawnChild"] = async (modelOverride, effortOverride) =>
      spawnRemoteSlot(mux, {
        threadIdentity: await this.threadIdentity(record, { agentId, location }),
        mcpServers,
        agentId,
        model: modelOverride,
        // Seam selects the scalar. Bridge recovery owns same-model rung 1
        // only; transporting this plan never delegates execution identity.
        modelFallbacks: this.planModelFallbacks({ agentId, location }, modelOverride ?? model, effortOverride, fallbackContextTokens),
        effort: effortOverride,
        cwd,
        rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY,
      });

    return {
      agentId,
      location,
      profile,
      model,
      fallbackContextTokens,
      effort,
      ...(effortFallback ? { effortFallback } : {}),
      ...(effortDescriptor ? { effortDescriptor } : {}),
      fastMode,
      cwd,
      mcpServers,
      bridgeHealth,
      spawnChild,
    };
  }

  /** Where the session's running agent is, whatever is saved for its next turn. */
  runtimeLocation(sessionId: string): string | undefined {
    const runtime = this.runtimes.get(sessionId);
    return runtime && this.runtimeLocations.get(runtime);
  }

  /**
   * Bind every session to its execution bridge before planning. `local` is a
   * separate bridge process, not an in-process direct-spawn exception (#575).
   */
  bindRecordLocation(record: SessionRecord, locationOverride?: string): string {
    const location =
      locationOverride ??
      resolveThreadLocation({ threadPresets: this.threadPresets }, record.channelRef);
    const runtime = this.runtimes.get(record.id);
    const executionLocation = runtime ? this.runtimeLocations.get(runtime) : location;
    if (executionLocation !== undefined) this.bindSessionLocationFn?.(record.id, executionLocation);
    return location;
  }

  async threadIdentity(record: Pick<SessionRecord, "platform" | "channelRef" | "parentRef">,
    binding: { agentId: string; location: string }): Promise<ThreadIdentity> {
    return {
      threadId: record.channelRef,
      channelId: record.parentRef ?? record.channelRef,
      agentId: `${binding.agentId}@${binding.location}`,
    };
  }

  /** Live session row wins over the captured startRuntime record. */
  private livePermissionMode(record: SessionRecord): PermissionPolicyMode {
    const live = this.store.get(record.id) ?? record;
    return resolvePermissionMode(this.store.readConfig(live), this.permissionDefault(live.platform));
  }

  private permissionDefault(platform: string): PermissionPolicyMode {
    return this.defaultPermissionModes.get(platform) ?? this.defaultPermissionMode;
  }

  /** Isolated and helper sessions use the same live policy. */
  permissionOptions(record?: SessionRecord): Pick<ConstructorParameters<typeof AgentRuntime>[0], "permissionMode"> {
    return {
      permissionMode: () => record ? this.livePermissionMode(record) : this.defaultPermissionMode,
    };
  }

  /** An adopted isolated turn keeps its captured policy, not later thread edits. */
  recoveryClientOptions(record: SessionRecord) {
    const mode = resolvePermissionMode(this.store.readConfig(record), this.permissionDefault(record.platform));
    return this.clientOptions(record, () => mode);
  }

  private clientOptions(record: SessionRecord, permissionMode = () => this.livePermissionMode(record)):
    Pick<ConstructorParameters<typeof AgentRuntime>[0], "permissionMode" | "permissionPolicy" |
      "elicitationHandler" | "completeElicitationHandler" | "cancelElicitations"> {
    return {
      permissionMode,
      permissionPolicy: async (req, context) => {
        const mode = permissionMode();
        if (mode === "always") {
          const opt = req.options.find((o) => o.kind?.startsWith("allow_")) ?? req.options[0];
          if (opt) return { outcome: { outcome: "selected", optionId: opt.optionId } };
          return { outcome: { outcome: "cancelled" } };
        }
        if (mode === "ask" && this.askUser) {
          try {
            return await this.askUser(this.store.get(record.id) ?? record, req, context);
          } catch (err) {
            this.logger.warn({ err, sessionId: record.id }, "askUser failed; denying");
            return { outcome: { outcome: "cancelled" } };
          }
        }
        return { outcome: { outcome: "cancelled" } };
      },
      elicitationHandler: async (request, context) => {
        const slot = this.runtimes.get(record.id)?.getSlot();
        return handleElicitationWithPermissionPolicy({
          request,
          context: { ...context, ...(slot !== undefined ? {
            owner: { location: this.describeConfig(record).location.value, slot },
          } : {}) },
          mode: permissionMode(),
          elicitUser: this.elicitUser,
          record: this.store.get(record.id) ?? record,
        });
      },
      completeElicitationHandler: async (notification) => {
        await this.completeElicitation?.(this.store.get(record.id) ?? record, notification);
      },
      cancelElicitations: async (acpSessionId) => {
        await this.cancelElicitations?.(
          { ...(this.store.get(record.id) ?? record), acpSessionId: acpSessionId ?? "" },
          "cancelled",
          "The running turn was cancelled before this request completed."
        );
      },
    };
  }

  private async startRuntime(record: SessionRecord, recovery?: { resumeSessionId: string }, requireEffort?: boolean,
    maintenanceCommandId?: string):
    Promise<{ runtime: AgentRuntime; adopted: boolean }> {
    const maintenanceBinding = maintenanceCommandId
      ? { messageId: maintenanceCommandId, phase: "applied" as const } : undefined;
    const plan = this.planRuntimeSpawn(record);
    const mux = this.executionBridge?.muxForLocation(plan.location);
    if (record.acpSessionId && mux?.adopt && plan.bridgeHealth?.sendCmd) {
      const retained = async () => {
        const reply = await plan.bridgeHealth!.sendCmd!("listSlots", {}) as { health?: BridgeSlotHealth[] };
        return reply.health?.find(row => row.alive && this.retainedSlotSession(plan.location, row)?.id === record.id);
      };
      let slot = await retained();
      // A kill sent as the bridge returned takes a moment to end the process.
      for (let check = 0; check < 20 && slot && mux.killHeld?.(slot.slot); check += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        slot = await retained();
      }
      if (slot && !mux.killHeld?.(slot.slot)) {
        const child = mux.adopt(slot.slot, { allowAppTraffic: true, afterSeq: slot.outputAckedThrough });
        const busy = this.retainedBusy(record, slot);
        try {
          const runtime = this.makeAttachedRuntime(record, plan.location, child, record.acpSessionId, { busy },
            slot.recovery?.submissionId, slot.session?.agentId);
          return { runtime, adopted: true };
        }
        catch (error) { child.detach(); throw error; }
      }
    }
    const identity = { agentId: plan.agentId, location: plan.location, requestedModel: plan.model,
      effort: plan.effort, cwd: plan.cwd, acpSessionId: recovery?.resumeSessionId ?? record.acpSessionId };
    const matched = matchingModelAcquisition(this.store.readConfig(record).modelAcquisition, identity);
    // Boot/watcher retries cannot replenish exhaustion. A new ordinary user
    // turn may try again: exhaustion refuses one recovery, not this thread for
    // all time (the provider/catalog may have recovered since the last turn).
    const saved = matched?.phase === "exhausted" && !recovery ? undefined : matched;
    const configIdentity = (row: SessionRecord) => executionIdentity({ agentId: row.agentId, cwd: row.repoPath, config: row.configJson });
    const admittedConfig = configIdentity(record);
    const selected = saved?.plan.alternatives[saved.index];
    const budget = this.store.readConfig(record).lastContextUsage?.budget;
    const selectedBudget = selected && matchesContextBudget(budget, {
      agentId: plan.agentId, location: plan.location, acpSessionId: identity.acpSessionId,
      model: selected.normalizedModel, requestedTier: plan.profile.requestedContextTier ?? null,
    }) && budget && validContextUsage(budget.used, budget.promptBudget) ? budget.promptBudget : 0;
    // The recorded capacity floor belongs to this exact session/configuration.
    // A later valid usage sample can increase it, never make a stale selection
    // authorize a smaller model. Unrelated usage is already rejected by the
    // context-budget identity helper in planRuntimeSpawn.
    // After a move to a larger model, the last sample may still describe the
    // ORIGINAL model. Without usage matched to the selected model/session,
    // its full window is the conservative bound; the old sample cannot grant
    // a subsequent smaller substitution. Carry that bound through trying as
    // well, so another restart during load does not forget it.
    const resumedCapacity = selectedBudget || selected?.contextWindow || 0;
    const floor = Math.max(plan.fallbackContextTokens ?? 0, saved?.plan.requiredContextTokens ?? 0, resumedCapacity) || null;
    const fallbacks = this.planModelFallbacks({ agentId: plan.agentId, location: plan.location }, plan.model, plan.effort, floor);
    const acquired = await acquireWithModelFallback({
      identity, plan: fallbacks,
      saved: saved ? { ...saved, plan: { ...saved.plan, requiredContextTokens: floor } } : undefined,
      save: state => {
        const live = this.store.get(record.id) ?? record;
        if (live.acpSessionId !== record.acpSessionId || configIdentity(live) !== admittedConfig) {
          // Refuse only this stale acquisition, not the user's new selection.
          throw new Error("Thread configuration changed during model acquisition");
        }
        const updated = { ...live, acpSessionId: state.identity.acpSessionId,
          configJson: JSON.stringify({ ...this.store.readConfig(live), modelAcquisition: state }),
          updatedUtc: new Date().toISOString() };
        this.store.upsert(updated, { source: "SessionRouter.startRuntime", cause: `model acquisition ${state.phase}`,
          ...(state.phase === "selected" && maintenanceBinding ? { spaceMaintenance: maintenanceBinding } : {}) });
        Object.assign(record, updated);
      },
      acquire: (model, effort) => this.startRuntimeCandidate(record, recovery, plan, model, effort, requireEffort),
      sessionId: result => result.sessionId,
      notice: (result, notice) => result.runtime.queueModelFallbackNotice(notice),
      discard: result => result.runtime.dispose(),
    });
    // The selected cursor and ACP id are saved together above. A successful
    // original request has no cursor; keep its existing persistence behavior.
    const { runtime, sessionId } = acquired;
    if (plan.effortFallback) this.noteEffortFallback(record, plan.agentId, plan.effortFallback, runtime);
    try {
      const cfg = this.store.readConfig(this.store.get(record.id) ?? record);
      const clearCursor = runtime.modelOverride === plan.model && cfg.modelAcquisition !== undefined;
      const capabilities = { sessionId, capabilities: runtime.getPromptCapabilities() ?? null };
      const capabilitiesChanged = JSON.stringify(cfg.acpPromptCapabilities) !== JSON.stringify(capabilities);
      if (record.acpSessionId !== sessionId || clearCursor || capabilitiesChanged) {
        if (clearCursor) delete cfg.modelAcquisition;
        cfg.acpPromptCapabilities = capabilities;
        const updated = { ...record, acpSessionId: sessionId,
          configJson: JSON.stringify(cfg), updatedUtc: new Date().toISOString() };
        this.store.upsert(updated, { source: "SessionRouter.startRuntime", cause: "acquired provider session",
          ...(maintenanceBinding ? { spaceMaintenance: maintenanceBinding } : {}) });
        Object.assign(record, updated);
      }
    } catch (error) {
      await runtime.dispose();
      throw error;
    }
    return { runtime, adopted: false };
  }

  /** Says once that this thread's saved level is not the one the agent started with. */
  private noteEffortFallback(record: SessionRecord, agentId: string,
    { model, saved, used }: NonNullable<RuntimeSpawnPlan["effortFallback"]>, runtime: AgentRuntime): void {
    const key = `${agentId}/${model}:${saved}`;
    if (this.store.readConfig(this.store.get(record.id) ?? record).effortNoteSent === key) return;
    runtime.queueStartNotice(
      `⚠️ Effort \`${saved}\` isn't available for \`${model}\`, so this thread is using \`${used}\`.`,
      // Marked when it is sent, so a runtime that never prompts does not use it up.
      () => {
        const live = this.store.get(record.id);
        if (!live) return;
        const configJson = this.store.writeConfig({ ...this.store.readConfig(live), effortNoteSent: key });
        this.store.upsert({ ...live, configJson });
        record.configJson = configJson;
      });
  }

  private patchConfig(record: SessionRecord, patch: Partial<SessionConfigState>): void {
    const live = this.store.get(record.id);
    if (!live) return;
    const configJson = this.store.writeConfig({ ...this.store.readConfig(live), ...patch });
    this.store.upsert({ ...live, configJson });
    record.configJson = configJson;
  }

  private keptSettings(record: SessionRecord): KeptSettings {
    return this.store.readConfig(this.store.get(record.id) ?? record).keptSettings ?? {};
  }

  /** Back on the default, so a refusal of the same level later is news again. */
  private forgetEffortRefusal(record: SessionRecord): void {
    const live = this.store.get(record.id) ?? record;
    const saved = this.describeConfig(live).effort.value;
    if (saved && saved !== "default") return;
    if (this.store.readConfig(live).effortRefusalTold) this.patchConfig(record, { effortRefusalTold: undefined });
  }

  private makeRuntime(
    record: SessionRecord,
    plan: RuntimeSpawnPlan,
    model: string,
    effort: string | undefined,
    fastModeAtStart: boolean | undefined,
    executionLocation = plan.location,
  ): AgentRuntime {
    const { agentId, location, profile, effortDescriptor, mcpServers } = plan;
    this.forgetEffortRefusal(record);
    const betweenTurns = this.betweenTurnsOutput?.(record);
    const modeRecord = () => {
      const live = this.store.get(record.id);
      if (!live) return;
      const selected = resolveChannelPreset({ channelPresets: this.channelPresets, threadPresets: this.threadPresets },
        live.parentRef ?? undefined, live.channelRef).agent?.value ?? live.agentId;
      return selected === agentId ? live : undefined;
    };
    const runtime = new AgentRuntime({
      profile,
      fastModeAtStart,
      ...(betweenTurns ? { betweenTurns } : {}),
      logger: this.logger.child({ session: record.id }),
      mcpServers,
      spawnFn: plan.spawnChild,
      bridgeHealth: plan.bridgeHealth,
      isAbandonedRecoveryArm: (sessionId, submissionId) =>
        this.store.turnAttempts.hasAbandonedRecoveryArm(record.channelRef, sessionId, submissionId),
      modelFallbacks: (requestedModel, used, requestedEffort) =>
        this.planModelFallbacks({ agentId, location }, requestedModel, requestedEffort, used ?? plan.fallbackContextTokens ?? null),
      ...(effortDescriptor ? { effortDescriptor } : {}),
      onDead: () => {
        this.logger.info({ sessionId: record.id }, "agent process died; evicting runtime for auto-resume");
        this.runtimes.delete(record.id);
      },
      onCatalogRefresh: async candidate => {
        await this.modelCatalog.refresh({ agentId, location }, "session", { candidate });
      },
      catalogContext: model => {
        const snapshot = this.modelCatalog.lookup({ agentId, location }).snapshot;
        const scope = this.getProfile(agentId, location)?.catalog.scope();
        if (!snapshot || snapshot.candidate.scope.fingerprint !== scope?.fingerprint) return;
        const row = snapshot.candidate.models.find(row => row.id === model);
        const maxTokens = row?.context.effective;
        const observation = row?.evidence?.filter(evidence => evidence.kind === "live-observation"
          && evidence.scopeRef === scope.fingerprint && evidence.resolvedModel === model
          && evidence.context?.effective === maxTokens)
          .sort((a, b) => (a.observedAt ?? "").localeCompare(b.observedAt ?? "")).at(-1);
        return maxTokens ? { modelId: model, scopeRef: scope.fingerprint, maxTokens,
          observedAt: observation?.observedAt, runtimeVersion: observation?.runtimeVersion } : undefined;
      },
      ...this.clientOptions(record),
      modeOwned: () => modeRecord() !== undefined,
      chosenMode: () => {
        const selected = modeRecord();
        return selected && this.store.readConfig(selected).mode;
      },
      refusals: {
        model: () => this.describeConfig(this.store.get(record.id) ?? record).model.value,
        get: () => this.store.readConfig(this.store.get(record.id) ?? record).effortRefusalTold,
        set: key => this.patchConfig(record, { effortRefusalTold: key }),
        kept: () => this.keptSettings(record),
        keep: change => {
          const kept = { ...this.keptSettings(record), ...change };
          this.patchConfig(record, { keptSettings: Object.values(kept).some(Boolean) ? kept : undefined });
        },
      },
      carriedMode: {
        get: () => {
          const selected = modeRecord();
          return selected && this.store.readConfig(selected).modeCarried;
        },
        set: modeCarried => {
          const live = modeRecord();
          if (!live) return;
          const cfg = this.store.readConfig(live);
          if (JSON.stringify(cfg.modeCarried) === JSON.stringify(modeCarried)) return;
          this.store.upsert({ ...live, configJson: this.store.writeConfig({ ...cfg, modeCarried }) });
        },
      },
      onSessionModes: info => {
        if (profile.id !== "codex") return;
        const live = this.store.get(record.id) ?? record;
        const cfg = this.store.readConfig(live);
        const modes = { sessionId: info.sessionId, availableModes: info.availableModes, currentModeId: info.currentModeId };
        if (JSON.stringify(cfg.codexModes) === JSON.stringify(modes)) return;
        this.store.upsert({ ...live, configJson: this.store.writeConfig({ ...cfg, codexModes: modes }) });
      },
      onCommands: (sessionId, names) => {
        const live = this.store.get(record.id);
        if (!live) return;
        const cfg = this.store.readConfig(live);
        const advertisedCommands = { sessionId, names };
        if (JSON.stringify(cfg.advertisedCommands) === JSON.stringify(advertisedCommands)) return;
        this.store.upsert({ ...live, configJson: this.store.writeConfig({ ...cfg, advertisedCommands }) });
      },
      ...(this.sessionLoadTimeoutMs !== undefined
        ? { loadSessionTimeoutMs: this.sessionLoadTimeoutMs }
        : {}),
    });
    this.runtimeLocations.set(runtime, executionLocation);
    runtime.modelOverride = model;
    runtime.effortOverride = effort;
    return runtime;
  }

  private async startRuntimeCandidate(record: SessionRecord, recovery: { resumeSessionId: string } | undefined,
    plan: RuntimeSpawnPlan, model: string, effort: string | undefined, requireEffort?: boolean): Promise<{ runtime: AgentRuntime; sessionId: string }> {
    // Channel/thread presets are the source of truth for locked-down
    // channels: re-resolved on every runtime start (not just session
    // creation) so a stored record can never drift from the config file —
    // whatever's in CHANNEL_PRESETS_FILE wins, regardless of what's in the
    // DB. See resolveChannelPreset in config.ts.
    const { fastMode, cwd } = plan;

    // A new process runs what it is started with.
    if (Object.keys(this.keptSettings(record)).length > 0) {
      this.patchConfig(record, { keptSettings: undefined });
    }
    const runtime = this.makeRuntime(record, plan, model, effort, plan.fastMode);
    const preserveSession = recovery || (model !== plan.model && record.acpSessionId
      ? { resumeSessionId: record.acpSessionId } : undefined);
    try {
      await runtime.start();
      if (preserveSession && !runtime.supportsSessionLoad()) {
        throw new Error("Strict resume refused: provider does not advertise session/load");
      }

      if (record.acpSessionId || recovery?.resumeSessionId) {
        // The acquisition owner retries failures; a saved conversation never
        // falls through to session/new.
        await runtime.loadSession({
          sessionId: recovery?.resumeSessionId ?? record.acpSessionId,
          cwd,
          model,
          acquisitionModelFallback: true,
          ...(effort ? { effort } : {}),
          ...(requireEffort ? {} : { reportRefusedEffort: true }),
          // #37: the persisted REQUEST, for reporting only. loadSession
          // never applies Fast — re-enabling it on a session that already
          // has history is the repricing case the design forbids.
          ...(fastMode ? { fastMode: true } : {}),
          ...(preserveSession ? { strictModel: true } : {}),
        });
        if (preserveSession && runtime.getSessionInfo()?.sessionId !== preserveSession.resumeSessionId) {
          throw new Error("Strict resume refused: loaded runtime has a different ACP session");
        }
        if (recovery) {
          const current = this.store.get(record.id);
          if (current?.acpSessionId && current.acpSessionId !== recovery.resumeSessionId) {
            throw new Error("Strict resume refused: thread session changed during acquisition");
          }
        }
        this.logger.debug(
          { sessionId: record.id, acpSessionId: record.acpSessionId },
          "resumed acp session"
        );
        return { runtime, sessionId: recovery?.resumeSessionId ?? record.acpSessionId };
      }

      const info = await runtime.newSession({
        cwd,
        model,
        acquisitionModelFallback: true,
        // Refuse only an unapplied substitute; do not announce a sibling and
        // then prompt whichever default the provider happened to retain.
        ...(model !== plan.model ? { strictModel: true } : {}),
        ...(effort ? { effort } : {}),
        ...(requireEffort ? {} : { reportRefusedEffort: true }),
        // #37: Fast is a session-start dimension, so it is passed HERE only.
        // The resume branch above deliberately omits it — re-enabling Fast on a
        // loaded session is the repricing case the design forbids.
        ...(fastMode ? { fastMode: true } : {}),
      });
      // The acquisition owner commits the ACP id with its model cursor. No
      // prompt has been sent here, so a rejected initial selection owns no work.
      return { runtime, sessionId: info.sessionId };
    } catch (err) {
      // A failed replacement must not leak an untracked child: getOrStartRuntime
      // caches only successful starts, so invalidate() cannot see this runtime.
      await runtime.dispose().catch((disposeErr) =>
        this.logger.warn(
          { err: disposeErr, sessionId: record.id },
          "failed to dispose runtime after session start failure"
        )
      );
      throw err;
    }
  }

  private retireRuntime(
    sessionId: string,
    rt: AgentRuntime,
    reason: "idle_ttl" | "invalidate" | "shutdown" | "offline_move"
  ): Promise<void> {
    const existing = this.retirements.get(sessionId);
    if (existing) return existing;
    if (this.runtimes.get(sessionId) !== rt) return Promise.resolve();

    // Claim retirement synchronously before dispose yields. getOrStartRuntime
    // sees the barrier and cannot overlap a new process with the old one.
    this.runtimes.delete(sessionId);
    const detach = reason === "shutdown" || reason === "offline_move";
    if (reason === "shutdown") this.logger.info({ sessionId }, "shutdown: detaching the retained session from this controller");
    let retirement!: Promise<void>;
    retirement = (detach ? rt.detach(reason === "offline_move" ? { stopWhenReachable: true } : undefined) : rt.dispose())
      .catch((err) => {
        this.logger.warn({ err, sessionId, reason }, "runtime retirement failed");
      })
      .finally(() => {
        if (this.retirements.get(sessionId) === retirement) {
          this.retirements.delete(sessionId);
        }
      });
    this.retirements.set(sessionId, retirement);
    return retirement;
  }
}

export function normalizeRole(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const role = value.trim();
  return !role || role.toLowerCase() === "auto" ? null : role;
}
