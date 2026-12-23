import type { ChildProcessByStdio } from "node:child_process";
import type { Readable as NodeReadable, Writable as NodeWritable } from "node:stream";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { ContextUsage, ISessionManager, SessionSummary } from "./session-manager.js";
import type { FastModeDescriptor } from "./fast-mode.js";
import type { AdapterCatalogCandidate, AdapterCatalogSource } from "./model-catalog.js";
import type { AdapterErrorClassification } from "./error-classification.js";
import type { CodexUsageData } from "./profiles/codex-session-manager.js";

/**
 * Adapter contract version advertised by in-process local agents via
 * `describe()`. Bumped when the §4 surface itself changes (not per agent).
 */
export const AGENT_ADAPTER_VERSION = 4;

/** How an agent exposes reasoning effort. See `AgentAdapter.effort`. */
export type EffortMechanism =
  | "meta"
  | "configOption"
  | "modelBaked"
  | "spawnArgs"
  | "none";

export interface EffortDescriptor {
  readonly mechanism: EffortMechanism;
  /** ACP config option id for mechanism "configOption" (e.g. "reasoning_effort"). */
  readonly configId?: string;
  /** Levels the picker should offer. Empty ⇒ effort is not separately settable. */
  readonly levels: ReadonlyArray<string>;
}

export interface AdapterModel {
  modelId: string;
  name: string;
  contextLimit?: number;
  /** How Seam should make image attachments available to this model.
   *  `native` sends ACP image blocks when the transport supports them;
   *  `tool` stages images for an inspection tool; `none` stages without
   *  claiming a vision capability. Omitted preserves legacy ACP discovery. */
  visionMode?: "native" | "tool" | "none";
}

/**
 * Snapshot returned by `AgentAdapter.describe()`. `effort.mechanism` is
 * always present so callers can round-trip values like grok's `spawnArgs`.
 */
export interface AdapterDescribe {
  /** Optional launch request; NOT confirmation of the served context tier. */
  requestedContextTier?: string;
  version: number;
  models: ReadonlyArray<AdapterModel>;
  effort: EffortDescriptor;
  promptCaps?: Record<string, unknown>;
  /** Non-secret, host-resolved launch/provenance facts for bridge inventory. */
  runtime?: AdapterRuntimeDescriptor;
}

export interface AdapterRuntimeDescriptor {
  /** Opaque, non-reversible identity of the complete private launch tuple. */
  identity?: string;
  executable: string;
  argv: ReadonlyArray<string>;
  cwd: string;
  environment: Readonly<Record<string, string>>;
  /** Allowlisted variable names; values are deliberately never inventoried. */
  environmentKeys?: ReadonlyArray<string>;
  /** SHA-256 of the ordered approved environment, never the values themselves. */
  environmentFingerprint?: string;
  /** How this descriptor maps onto the process actually advertised over ACP. */
  topology?: "native-acp" | "virtual-acp-native-cli";
  /** Managed root that contains content-addressed, non-writable releases. */
  immutableRoot?: string;
  /** Native AGY runs each child in the admitted session workspace. */
  cwdPolicy?: "fixed" | "session";
  stateDir?: string;
  conversationDir?: string;
  credentialScope?: string;
  provenance: {
    source: string;
    version: string;
    commit?: string;
    sha256?: string;
  };
  /** Additional exact host runtimes required by the adapter. */
  dependencies?: ReadonlyArray<{
    executable: string;
    version: string;
    sha256?: string;
  }>;
}

/** Idempotent startup/pre-spawn hook declared by `prepare()`. */
export interface PrepareStep {
  id: string;
  description?: string;
}

/**
 * Pinned install recipe (§6). Local PR1 stubs `{ supported: false }` —
 * `install()` must not actually install anything.
 */
export interface InstallRecipe {
  supported: boolean;
  recipeId?: string;
  steps?: ReadonlyArray<string>;
}

export interface WorkspaceInfo {
  id: string;
  path: string;
  name?: string;
}

