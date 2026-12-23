import fs from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import type { McpServer } from "@agentclientprotocol/sdk";
import { BridgeHub } from "../packages/core/src/core/bridge-hub.js";
import { hashBridgeToken } from "../packages/core/src/core/bridge-pairing.js";
import { planIsolatedBridgeSpawn } from "../packages/core/src/core/location-bind.js";
import {
  SeamMcpServer,
  buildSeamMcpServerEntry,
  type SeamMcpServerDeps,
} from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { SeamTokenRegistry } from "../packages/core/src/core/mcp/token-registry.js";
import type { Config } from "../packages/core/src/config.js";
import type { ConfigMutationService } from "../packages/core/src/core/config-mutation.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";
import type { Logger } from "../packages/core/src/lib/logger.js";

const silent = pino({ level: "silent" }) as unknown as Logger;
const THREAD = "discord:thread";

describe("host file tools use the calling agent's host (#1299)", () => {
  let tmp: string;
  let httpServer: Server;
  let server: SeamMcpServer;
  let hub: BridgeHub;
  let registry: SeamTokenRegistry;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "seam-1299-"));
    fs.writeFileSync(path.join(tmp, "tunnel-url.txt"), "https://reach.example");
    registry = new SeamTokenRegistry();
    server = new SeamMcpServer({
      logger: silent,
      resolveSession: (token: string | undefined) =>
        token && registry.resolve(token) === THREAD
          ? ({ id: THREAD, platform: "discord", channelRef: "thread", parentRef: "chan" } as SessionRecord)
          : undefined,
      enqueueDispatch: async () => {},
      hostToolsEnabled: () => true,
      hostExec: vi.fn(),
      hostPush: (record, input, callerHost) => hub.hostPush(record.id, input, callerHost),
      hostPull: (record, input, callerHost) => hub.hostPull(record.id, input, callerHost),
    } as Partial<SeamMcpServerDeps> as SeamMcpServerDeps);
    await server.start();
    httpServer = createServer();
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    hub = new BridgeHub({
      logger: silent,
      config: { bridgePresets: new Map() } as Config,
      httpServer,
      mutation: { recordBridgeAudit: () => {} } as unknown as ConfigMutationService,
      getMcpPort: () => server.port,
      getMcpRegistry: () => registry,
      healthPort: 3000,
      dataDir: tmp,
      localBridgeTokenHash: hashBridgeToken("local-test-token"),
    });
    vi.spyOn(hub, "readHostFile").mockResolvedValue({ bytesBase64: "aGk=", filename: "f", size: 2 });
    vi.spyOn(hub, "writeHostFile").mockResolvedValue({ path: "/to", size: 2 });
  });

  afterEach(async () => {
    hub.close();
    httpServer.close();
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** Call a host tool the way an agent holding `entry` would; returns which hosts it used. */
  async function call(entry: McpServer, name: "host_push" | "host_pull") {
    const { url, headers } = entry as unknown as { url: string; headers: Array<{ name: string; value: string }> };
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp${new URL(url).search}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...Object.fromEntries(headers.map((header) => [header.name, header.value])),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name, arguments: { host: "other", from: "/from", to: "/to" } } }),
    });
    const body = (await res.json()) as { result: { content: Array<{ text: string }> } };
    return JSON.parse(body.result.content[0]!.text) as { sourceHost: string; targetHost: string };
  }

  it("a thread's own agent uses its own host", async () => {
    hub.markSessionBridge(THREAD, "a");
    const thread = hub.mcpServersForBridgeSpawn(THREAD)!;

    expect(await call(thread, "host_push")).toMatchObject({ sourceHost: "a", targetHost: "other" });
    expect(await call(thread, "host_pull")).toMatchObject({ sourceHost: "other", targetHost: "a" });

    // The process has not moved, whatever the thread's entry says now.
    hub.markSessionBridge(THREAD, "b");
    expect(await call(thread, "host_push")).toMatchObject({ sourceHost: "a" });
    expect(await call(thread, "host_pull")).toMatchObject({ targetHost: "a" });
  });

  it("an isolated job sharing the thread's token uses the job's host", async () => {
    hub.markSessionBridge(THREAD, "a");
    vi.spyOn(hub, "get").mockReturnValue({ mux: {} } as ReturnType<BridgeHub["get"]>);
    const job = planIsolatedBridgeSpawn({
      hub, sessionId: THREAD, location: "b", threadHost: "a", agentId: "claude", cwd: "/repo",
    }).mcpServers[0]!;

    expect(await call(job, "host_push")).toMatchObject({ sourceHost: "b", targetHost: "other" });
    expect(await call(job, "host_pull")).toMatchObject({ sourceHost: "other", targetHost: "b" });
    expect(hub.sessionBridgeId(THREAD)).toBe("a");
  });

  it("an agent launched without a host in its URL uses the thread's", async () => {
    hub.markSessionBridge(THREAD, "a");
    const older = buildSeamMcpServerEntry(server.port, registry.mint(THREAD));

    expect(await call(older, "host_push")).toMatchObject({ sourceHost: "a" });
    expect(await call(older, "host_pull")).toMatchObject({ targetHost: "a" });
  });
});
