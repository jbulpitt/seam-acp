import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { McpServer } from "@agentclientprotocol/sdk";
import { rewriteSessionInput } from "../packages/bridge/src/mcp-injection.js";
import { dispatchBridgeRpc, type SlotSpawnConfig } from "../packages/bridge/src/rpc.js";

describe("#1357 loopback tool servers on a host that does not run them", () => {
  const listener = net.createServer();
  let project: string;
  let listening: number;
  let closed: number;
  const listen = (server: net.Server) => new Promise<number>(resolve =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
  const http = (name: string, url: string): McpServer => ({ type: "http", name, url, headers: [] });

  beforeAll(async () => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "loopback-mcp-"));
    listening = await listen(listener);
    const spare = net.createServer();
    closed = await listen(spare);
    await new Promise(resolve => spare.close(resolve));
  });
  afterAll(async () => {
    await new Promise(resolve => listener.close(resolve));
    fs.rmSync(project, { recursive: true, force: true });
  });

  const spawn = async (mcpServers: McpServer[]) => {
    let configured: SlotSpawnConfig | undefined;
    await dispatchBridgeRpc("spawn", { slot: 3, agentId: "claude", cwd: project, mcpServers }, "claude", {
      adapters: new Map(), workspaceRoot: project, cwd: project,
      configureSlot: (_slot, config) => { configured = config; },
    });
    return configured!;
  };

  it("leaves out only the loopback server with nothing listening", async () => {
    const config = await spawn([
      http("here", `http://localhost:${listening}/mcp`),
      http("missing", `http://127.0.0.1:${closed}/mcp`),
      http("elsewhere", "https://tools.example/mcp"),
      // Addressed per host, and briefly closed while the controller restarts.
      http("seam-mcp", `http://127.0.0.1:${closed}/mcp`),
    ]);
    expect(config.mcpServers?.map(server => server.name)).toEqual(["here", "elsewhere", "seam-mcp"]);
    expect(config.absentMcpServers).toEqual(["missing"]);
  });

  it("lets the host's project file supply a server it left out", async () => {
    fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: {
      playwright: { type: "http", url: "https://browser.example/mcp" },
    } }));
    const config = await spawn([http("playwright", `http://127.0.0.1:${closed}/mcp`)]);
    expect(config.mcpServers).toEqual([expect.objectContaining({ name: "playwright", url: "https://browser.example/mcp" })]);
    fs.rmSync(path.join(project, ".mcp.json"));
  });

  it.each(["session/new", "session/load"])("takes it out of the controller's %s list too", method => {
    const line = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method,
      params: { mcpServers: [http("missing", "http://127.0.0.1:1/mcp"), http("seam-mcp", "http://127.0.0.1:2/mcp")] } })}\n`;
    const sent = JSON.parse(rewriteSessionInput(line, [], undefined, ["missing"])).params.mcpServers;
    expect(sent.map((server: McpServer) => server.name)).toEqual(["seam-mcp"]);
  });
});