/** Host-side file ferry payload (§4.2). Local `readAttachment` stubs `null`. */
export interface AttachmentBytes {
  bytes: Uint8Array;
  filename: string;
  size: number;
}

export type AgentHarness = "claude" | "codex" | "copilot" | "grok" | "agy" | "unknown";

/** Existing error parser, independent of execution identity and capabilities. */
export type ErrorClassifierId = "claude" | "codex" | "copilot" | "grok" | "agy" | "unknown";

/** Portable serializer reference, independent of identity and other controls. */
export type SessionMetaCodecId = "claude" | "unknown";

/** Host-qualified credential context, not a login or a sharing assertion. */
export interface AgentAccountContext {
  readonly provenance: "configured-context" | "observed-context" | "unknown";
  /** Existing non-secret context identity, when actually available. */
  readonly contextKey?: string;
}

export interface AgentExecutionIdentity {
  readonly harness: AgentHarness;
  readonly provider: string;
  readonly account: AgentAccountContext;
}

export const UNKNOWN_AGENT_IDENTITY: AgentExecutionIdentity = {
  harness: "unknown", provider: "unknown", account: { provenance: "unknown" },
};

/** Portable ACP client capabilities published by the process-owning host. */
export type AgentClientMetadata = Pick<AgentAdapter,
  "displayName" | "defaultModel" | "brand" | "requestedContextTier" |
  "restrictDiscordAccess" | "mcpServersAtSpawn" | "sessionsBoundToCwd" |
  "claudeSessionOptions" | "errorClassifier" | "sessionMetaCodec"
> & Partial<AgentExecutionIdentity> & {
  /** Wire null preserves explicit absence across JSON; omitted is legacy. */
  effort?: EffortDescriptor | null;
  fastMode?: FastModeDescriptor | null;
  submissionSignals?: AgentAdapter["submissionSignals"] | null;
  catalogScope?: import("./model-catalog.js").CatalogScope;
  sessionManagement: { history: boolean; repair: boolean } | null;
};

/**
 * Agent adapter contract. `spawn(modelOverride?, effortOverride?, mcpServers?, slot?)`
 * keeps cwd/env on `slot`, rather than `spawn(cwd, opts)`.
 */
export interface AgentAdapter extends AgentExecutionIdentity {
  /** Stable id used in commands and DB rows ("copilot", "claude-code", …). */
  readonly id: string;

  /** Human-readable name. */
  readonly displayName: string;

  /**
   * Status-card brand key (#96): names the *service*, not the harness.
   * Defaults to the declared provider's asset name. Set this to pin a
   * different logo without changing provider or catalog identity.
   */
  readonly brand?: string;

  /** Default model id this agent should use unless the session overrides it. */
  readonly defaultModel: string;
  readonly requestedContextTier?: string;

  /** Required operational model/capability source and portable selection codec. */
  readonly catalog: AdapterCatalogSource;

  /** Optional non-secret host launch descriptor, transported in bridge inventory. */
  readonly runtime?: AdapterRuntimeDescriptor;

  /**
   * If true, the agent's host has network restrictions that block Discord
   * (CDN URLs, etc.). When true, attachments are downloaded server-side and
   * written to the agent's filesystem via `sessionManager.writeAttachment`;
   * the LLM gets a local file path in the prompt instead of a Discord URL.
   */
  readonly restrictDiscordAccess?: boolean;

  /**
   * Optional config/data directory used by this profile. Profiles that
   * support multi-account isolation (Claude, Copilot) expose this so other
   * subsystems (e.g. usage fetching) can locate the right credentials file.
   */
  readonly configDir?: string;

