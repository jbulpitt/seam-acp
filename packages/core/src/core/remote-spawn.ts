/**
 * Drive token + execution-host MCP URL into a bridge spawn (#84/#575).
 *
 * SessionRouter.startRuntime uses this so a bound session:
 *  - injects a seam-MCP entry reachable from the execution host
 *  - calls rpc("spawn", { slot, mcpServers, agentId, … }) after mux.spawn()
 *    allocates a slot and before the first ACP data frame.
 *
 * Does not dump control-plane process.env into rpc params.env (D4).
 */
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { RemoteRung1Policy, ThreadIdentity } from "@seam/adapters";
import { BridgeUnreachableError, providerRetryBackoff } from "@seam/adapters";
import { buildSeamMcpServerEntry } from "./mcp/seam-mcp-server.js";
import { resolveReachableMcpUrl } from "./mcp-url.js";
import type { SeamTokenRegistry } from "./mcp/token-registry.js";

/** Subset of SessionRouter's seam-MCP wiring needed to inject an entry. */
export interface SeamMcpInjectionWiring {
  registry: SeamTokenRegistry;
  getPort: () => number | undefined;
  getPublicUrl?: () => string | undefined;
  isBridgeSession?: (sessionId: string) => boolean;
  mcpServersForBridgeSpawn?: (sessionId: string) => ReturnType<typeof buildSeamMcpServerEntry> | undefined;
}

/** #467: same-child retry policy travels as data to the child owner. Model,
 * session and user-facing recovery remain controller-owned. */
export const DEFAULT_REMOTE_RUNG1_POLICY: RemoteRung1Policy = Object.freeze<RemoteRung1Policy>({
  version: 1,
  retryCount: 3,
  backoffMs: [2_000, 5_000, 10_000],
  retryableErrorKinds: [
    "rate_limit",
    "auth_contention",
    "protocol_error",
    "overloaded",
    "server_error",
    "timeout",
    "unclassified",
    "quota_exhausted",
  ],
  // Older v1 bridges ignore per-kind schedules and retain the short base plan.
  backoffMsByKind: Object.fromEntries((["overloaded", "server_error", "rate_limit", "timeout",
    "protocol_error", "unclassified", "auth_contention", "quota_exhausted"] as const)
    .map(kind => [kind, [...providerRetryBackoff(kind)!]])),
});

export type MuxSpawnedProcess = ChildProcessByStdio<Writable, Readable, Readable> & {
  readonly slot: number;
  remoteRung1Recovery?: boolean;
  remoteStartupCause?: BridgeUnreachableError;
  detach?(): void;
  /** One line for the thread about a substitution the host made at spawn. */
  hostNotice?: string;
  /** Host-selected cwd when the requested path is absent there. */
  cwdFallback?: { requested: string; used: string };
};

/** Subset of makeMux() used to spawn a remote slot. */
export interface MuxHandle {
  adopt?: (slot: number, options: { allowAppTraffic: boolean; afterSeq?: number }) => MuxSpawnedProcess & { detach(): void };
  isBound?: (slot: number) => boolean;
  wasKilled?: (slot: number) => boolean;
  connected?: () => boolean;
  spawn(opts?: {
    holdStdinUntilReady?: boolean;
    reconnectOwned?: boolean;
  }): MuxSpawnedProcess;
  isPendingSpawn?(slot: number, child: MuxSpawnedProcess): boolean;
  rpc(
    method: string,
    params: unknown,
    opts?: { agentId?: string; timeoutMs?: number }
  ): Promise<unknown>;
  releaseStdin(slot: number): void;
}

export interface SeamMcpInjection {
  mcpServers: McpServer[];
  bridged: boolean;
}

/**
 * Resolve the mcpServers list for a runtime start. Every production session is
 * bridge-bound. Its host selects the reachable URL: loopback for the separate
 * local bridge process, public/non-loopback for a remote bridge.
 */
export function planSeamMcpInjection(opts: {
  sessionId: string;
  globalMcpServers: McpServer[];
  seamMcp?: SeamMcpInjectionWiring;
  /** Reuse an existing session token instead of rotating it (isolated ingest
   *  while the authoring thread's live runtime is still using the old token). */
  reuseToken?: boolean;
}): SeamMcpInjection {
  const { sessionId, globalMcpServers, seamMcp } = opts;
  if (!seamMcp || !seamMcp.isBridgeSession?.(sessionId)) {
    return { mcpServers: globalMcpServers, bridged: false };
  }
  const entry = seamMcp.mcpServersForBridgeSpawn?.(sessionId);
  if (entry) {
    return { mcpServers: [...globalMcpServers, entry], bridged: true };
  }
  const port = seamMcp.getPort();
  if (port === undefined) {
    return { mcpServers: globalMcpServers, bridged: true };
  }
  const token = opts.reuseToken
    ? (seamMcp.registry.peek(sessionId) ?? seamMcp.registry.mint(sessionId))
    : seamMcp.registry.mint(sessionId);
  const url = seamMcp.getPublicUrl?.() ?? resolveReachableMcpUrl({ port });
  return {
    mcpServers: [...globalMcpServers, buildSeamMcpServerEntry(port, token, { url })],
    bridged: true,
  };
}

