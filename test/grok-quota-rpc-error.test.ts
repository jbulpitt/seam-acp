import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import pino from "pino";
import { ClientSideConnection, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchGrokUsageFromConnection, GROK_BILLING_METHOD } from "@seam/adapters";
import { createUsageProviderPort } from "../packages/core/src/core/quota/usage-provider.js";
import { AgentQuotaPoller } from "../packages/core/src/core/quota/quota-poller.js";
import { QuotaRegistry } from "../packages/core/src/core/quota/quota-registry.js";
import { createAgentQuotaSources } from "./quota-source-fixture.js";
import type { AgentAdapter } from "@seam/adapters";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const profile = { id: "grok", displayName: "Grok" } as AgentAdapter;
const legacyBilling = {
  subscription_tier: "Fixture Paid",
  config: { creditUsagePercent: 37, currentPeriod: {
    type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-11-01T00:00:00Z", end: "2026-11-08T00:00:00Z",
  } },
};
const diagnostic = (method: string) => `grok quota RPC ${method} failed (code=-32601): Method not found`;

function coldFixture(rejectMethod = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-grok-quota-rpc-"));
  dirs.push(dir);
  const log = path.join(dir, "requests.jsonl"), mode = path.join(dir, "reject-method");
  fs.writeFileSync(mode, rejectMethod);
  const cliPath = path.join(dir, "grok");
  fs.writeFileSync(cliPath, `#!${process.execPath}
const fs = require("node:fs"), readline = require("node:readline");
const rejected = fs.readFileSync(${JSON.stringify(mode)}, "utf8");
readline.createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(request) + "\\n");
  const reply = request.method === rejected
    ? { error: { code: -32601, message: "Method not found" } }
    : { result: request.method === "initialize"
      ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
      : ${JSON.stringify(legacyBilling)} };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }) + "\\n");
});
`, { mode: 0o755 });
  return {
    cliPath,
    reject: (method: string) => fs.writeFileSync(mode, method),
    requests: () => fs.readFileSync(log, "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { id: number; method: string; params: unknown }),
  };
}

describe("Grok quota RPC diagnostics", () => {
  it.each(["initialize", GROK_BILLING_METHOD])("identifies the rejected cold %s RPC", async method => {
    const fixture = coldFixture(method);
    const port = createUsageProviderPort({ profiles: [profile], grokCliPath: fixture.cliPath });
    const error = await port.readUsage(port.binding("grok")).catch(error => error);
    const requests = fixture.requests();
    expect(requests.map(row => row.method)).toEqual(method === "initialize"
      ? ["initialize"] : ["initialize", GROK_BILLING_METHOD]);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(diagnostic(method));
    expect(error).toMatchObject({ method, code: -32601,
      cause: { code: -32601, message: "Method not found" } });
    expect(requests.at(-1)?.id).toBe(method === "initialize" ? 1 : 2);
  });

  it("preserves the real borrowed SDK rejection and leaves its connection usable", async () => {
    const toAgent = new PassThrough(), fromAgent = new PassThrough();
    const methods: string[] = [];
    let buf = "";
    toAgent.on("data", chunk => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const request = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
        methods.push(request.method);
        fromAgent.write(JSON.stringify({ jsonrpc: "2.0", id: request.id,
          ...(request.method === GROK_BILLING_METHOD
            ? { error: { code: -32601, message: "Method not found" } }
            : { result: request.method === "initialize"
              ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } : { pong: true } }),
        }) + "\n");
      }
    });
    const connection = new ClientSideConnection(() => ({
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }),
    }), ndJsonStream(
      Writable.toWeb(toAgent) as WritableStream<Uint8Array>,
      Readable.toWeb(fromAgent) as ReadableStream<Uint8Array>,
    ));
    try {
      await connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
      let original: unknown;
      const port = createUsageProviderPort({ profiles: [profile], liveRequest: () =>
        async (method, params) => {
          try { return await connection.request(method, params); }
          catch (error) { original = error; throw error; }
        },
      });
      const error = await port.readUsage(port.binding("grok", "owned-fixture")).catch(error => error);
      expect(original).toBeInstanceOf(RequestError);
      expect(error.message).toBe(diagnostic(GROK_BILLING_METHOD));
      expect(error).toMatchObject({ method: GROK_BILLING_METHOD, code: -32601 });
      expect(error.cause).toBe(original);
      expect(connection.signal.aborted).toBe(false);
      await expect(connection.request("fixture/ping", {})).resolves.toEqual({ pong: true });
      expect(methods).toEqual(["initialize", GROK_BILLING_METHOD, "fixture/ping"]);
    } finally {
      fromAgent.end();
      await connection.closed;
      toAgent.destroy();
    }
  });

  it("uses existing poller diagnostics while retaining the last successful legacy sample", async () => {
    const fixture = coldFixture();
    const [source] = createAgentQuotaSources([profile], { grokCliPath: fixture.cliPath });
    const logs: string[] = [];
    const logger = pino({ level: "warn" }, { write: line => { logs.push(line); } });
    const registry = new QuotaRegistry();
    const poller = new AgentQuotaPoller({ logger, registry, sources: [source!] });
    const first = await poller.refreshAll(true);
    expect(first.sources[0]?.outcome).toBe("refreshed");
    const sample = registry.get("grok");
    expect(sample).toMatchObject({ ok: true, plan: "Fixture Paid", weekly: { usedPercent: 37 } });
    fixture.reject(GROK_BILLING_METHOD);
    const second = await poller.refreshAll(true);
    expect(second.sources[0]?.outcome).toBe("retained");
    expect(registry.get("grok")).toBe(sample);
    const warning = logs.map(line => JSON.parse(line)).find(row => row.msg === "agent quota refresh failed");
    expect(warning.error).toMatchObject({ code: -32601, message: diagnostic(GROK_BILLING_METHOD) });
    expect(fixture.requests().map(row => row.method))
      .toEqual(["initialize", GROK_BILLING_METHOD, "initialize", GROK_BILLING_METHOD]);
  });

  it("preserves a borrowed SDK write failure's string code through the poller", async () => {
    const original = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const fromAgent = new PassThrough();
    const methods: string[] = [], logs: string[] = [];
    const connection = new ClientSideConnection(() => ({
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }),
    }), ndJsonStream(new WritableStream<Uint8Array>({
      write(chunk) {
        const request = JSON.parse(new TextDecoder().decode(chunk));
        methods.push(request.method);
        if (request.method === GROK_BILLING_METHOD) throw original;
        fromAgent.write(JSON.stringify({ jsonrpc: "2.0", id: request.id,
          result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
        }) + "\n");
      },
    }), Readable.toWeb(fromAgent) as ReadableStream<Uint8Array>));
    try {
      await connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
      let readerError: unknown;
      const port = createUsageProviderPort({ profiles: [profile], liveRequest: () =>
        (method, params) => connection.request(method, params),
      });
      const logger = pino({ level: "warn" }, { write: line => { logs.push(line); } });
      const poller = new AgentQuotaPoller({ logger, registry: new QuotaRegistry(), sources: [{
        agentId: "grok", displayName: "Grok", eventDriven: true,
        fetch: async signal => {
          try { await port.readUsage(port.binding("grok", "owned-write-fixture"), signal); }
          catch (error) { readerError = error; throw error; }
          throw new Error("expected the controlled transport write to fail");
        },
      }] });
      const result = await poller.refreshAll(true);
      expect(readerError).toMatchObject({ method: GROK_BILLING_METHOD, code: "EPIPE", cause: original });
      expect((readerError as Error).cause).toBe(original);
      const message = `grok quota RPC ${GROK_BILLING_METHOD} failed (code=EPIPE): write EPIPE`;
      expect(result.sources[0]).toMatchObject({ outcome: "unavailable", error: message });
      const warning = logs.map(line => JSON.parse(line)).find(row => row.msg === "agent quota refresh failed");
      expect(warning.error).toMatchObject({ code: "EPIPE", message });
      expect(methods).toEqual(["initialize", GROK_BILLING_METHOD]);
    } finally {
      fromAgent.end();
      await connection.closed;
    }
  });

  it("preserves a pre-aborted borrowed request without sending anything", async () => {
    const controller = new AbortController(), request = vi.fn();
    const cause = new Error("owned cancellation");
    controller.abort(cause);
    await expect(fetchGrokUsageFromConnection(request, controller.signal)).rejects.toBe(cause);
    expect(request).not.toHaveBeenCalled();
  });
});