  /** Spawn the agent as an ACP server over stdio.
   *  @param modelOverride — when set, the spawned process should use this model
   *  instead of the profile default. Used for non-Anthropic backends where
   *  `setModel()` (ACP config option) is rejected by the adapter.
   *  @param effortOverride — when set, the spawned process should use this
   *  reasoning effort level. Used for agents that accept effort via CLI flags
   *  (e.g. Grok `--reasoning-effort`). */
  spawn(
    modelOverride?: string,
    effortOverride?: string,
    /**
     * Per-runtime MCP servers. Most ACP agents consume these from
     * `session/new` / `session/load` and can ignore this argument. Copilot CLI
     * does not: it must receive them at process spawn via
     * `--additional-mcp-config`, otherwise a resumed process loses seam-MCP.
     */
    mcpServers?: McpServer[],
    /**
     * Per-slot process context. `cwd` overrides the cwd this adapter was built
     * with; `env` is overlaid on its environment. Agents that take the
     * workspace from ACP `session/new` ignore it. Copilot CLI binds the repo
     * and `GH_TOKEN` when the process starts, so it reads both — a bridge
     * slot's repo is not the bridge process cwd.
     */
    slot?: { cwd?: string; env?: NodeJS.ProcessEnv }
  ): ChildProcessByStdio<NodeWritable, NodeReadable, NodeReadable>;

  /**
   * This adapter consumes `mcpServers` when its process is spawned, so the
   * runtime must not send the same named servers again in ACP `session/new`
   * or `session/load`. Copilot needs this because duplicate names are rejected
   * during resume and can leave a restored session without callable tools.
   */
  readonly mcpServersAtSpawn?: boolean;
  /** A saved session only loads from the folder it started in. */
  readonly sessionsBoundToCwd?: boolean;
  /** Supported, opt-in SDK feed. Absent is explicitly unknown, never rejection. */
  readonly submissionSignals?: "claude_sdk";
  readonly claudeSessionOptions?: {
    thinkingDisplay?: "summarized" | "omitted";
  };
  /** Omitted host reference preserves legacy serializer selection. */
  readonly sessionMetaCodec?: SessionMetaCodecId | null;

  /**
   * How this agent exposes reasoning effort, if at all. Drives both the
   * `/seam config effort` picker (which levels to offer, or whether to show it)
   * and the application path in AgentRuntime:
   *   - "meta"        → folded into `session/new` `_meta` via `newSessionMeta`
   *                     (Claude: `_meta.claudeCode.options.effort`).
   *   - "configOption"→ applied after session creation via ACP
   *                     `setSessionConfigOption` (Copilot: `reasoning_effort`).
   *   - "modelBaked"  → effort is part of the model choice; no separate control
   *                     (agy ships high/med/low model variants).
   *   - "spawnArgs"   → passed as a CLI flag at process spawn (Grok:
   *                     `--reasoning-effort`). No ACP config option / `_meta`.
   *   - "none"        → the agent has no reasoning-effort concept.
   * Omit entirely to mean "not settable" (treated like "none").
   */
  readonly effort?: EffortDescriptor;

  /**
   * Fast-mode option and application policy, if this backend supports it.
   *
   * Declaring this is a claim of *eligibility*, never proof: Fast support
   * varies per model and per wrapper build, so `AgentRuntime` still requires
   * the live session's `configOptions` to advertise `configId` before applying
   * anything. Omit entirely to mean "no Fast mode".
   */
  readonly fastMode?: FastModeDescriptor;

  /**
   * Optional `_meta` payload to attach to `session/new`. Lets a vendor
   * pass extra hints (compaction threshold, reasoning effort) without
   * polluting the generic API. `effort` is one of low|medium|high|xhigh|max;
   * undefined leaves the model's built-in default in place.
   */
  newSessionMeta?(
    modelId?: string,
    effort?: string
  ): Record<string, unknown> | undefined;

  /**
   * Best-effort identity probe: which account is this profile authenticated
   * as. Read from local CLI config files — no network call. Returns `null`
   * when unknown (CLI never logged in, file missing, parse error, profile
   * doesn't support the concept).
   */
  whoami?(): Promise<AgentIdentity | null>;
  sessionManager?: ISessionManager;

  /** Catalog + effort snapshot. Always includes `effort.mechanism`. */
  describe(): AdapterDescribe;

  /**
   * Idempotent startup / pre-spawn hooks (reconciliation, §4.1). Local
   * agents return an empty list — whatever startup work they need stays
   * where it already lives in `index.ts`.
   */
  prepare(): PrepareStep[];

