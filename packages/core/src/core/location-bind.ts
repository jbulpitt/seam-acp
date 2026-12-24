/**
 * Bind a session to a host and (for isolated workers) plan a
 * bridge spawn. `markSessionBridge` is the #84 hook — this module is
 * the only production caller besides tests.
 */
import type { AgentAdapter, ThreadIdentity } from "@seam/adapters";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { BridgeHub } from "./bridge-hub.js";
import { LOCAL_LOCATION, normalizeLocation } from "./location.js";
import { DEFAULT_REMOTE_RUNG1_POLICY, spawnRemoteSlot, type RemoteSlotStartupRecovery } from "./remote-spawn.js";

/** Bind `sessionId` to its execution bridge, including the local bridge. */
export function bindSessionLocation(
  hub: Pick<BridgeHub, "markSessionBridge"> | undefined,
  sessionId: string,
  location: string | undefined
): void {
  const loc = normalizeLocation(location);
  hub?.markSessionBridge(sessionId, loc);
}

export function isolatedBindSessionId(dispatchId: string): string {
  return `dispatch:${dispatchId}`;
}

/** The Seam-tool identity of a scheduled isolated run, apart from its thread's own. */
export function scheduledRunSessionId(attemptId: string): string {
  return `scheduled-run:${attemptId}`;
}

export function scheduledRunId(sessionId: string): string | undefined {
  return sessionId.startsWith("scheduled-run:") ? sessionId.slice("scheduled-run:".length) : undefined;
}

export function planIsolatedBridgeSpawn(opts: {
  threadIdentity?: () => Promise<ThreadIdentity>;
  startupRecovery?: RemoteSlotStartupRecovery;
  hub: BridgeHub;
  sessionId: string;
  /** Whom the run's Seam tools authenticate as, when not `sessionId`. */
  toolSessionId?: string;
  location: string;
  /** Host of the thread's running agent; a shared session entry stays on it. */
  threadHost?: string;
  agentId: string;
  cwd: string;
  model?: string;
  effort?: string;
  globalMcpServers?: McpServer[];
}): {
  location: string;
  spawnFn: (
    model?: string,
    effort?: string
  ) => ReturnType<AgentAdapter["spawn"]> | Promise<ReturnType<AgentAdapter["spawn"]>>;
  mcpServers: McpServer[];
} {
  const loc = normalizeLocation(opts.location);
  bindSessionLocation(opts.hub, opts.sessionId, opts.threadHost ?? loc);
  const mux = opts.hub.get(loc)?.mux;
  if (!mux) {
    throw new Error(`bridge "${loc}" is not connected`);
  }
  const entry = opts.hub.mcpServersForBridgeSpawn(opts.toolSessionId ?? opts.sessionId, loc);
  const mcpServers = entry
    ? [...(opts.globalMcpServers ?? []), entry]
    : (opts.globalMcpServers ?? []);
  return {
    location: loc,
    mcpServers,
    spawnFn: async (modelOverride, effortOverride) =>
      spawnRemoteSlot(mux, {
        ...(opts.threadIdentity ? { threadIdentity: await opts.threadIdentity() } : {}),
        mcpServers,
        agentId: opts.agentId,
        model: modelOverride ?? opts.model,
        effort: effortOverride ?? opts.effort,
        cwd: opts.cwd,
        rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY,
      }, opts.startupRecovery),
  };
}

export { LOCAL_LOCATION };
