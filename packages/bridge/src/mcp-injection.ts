import net from "node:net";
import type { McpServer } from "@agentclientprotocol/sdk";

/** Only a refusal counts: any other outcome leaves the server for the agent to try. */
function refused(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(false));
    socket.once("error", (error: NodeJS.ErrnoException) => done(error.code === "ECONNREFUSED"));
  });
}

/**
 * The loopback servers with nothing listening on this host: the controller lists
 * its own, and only some hosts run them. seam-mcp is addressed per host.
 * `address` is host and port only; a full URL could carry a token.
 */
export async function absentLoopbackServers(servers: readonly McpServer[]): Promise<Array<{ name: string; address: string }>> {
  const absent = await Promise.all(servers.map(async (server) => {
    if (server.name === "seam-mcp" || !("url" in server) || !URL.canParse(server.url)) return undefined;
    const url = new URL(server.url);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (host !== "localhost" && host !== "::1" && !/^127(\.\d+){3}$/.test(host)) return undefined;
    const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    return await refused(host, port) ? { name: server.name, address: `${url.hostname}:${port}` } : undefined;
  }));
  return absent.filter((server) => server !== undefined);
}

/** Enrich a complete ACP line in the child that retains its input across detach. */
export function rewriteSessionInput(line: string, hostServers: readonly McpServer[], cwdSwap?: { from: string; to: string },
  absent: readonly string[] = []): string {
  if (hostServers.length === 0 && !cwdSwap && absent.length === 0) return line;
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return line;
  }
  if (!message || typeof message !== "object" || Array.isArray(message)) return line;
  const record = message as Record<string, unknown>;
  if (record.method !== "session/new" && record.method !== "session/load") return line;
  if (!record.params || typeof record.params !== "object" || Array.isArray(record.params)) return line;
  const params = record.params as Record<string, unknown>;
  if (cwdSwap && params.cwd === cwdSwap.from) params.cwd = cwdSwap.to;
  const existing = Array.isArray(params.mcpServers)
    ? params.mcpServers.filter((server): server is McpServer =>
        !!server && typeof server === "object" && typeof (server as { name?: unknown }).name === "string"
          && !absent.includes((server as McpServer).name))
    : [];
  const names = new Set(existing.map((server) => server.name));
  params.mcpServers = [
    ...existing,
    ...hostServers.filter((server) => !names.has(server.name)),
  ];
  return JSON.stringify(record) + (line.endsWith("\n") ? "\n" : "");
}