  /**
   * Pinned, allow-listed install recipe (§6). Local stub: not supported;
   * must not install anything.
   */
  install(): InstallRecipe;

  /**
   * Host-side workspace enumeration (§7 / D11). Local: empty — the
   * orchestrator still scans `REPOS_ROOT` itself. Do not invent a scan.
   */
  listWorkspaces(): WorkspaceInfo[];

  /**
   * Side-channel usage readout. Delegates to `sessionManager.getUsage`
   * when present; otherwise `null`.
   */
  usage(
    cwd?: string,
    sessionId?: string,
    newerThanMs?: number
  ): Promise<ContextUsage | null>;

  /** Account quota, independent of session context usage. */
  accountUsage?(signal?: AbortSignal): Promise<CodexUsageData>;

  /**
   * Host → control-plane file ferry for `seam-attach` (§4.2). Local stub:
   * `null` (the orchestrator still reads local files directly). Do not
   * invent a new path jail here — that is PR3.
   */
  readAttachment(cwd: string, path: string): Promise<AttachmentBytes | null>;

  /** Session verbs — delegate to `sessionManager` when present. */
  listSessions(cwd: string): Promise<SessionSummary[]>;
  getTranscript(cwd: string, sessionId: string): Promise<string>;
  cloneSession(cwd: string, oldSessionId: string, newSessionId: string): Promise<void>;
  deleteSession(cwd: string, sessionId: string): Promise<void>;

  /**
   * Stage a user-sent upload onto the agent's filesystem. Delegates to
   * `sessionManager.writeAttachment` when present; otherwise `null`.
   * `bytes` may be raw octets or the base64 string the session manager
   * already accepts.
   */
  writeAttachment(
    cwd: string,
    filename: string,
    bytes: string | Uint8Array
  ): Promise<{ path: string } | null>;

  /**
   * Parse this agent's known error shapes and attach `{ errorKind, agentId }`
   * to `error.data`. Downstream reads that field.
   *
   * Ownership: if the resolver cannot decide, this adapter under-reported.
   * Unclassified-error rate is a per-agent metric. Do not "fix" an unclassified
   * result by regexing English in the orchestrator — extend the matcher here.
   */
  classifyError?(error: unknown): AdapterErrorClassification;
  /** Portable parser reference. Omitted preserves legacy controller selection. */
  readonly errorClassifier?: ErrorClassifierId | null;
}

/** Fields a local factory already implements; `asLocalAdapter` fills the rest. */
export type AgentAdapterCore = Omit<
  AgentAdapter,
  | "describe"
  | "prepare"
  | "install"
  | "listWorkspaces"
  | "usage"
  | "readAttachment"
  | "listSessions"
  | "getTranscript"
  | "cloneSession"
  | "deleteSession"
  | "writeAttachment"
>;

/**
 * Fill the §4 surface on an in-process profile: `describe()` snapshots
 * identity + legacy summary effort, session verbs / `usage` /
 * `writeAttachment` delegate to `sessionManager` when present, and the
 * remaining methods are safe no-ops.
 */
