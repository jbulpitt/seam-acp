import { spawn as spawnProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@agentclientprotocol/sdk";
import { adapterChildLine } from "../packages/bridge/src/adapter-child-protocol.js";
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

  const spawn = async (mcpServers: McpServer[], agentId = "claude") => {
    let configured: SlotSpawnConfig | undefined;
    await dispatchBridgeRpc("spawn", { slot: 3, agentId, cwd: project, mcpServers }, agentId, {
      adapters: new Map(), workspaceRoot: project, cwd: project,
      configureSlot: (_slot, config) => { configured = config; },
    });
    return configured!;
  };

  it("leaves out only the loopback server with nothing listening", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const config = await spawn([
      http("here", `http://localhost:${listening}/mcp`),
      http("missing", `http://127.0.0.1:${closed}/mcp?token=not-for-logs`),
      http("elsewhere", "https://tools.example/mcp"),
      // Addressed per host, and briefly closed while the controller restarts.
      http("seam-mcp", `http://127.0.0.1:${closed}/mcp`),
    ]);
    expect(config.mcpServers?.map(server => server.name)).toEqual(["here", "elsewhere", "seam-mcp"]);
    expect(config.absentMcpServers).toEqual(["missing"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`missing at 127.0.0.1:${closed}`));
    expect(JSON.stringify(log.mock.calls)).not.toContain("not-for-logs");
    log.mockRestore();
  });

  it("counts a closed localhost port as refused", async () => {
    const config = await spawn([http("playwright", `http://localhost:${closed}/mcp`)]);
    expect(config.absentMcpServers).toEqual(["playwright"]);
  });

  it("lets the host's project file supply a server it left out", async () => {
    fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: {
      playwright: { type: "http", url: "https://browser.example/mcp" },
    } }));
    const config = await spawn([http("playwright", `http://127.0.0.1:${closed}/mcp`)]);
    expect(config.mcpServers).toEqual([expect.objectContaining({ name: "playwright", url: "https://browser.example/mcp" })]);
    fs.rmSync(path.join(project, ".mcp.json"));
  });

  // The route a Claude session takes: the controller's own list, through adapter-child.
  it("keeps it from the agent behind the real adapter child", async () => {
    const agent = path.join(project, "agent");
    fs.writeFileSync(agent, `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, params } = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { heard: params } }) + "\\n");
});
`, { mode: 0o755 });
    const servers = [http("playwright", `http://127.0.0.1:${closed}/mcp`), http("seam-mcp", `http://127.0.0.1:${listening}/mcp`)];
    const config = await spawn(servers, "grok");
    const helper = path.join(path.dirname(fileURLToPath(import.meta.url)), "helpers/adapter-child-source.mjs");
    const child = spawnProcess(process.execPath, [helper], {
      env: { HOME: project, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, GROK_CLI_PATH: agent },
    });
    try {
      const heard = new Promise<McpServer[]>((resolve, reject) => {
        readline.createInterface({ input: child.stdout }).on("line", line => {
          const frame = JSON.parse(line);
          if (frame.type === "data") resolve(JSON.parse(frame.data).result.heard.mcpServers);
        });
        child.once("exit", code => reject(new Error(`adapter child exited ${code}`)));
      });
      child.stdin.write(adapterChildLine({ v: 1, type: "bootstrap", slot: 3, copilotCmd: "/unused", localCwd: project, config }));
      child.stdin.write(adapterChildLine({ v: 1, type: "input", dataBase64: Buffer.from(`${JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: project, mcpServers: servers },
      })}\n`).toString("base64") }));
      expect((await heard).map(server => server.name)).toEqual(["seam-mcp"]);
    } finally {
      child.kill();
    }
  }, 30_000);

  it.each(["session/new", "session/load"])("takes it out of the controller's %s list too", method => {
    const line = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method,
      params: { mcpServers: [http("missing", "http://127.0.0.1:1/mcp"), http("seam-mcp", "http://127.0.0.1:2/mcp")] } })}\n`;
    const sent = JSON.parse(rewriteSessionInput(line, [], undefined, ["missing"])).params.mcpServers;
    expect(sent.map((server: McpServer) => server.name)).toEqual(["seam-mcp"]);
  });
});
