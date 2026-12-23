import type { Server } from "node:http";

/**
 * Longer than MCP clients keep an idle connection (Go and reqwest 90s, Bun
 * 300s), so the client drops it first and never posts on one we are closing.
 */
export const KEEP_ALIVE_TIMEOUT_MS = 310_000;

export function keepIdleConnections(server: Server): void {
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 5_000;
  // Node swaps these two limits if headersTimeout is the larger.
  server.requestTimeout = KEEP_ALIVE_TIMEOUT_MS + 10_000;
}

/**
 * For shutdown, before `close()`. `close()` drops the connections idle at that
 * moment; one that goes idle afterwards must not hold it open.
 */
export function releaseIdleConnections(server: Server): void {
  server.keepAliveTimeout = 1_000;
}