export function asLocalAdapter(core: AgentAdapterCore): AgentAdapter {
  const adapter: AgentAdapter = {
    ...core,
    harness: core.harness ?? "unknown",
    provider: core.provider ?? "unknown",
    // Dynamic observations are read without re-running credential discovery.
    get account() { return core.account ?? UNKNOWN_AGENT_IDENTITY.account; },
    describe(): AdapterDescribe {
      // Host inventory is not an operational model authority. The catalog RPC
      // carries the complete normalized set; describe keeps one compatibility
      // row for older bridges that only render an agent summary.
      const models: AdapterModel[] = [
        { modelId: adapter.defaultModel, name: adapter.defaultModel },
      ];
      const effort: EffortDescriptor = adapter.effort
        ? {
            mechanism: adapter.effort.mechanism,
            ...(adapter.effort.configId != null
              ? { configId: adapter.effort.configId }
              : {}),
            levels: [...adapter.effort.levels],
          }
        : { mechanism: "none", levels: [] };
      return {
        version: AGENT_ADAPTER_VERSION,
        ...(adapter.requestedContextTier ? { requestedContextTier: adapter.requestedContextTier } : {}),
        models,
        effort,
        ...(adapter.runtime ? { runtime: adapter.runtime } : {}),
      };
    },
    prepare(): PrepareStep[] {
      return [];
    },
    install(): InstallRecipe {
      return { supported: false };
    },
    listWorkspaces(): WorkspaceInfo[] {
      // Local: orchestrator still enumerates REPOS_ROOT. Host-side
      // listWorkspaces is PR4/D11. Empty until then.
      return [];
    },
    async usage(
      cwd?: string,
      sessionId?: string,
      newerThanMs?: number
    ): Promise<ContextUsage | null> {
      if (!cwd) return null;
      const getUsage = adapter.sessionManager?.getUsage;
      if (!getUsage) return null;
      return getUsage.call(adapter.sessionManager, cwd, sessionId, newerThanMs);
    },
    async readAttachment(
      _cwd: string,
      _path: string
    ): Promise<AttachmentBytes | null> {
      // Ferry is PR3. Local seam-attach still reads the file directly.
      return null;
    },
    async listSessions(cwd: string): Promise<SessionSummary[]> {
      return adapter.sessionManager?.listSessions(cwd) ?? [];
    },
    async getTranscript(cwd: string, sessionId: string): Promise<string> {
      if (!adapter.sessionManager) return "";
      return adapter.sessionManager.getTranscript(cwd, sessionId);
    },
    async cloneSession(
      cwd: string,
      oldSessionId: string,
      newSessionId: string
    ): Promise<void> {
      if (!adapter.sessionManager) return;
      await adapter.sessionManager.cloneSession(cwd, oldSessionId, newSessionId);
    },
    async deleteSession(cwd: string, sessionId: string): Promise<void> {
      if (!adapter.sessionManager) return;
      await adapter.sessionManager.deleteSession(cwd, sessionId);
    },
    async writeAttachment(
      cwd: string,
      filename: string,
      bytes: string | Uint8Array
    ): Promise<{ path: string } | null> {
      const write = adapter.sessionManager?.writeAttachment;
      if (!write) return null;
      const base64 =
        typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("base64");
      return write.call(adapter.sessionManager, cwd, filename, base64);
    },
  };
  return adapter;
}

/**
 * Controller-side runtime descriptor for an adapter that exists only on a
 * remote bridge. The bridge owns process creation and catalog collection; this
 * object supplies the generic ACP client with the cached model/effort contract
 * without pretending the controller can spawn the agent locally.
 */
export function asRemoteCatalogAdapter(
  id: string,
  candidate: AdapterCatalogCandidate
): AgentAdapter {
  // #236: NO list-order fallback. A remote candidate that declares no default
  // is not a catalog we can silently pick a default for — taking models[0]
  // rewrote the agent's identity to whichever row sorted first. Fail closed;
  // the service retains the previous generation.
  const defaults = candidate.models.filter((model) => model.default);
  if (defaults.length !== 1) {
    throw new Error(
      `remote catalog for ${id} must declare exactly one default model (found ${defaults.length} of ${candidate.models.length})`
    );
  }
  const defaultModel = defaults[0]!;
  return asLocalAdapter({
    id,
    ...UNKNOWN_AGENT_IDENTITY,
    displayName: id,
    defaultModel: defaultModel.runtimeId,
    catalog: {
      scope: () => candidate.scope,
      fetch: async () => candidate,
    },
    effort: {
      mechanism: defaultModel.effort.mechanism,
      ...(defaultModel.effort.configId ? { configId: defaultModel.effort.configId } : {}),
      levels: defaultModel.effort.choices.map((choice) => choice.id),
    },
    spawn(): never {
      throw new Error(`remote-only agent ${id} cannot be spawned on the controller`);
    },
  });
}

/** Identity of the account a profile is authenticated as. */
export interface AgentIdentity {
  /** Username / login (e.g. GitHub login). */
  login: string;
  /** Optional host (e.g. `https://github.com` or a GHE URL). */
  host?: string;
}