export interface RemoteSlotStartupRecovery {
  assertCurrent(): void;
  waitForReconnect(cause: BridgeUnreachableError, transportReady: () => boolean): Promise<void>;
}

export interface RemoteSlotSpawnParams {
  threadIdentity?: ThreadIdentity;
  mcpServers: McpServer[];
  agentId: string;
  model?: string;
  modelFallbacks?: import("@seam/adapters").ModelFallbackPlan;
  effort?: string;
  cwd?: string;
  rung1Recovery?: RemoteRung1Policy;
}

/**
 * Allocate a mux slot, rpc("spawn") so the bridge fills slotConfigs, then
 * release stdin. No `env` key — the bridge host owns its own environment.
 */
export async function spawnRemoteSlot(
  mux: MuxHandle,
  params: RemoteSlotSpawnParams,
  recovery?: RemoteSlotStartupRecovery,
): Promise<MuxSpawnedProcess> {
  recovery?.assertCurrent();
  const agentId = params.agentId;
  const child = mux.spawn({ holdStdinUntilReady: true, ...(recovery ? { reconnectOwned: true } : {}) });
  const slot = child.slot;
  const rpcParams: Record<string, unknown> = {
    slot,
    mcpServers: params.mcpServers,
    agentId,
  };
  if (params.model !== undefined) rpcParams.model = params.model;
  if (params.modelFallbacks !== undefined) rpcParams.modelFallbacks = params.modelFallbacks;
  if (params.effort !== undefined) rpcParams.effort = params.effort;
  if (params.cwd !== undefined) rpcParams.cwd = params.cwd;
  if (params.rung1Recovery !== undefined) rpcParams.rung1Recovery = params.rung1Recovery;
  if (params.threadIdentity !== undefined) rpcParams.threadIdentity = params.threadIdentity;
  const request = structuredClone(rpcParams);
  let firstCause: BridgeUnreachableError | undefined;
  const assertPending = () => {
    recovery!.assertCurrent();
    if (!mux.isPendingSpawn?.(slot, child)) {
      throw new Error("slot configuration lost its held local owner", { cause: firstCause });
    }
  };
  try {
    let result: unknown;
    for (;;) {
      if (recovery) assertPending();
      try {
        result = await mux.rpc("spawn", structuredClone(request), { agentId });
        break;
      } catch (error) {
        if (!recovery || !(error instanceof BridgeUnreachableError)) throw error;
        firstCause ??= error;
        child.remoteStartupCause = firstCause;
        assertPending();
        await recovery.waitForReconnect(error, () => mux.connected?.() ?? true);
        assertPending();
      }
    }
    if (recovery) assertPending();
    const projectMcpInjection = result && typeof result === "object"
      ? (result as { projectMcpInjection?: unknown }).projectMcpInjection
      : undefined;
    if (projectMcpInjection !== true) {
      // Old bridges cannot load remote project MCP. Keep the agent available
      // and make the compatibility gap loud until that host is rolled out.
      console.warn(
        `[remote-spawn] bridge for ${agentId} predates host-owned project MCP; ` +
        "continuing without remote project .mcp.json"
      );
    }
    child.remoteRung1Recovery = Boolean(result && typeof result === "object"
      && (result as { rung1RecoveryVersion?: unknown }).rung1RecoveryVersion === 1);
    const cwdFallback = result && typeof result === "object"
      ? (result as { cwdFallback?: { requested?: unknown; used?: unknown } }).cwdFallback
      : undefined;
    if (cwdFallback && typeof cwdFallback.requested === "string" && typeof cwdFallback.used === "string") {
      child.cwdFallback = { requested: cwdFallback.requested, used: cwdFallback.used };
      child.hostNotice = `📁 \`${cwdFallback.requested}\` isn't on this host, so this session works in \`${cwdFallback.used}\`.`;
    }
    mux.releaseStdin(slot);
    return child;
  } catch (err) {
    try {
      if (recovery && !mux.isPendingSpawn?.(slot, child)) child.detach?.();
      else child.kill();
    } catch { /* already detached */ }
    if (firstCause && err !== firstCause && err instanceof Error && !err.cause) {
      Object.defineProperty(err, "cause", { value: firstCause, configurable: true });
    }
    throw err;
  }
}
