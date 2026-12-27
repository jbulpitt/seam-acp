import { testSessionRouter } from "./helpers/session-fixture.js";
/**
 * #224 — a headless ingest endpoint with a `thread` fires as a LIVE handoff.
 *
 * The gap this closes: `kind: "ingest"` used to mean "isolated silent scoring"
 * unconditionally, so `dispatchInjectTurn` routed every ingest spec into
 * `dispatchIngestEndpoint`'s synthetic session record. A thread endpoint keeps
 * `kind: "ingest"` (the HTTP waiter and the ledger classify on it) but must
 * take the ordinary live path instead — the target thread's own session, its
 * identity, no report-back.
 *
 * These run the real `Orchestrator.dispatchInjectTurn` against a real
 * `SessionStore`, so "which path ran" is observed from the ledger row and the
 * session the runtime was started for, not from source text.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { withHarnessPreamble } from "../packages/core/src/core/agent-conventions.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { ChoiceResultHub } from "../packages/core/src/core/choice/result.js";
import { ChoiceIngest } from "../packages/core/src/core/choice/ingest.js";
import { hashBridgeToken, mintBridgeToken } from "../packages/core/src/core/bridge-pairing.js";
import { planEndpointDispatch, type IngestEndpoint } from "../packages/core/src/core/choice/endpoint.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import {
  parseDispatchSpec,
  dispatchDirs,
  enqueueDispatchSpec,
  type DispatchSpec,
} from "../packages/core/src/core/dispatch/types.js";
import { DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { reconcileCompletedDoneFiles } from "../packages/core/src/core/dispatch/done-reconcile.js";
import { DispatchSuspendedError } from "../packages/core/src/core/dispatch/attempt-store.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import type { InjectTurnOptions } from "../packages/core/src/core/inject-turn.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";
import type { ChannelRef, MessageRef } from "../packages/core/src/platforms/chat-adapter.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { attachLocalBridge } from "./local-bridge-fixture.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { BridgeHub } from "../packages/core/src/core/bridge-hub.js";
import { SeamTokenRegistry } from "../packages/core/src/core/mcp/token-registry.js";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { listSiblingThreadEntries } from "../packages/core/src/core/mcp/thread-inventory.js";
import { isolatedBindSessionId, planIsolatedBridgeSpawn } from "../packages/core/src/core/location-bind.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import type { McpServer } from "@agentclientprotocol/sdk";

import { buildChannelPresetMaps } from "../packages/core/src/config.js";
import { projectChannelsFor, assertProjectChannelAvailable } from "../packages/core/src/core/project-scope.js";
import { MessageReader, LiveMessageSearch } from "../packages/core/src/core/message-reader.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";

const silent = pino({ level: "silent" }) as unknown as Logger;
const THREAD = "1516907849349857421";

const sessionRecord = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "discord:thread-1",
  platform: "discord",
  channelRef: "thread-1",
  parentRef: "chan-1",
  agentId: "claude",
  acpSessionId: "acp-1",
  repoPath: "/repo",
  configJson: "{}",
  createdUtc: "2026-01-01T00:00:00Z",
  updatedUtc: "2026-01-01T00:00:00Z",
  ...over,
});

function endpoint(over: Partial<IngestEndpoint> = {}): IngestEndpoint {
  return {
    id: "ie_thread1",
    tokenHash: "hash",
    name: "site-questions",
    cwd: null,
    location: null,
    agentId: null,
    model: null,
    effort: null,
    wrapper: "Answer the visitor.",
    resultSchema: null,
    corsOrigins: null,
    uniqueStudent: false,
    notifyThread: null,
    thread: THREAD,
    preset: null,
    status: "open",
    createdBy: "discord:thread-1",
    createdUtc: "2026-08-22T00:00:00.000Z",
    authoringChannelRef: "thread-1",
    authoringParentRef: "chan-1",
    platform: "discord",
    ...over,
  };
}

type RuntimeMode = "ok" | "throws" | "hangs";

/** Minimal runtime. `throws` makes injectTurn return `{ error }` (it catches
 *  turn-level failures rather than throwing); `hangs` drives the timeout. */
function fakeRuntime(text: string, mode: RuntimeMode = "ok") {
  let handler: ((e: unknown) => void | Promise<void>) | undefined;
  return {
    onEvent(h: (e: unknown) => void | Promise<void>) {
      handler = h;
    },
    async prompt() {
      if (mode === "throws") throw new Error("agent blew up mid-turn");
      if (mode === "hangs") await new Promise(() => {});
      await handler?.({ kind: "agent-text", text });
      return { stopReason: "end_turn" };
    },
    async idle() {},
    getSessionInfo() {
      return { sessionId: "acp-live" };
    },
    async dispose() {},
  };
}

function spyAdapter() {
  let n = 0;
  return {
    async sendPanel(channel: ChannelRef): Promise<MessageRef> {
      return { channel, id: `panel-${++n}` };
    },
    async editPanel(): Promise<void> {},
    async sendMessage(channel: ChannelRef): Promise<MessageRef> {
      return { channel, id: `msg-${++n}` };
    },
    async editMessage(): Promise<void> {},
    async sendFile(channel: ChannelRef): Promise<MessageRef> {
      return { channel, id: `file-${++n}` };
    },
  };
}

function makeOrch(
  dataDir: string,
  store: SessionStore,
  opts: {
    answer?: string;
    mode?: RuntimeMode;
    timeoutSeconds?: number;
    profile?: { id: string; defaultModel: string };
    catalogProfile?: { id: string; defaultModel: string };
    profileLocation?: string;
    restrictionError?: string;
  } = {}
): {
  orch: Orchestrator;
  rt: ReturnType<typeof fakeRuntime>;
  ensured: string[];
  runtimeFor: string[];
  profileLookups: Array<{ id: string; location?: string }>;
  restrictionChecks: Array<{ id: string; channelId?: string; location?: string }>;
} {
  const ensured: string[] = [];
  const runtimeFor: string[] = [];
  const profileLookups: Array<{ id: string; location?: string }> = [];
  const restrictionChecks: Array<{ id: string; channelId?: string; location?: string }> = [];
  const rt = fakeRuntime(opts.answer ?? "answered in-thread", opts.mode ?? "ok");
  const router = testSessionRouter({
    listProfiles: () => (opts.profile ? [opts.profile] : []),
    describeConfig: (row: SessionRecord) => {
      const cfg = store.readConfig(row);
      return {
        agent: { value: row.agentId, source: "session config" },
        model: { value: cfg.model ?? opts.profile?.defaultModel ?? "default", source: "session config" },
        effort: { value: cfg.reasoningEffort ?? null, source: "session config" },
        location: { value: opts.profileLocation ?? "local", source: "default" },
        cwd: { value: row.repoPath, source: "default" },
      };
    },
    ensureSessionRecord: ({ channelRef }: { channelRef: string }) => {
      ensured.push(channelRef);
      return sessionRecord({ id: `discord:${channelRef}`, channelRef });
    },
    // Deliberately undefined: the isolated ingest path resolves a profile and
    // throws on a miss, so reaching it would fail this test loudly.
    getProfile: (id: string, location?: string) => {
      profileLookups.push({ id, location });
      return opts.profile?.id === id && (!opts.profileLocation || opts.profileLocation === location)
        ? opts.profile
        : undefined;
    },
    resolveProfileForChannel: (id: string, channelId?: string, location?: string) => {
      restrictionChecks.push({ id, channelId, location });
      if (opts.restrictionError) throw new Error(opts.restrictionError);
      return router.getProfile(id, location);
    },
    // Fixture completeness: reaching this at all is new, because the preflight
    // refusal under test now happens later than "the binding has no catalog".
    assertAgentAllowedForChannel: () => {},
    getOrStartRuntime: async (rec: SessionRecord | string) => {
      runtimeFor.push(typeof rec === "string" ? rec : rec.id);
      return rt;
    },
    reuseMcpServers: () => [],
    mintMcpServersForSession: () => [],
    revokeMcpSession: () => {},
  });
  const config = {
    DATA_DIR: dataDir,
    REPOS_ROOT: "/repo",
    TURN_TIMEOUT_SECONDS: opts.timeoutSeconds ?? 60,
    DEFAULT_MODEL: "default",
    DEFAULT_AGENT: "claude",
    CHANNEL_PRESETS_FILE: undefined,
    SEAM_CONFIG_MUTATION_TIER_C_ENABLED: false,
    SEAM_DISPATCH_OUTPUT_STYLE: "messages",
    SEAM_DISPATCH_STATUS_PANEL: false,
    REPO_EMOJIS: new Map<string, string>(),
    channelPresets: new Map(),
    threadPresets: new Map(),
  };
  const orch = new Orchestrator({
    logger: silent,
    config: config as never,
    adapter: spyAdapter() as never,
    router: router as never,
    store: store as never,
    renderer: discordRenderer as never,
    modelCatalog: fixtureModelCatalog(
      opts.catalogProfile
        ? [opts.catalogProfile as any]
        : opts.profile
          ? [opts.profile as any]
          : []
    ),
  });
  attachLocalBridge(orch, (opts.catalogProfile ? [opts.catalogProfile] : opts.profile ? [opts.profile] : []) as any, dataDir);
  return { orch, rt, ensured, runtimeFor, profileLookups, restrictionChecks };
}

let dataDir: string;
let dbDir: string;
let store: SessionStore;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-224-data-"));
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-224-db-"));
  store = new SessionStore(path.join(dbDir, "t.db"));
});
afterEach(() => {
  store.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(dbDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Specs the runtime enqueued for itself (a report-back would land here). */
function pendingDispatches(): string[] {
  const dir = path.join(dataDir, "dispatch", "pending");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

/** The durable row + in-memory waiter a POST leaves behind before the dispatch
 *  runs. Returns the waiter promise; guarded so an unsettled rejection from a
 *  failure-path test cannot crash the run. */
function expectJob(results: ChoiceResultHub, dispatchId: string, schema: unknown = null): Promise<unknown> {
  store.insertChoiceResult({
    dispatchId,
    choiceId: "ie_thread1",
    status: "pending",
    body: null,
    error: null,
    schema,
    createdUtc: new Date().toISOString(),
    finishedUtc: null,
  });
  const p = results.expect({ dispatchId, choiceId: "ie_thread1", schema });
  p.catch(() => {});
  return p;
}

async function callerMcp(orch: Orchestrator) {
  const registry = new SeamTokenRegistry();
  const server = new SeamMcpServer({
    logger: silent,
    resolveSession: token => {
      const id = registry.resolve(token);
      return id ? store.get(id) ?? orch.resolveIngestJob(id) : undefined;
    },
    enqueueDispatch: async () => {},
    listThreads: caller => listSiblingThreadEntries(caller, {
      listSessionsByParent: (platform, parent) => store.listSessionsByParent(platform, parent),
      describeConfig: record => (orch as any).router.describeConfig(record),
      isRuntimeBusy: () => false,
      adapter: {},
      inspectChannels: refs => orch.inspectChannelQueues(refs),
      locationFor: () => ({ location: "local", hostEmoji: "" }),
    }),
    pushInbox: (caller, to, message, priority) => orch.pushInbox(caller, to, message, priority),
    submitResult: (caller, value) => orch.submitChoiceResult(caller, value),
  });
  await server.start();
  const http = createServer((req, res) => void server.handleRequest(req, res));
  await new Promise<void>(resolve => http.listen(0, "0.0.0.0", resolve));
  const healthPort = (http.address() as { port: number }).port;
  const tokenHub = new BridgeHub({
    logger: silent,
    config: { REPOS_ROOT: dataDir, bridgePresets: new Map(),
      SEAM_BRIDGE_PUBLIC_URL: `ws://127.0.0.1:${healthPort}/bridge` } as any,
    mutation: {} as any,
    httpServer: http as any,
    getMcpRegistry: () => registry,
    getMcpPort: () => server.port,
    healthPort,
    dataDir,
    localBridgeTokenHash: "unused",
  });
  const bridge = (orch as any).bridgeHub;
  const localGet = bridge.get.bind(bridge);
  bridge.get = () => localGet("local");
  bridge.markSessionBridge = tokenHub.markSessionBridge.bind(tokenHub);
  bridge.mcpServersForBridgeSpawn = tokenHub.mcpServersForBridgeSpawn.bind(tokenHub);
  return {
    registry,
    async call(entry: McpServer, name: string, args: unknown = {}) {
      if (!("url" in entry) || !("headers" in entry)) throw new Error("expected bridge HTTP MCP entry");
      const response = await fetch(entry.url, {
        method: "POST",
        headers: { "content-type": "application/json",
          ...Object.fromEntries(entry.headers.map(header => [header.name, header.value])) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name, arguments: args } }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as any;
      expect(body.error).toBeUndefined();
      expect(body.result.isError).not.toBe(true);
      return body.result.content.map((item: { text?: string }) => item.text ?? "").join("\n");
    },
    async close() {
      tokenHub.close();
      await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
      await server.stop();
    },
  };
}

describe("bridge ingest MCP caller identity", () => {
  it.each(["local", "remote-ingest"])("routes and submits a fresh headless job on %s through its bridge token", async location => {
    const row = endpoint({ thread: null, agentId: "codex", location, cwd: dataDir,
      model: "gpt-5.6-sol", resultSchema: { type: "object", required: ["acknowledged"] } });
    store.insertIngestEndpoint(row);
    store.upsert(sessionRecord({ id: `discord:${THREAD}`, channelRef: THREAD }));
    const spec = planEndpointDispatch({ endpoint: row, payload: "route this alert" });
    const results = new ChoiceResultHub({ store, logger: silent });
    const pending = expectJob(results, spec.id, row.resultSchema);
    const { orch } = makeOrch(dataDir, store, {
      profile: { id: "codex", defaultModel: "gpt-5.6-sol" }, profileLocation: location,
    });
    orch.setChoiceResults(results);
    const mcp = await callerMcp(orch);
    try {
      (orch as any).injectTurn = async (_record: unknown, _prompt: string, options: InjectTurnOptions) => {
        options.onSession?.("native-ingest-acp");
        options.lifecycle?.beforePrompt?.();
        const entry = options.mcpServers!.find(server => server.name === "seam-mcp")!;
        expect(mcp.registry.peek(spec.id)).toBeUndefined();
        expect(mcp.registry.resolve(mcp.registry.peek(isolatedBindSessionId(spec.id))))
          .toBe(isolatedBindSessionId(spec.id));
        expect(await mcp.call(entry, "threads")).toContain(THREAD);
        await mcp.call(entry, "send", { to: THREAD, message: "routed source-id" });
        expect(store.countInbox(`discord:${THREAD}`)).toBe(1);
        await mcp.call(entry, "submit_result", { acknowledged: true });
        return { text: "", stopReason: "end_turn" };
      };
      await orch.dispatchInjectTurn(spec);
      await expect(pending).resolves.toEqual({ acknowledged: true });
      expect(store.getChoiceResult(spec.id)).toMatchObject({ status: "ok", body: { acknowledged: true } });
      expect(store.drainInbox(`discord:${THREAD}`)).toMatchObject([{ fromRef: row.id, body: "routed source-id" }]);
    } finally { await mcp.close(); }
  });

  it.each(["active", "suspended"])("restores a %s headless caller and result binding without in-memory aliases", async state => {
    const row = endpoint({ thread: null, agentId: "codex", location: "remote-ingest", cwd: dataDir,
      model: "endpoint-model" });
    store.insertIngestEndpoint(row);
    store.upsert(sessionRecord({ id: `discord:${THREAD}`, channelRef: THREAD }));
    const spec = planEndpointDispatch({ endpoint: row, payload: "route after restart" });
    store.insertChoiceResult({ dispatchId: spec.id, choiceId: row.id, status: "pending", body: null,
      error: null, schema: { type: "object" }, createdUtc: spec.createdUtc, finishedUtc: null });
    const attempt = store.turnAttempts.claim(spec, executionIdentity({ agent: "codex",
      location: "remote-ingest", session: "isolated", model: "recorded-model", effort: "low",
      cwd: dataDir, config: JSON.stringify({ model: "recorded-model", reasoningEffort: "low" }) }), "old-boot");
    store.turnAttempts.bind(attempt, "same-native-acp");
    store.turnAttempts.startPrompt(attempt);
    if (state === "suspended") store.turnAttempts.markStalled(spec.id, "controller restart");
    const { orch } = makeOrch(dataDir, store);
    orch.setChoiceResults(new ChoiceResultHub({ store, logger: silent }));
    const mcp = await callerMcp(orch);
    try {
      const entry = planIsolatedBridgeSpawn({ hub: (orch as any).bridgeHub,
        sessionId: isolatedBindSessionId(spec.id), location: "remote-ingest", agentId: "codex", cwd: dataDir }).mcpServers[0]!;
      expect(await mcp.call(entry, "threads")).toContain(THREAD);
      expect(orch.resolveIngestJob(isolatedBindSessionId(spec.id))).toMatchObject({
        id: spec.id, parentRef: row.authoringParentRef, agentId: "codex", acpSessionId: "same-native-acp",
        repoPath: dataDir, configJson: JSON.stringify({ model: "recorded-model", reasoningEffort: "low" }),
      });
      await mcp.call(entry, "send", { to: THREAD, message: "routed after restart" });
      await mcp.call(entry, "submit_result", { acknowledged: true });
      expect(store.getChoiceResult(spec.id)).toMatchObject({ status: "ok", body: { acknowledged: true } });
      expect(store.countInbox(`discord:${THREAD}`)).toBe(1);
    } finally { await mcp.close(); }
  });

  it.each(["handoff", "wake"] as const)("keeps the existing real-thread %s caller fallback", async kind => {
    const target = sessionRecord({ id: `discord:${THREAD}`, channelRef: THREAD });
    store.upsert(target);
    const spec: DispatchSpec = { id: `isolated-${kind}`, kind, target: THREAD, session: "isolated",
      prompt: "inspect siblings", createdUtc: new Date().toISOString() };
    store.turnAttempts.claim(spec, executionIdentity({ agent: "codex", location: "local", session: "isolated" }), "boot");
    const { orch } = makeOrch(dataDir, store);
    const mcp = await callerMcp(orch);
    try {
      const entry = planIsolatedBridgeSpawn({ hub: (orch as any).bridgeHub,
        sessionId: isolatedBindSessionId(spec.id), location: "local", agentId: "codex", cwd: dataDir }).mcpServers[0]!;
      expect(await mcp.call(entry, "threads")).toContain(THREAD);
      await mcp.call(entry, "send", { to: THREAD, message: "thread caller still resolves" });
      expect(store.countInbox(target.id)).toBe(1);
    } finally { await mcp.close(); }
  });
});

describe("#224 live-thread ingest dispatch", () => {
  it("emits one ordered pair of kernel activity facts without awaiting its observer", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "activity facts" });
    const { orch } = makeOrch(dataDir, store);
    const events: Array<{ type: string; turnId: string; binding: { sessionId?: string; agentId: string; account: string | null } }> = [];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const activity = (orch as any).plugins.turnActivity;
    activity.register("observer", [
      { event: "turn-started", handle: async event => { events.push(event); await blocked; } },
      { event: "turn-completed", handle: async event => { events.push(event); } },
    ], { logger: silent, config: undefined });
    const out = await orch.dispatchInjectTurn(spec);
    expect(out.output).toContain("answered in-thread");
    expect(events.map(event => event.type)).toEqual(["turn-started"]);
    release(); await activity.drain();
    expect(events.map(event => event.type)).toEqual(["turn-started", "turn-completed"]);
    expect(events.map(event => event.turnId)).toEqual([spec.id, spec.id]);
    expect(events[0]?.binding).toMatchObject({ agentId: "claude", account: "claude", sessionId: `discord:${THREAD}` });
  });

  // #509: ingest owns an HTTP result, not a Discord nonce; deleting settlement leaks both live and isolated receipts.
  it.each([true, false])("settles ingest disposition (live=%s) without inventing Discord delivery", async (live) => {
    const job = planEndpointDispatch({ endpoint: endpoint({ thread: live ? THREAD : null }), payload: "synthetic" });
    store.turnAttempts.admit(job);
    const { orch } = makeOrch(dataDir, store, { profile: { id: "claude", defaultModel: "default" } });
    // Keep isolated provider execution synthetic; the real ingest lifecycle
    // records its outcome and settles the HTTP/ledger effects around this call.
    if (!live) Object.assign(orch, { injectTurn: async () => ({ text: "synthetic result", stopReason: "end_turn" }) });
    await orch.dispatchInjectTurn(job);
    expect(store.getDelegation(job.id)?.status).toBe("completed");
    expect(store.turnAttempts.isDeliveryDispositionTerminal(job.id)).toBe(true);
    expect(store.turnAttempts.isDeliveryProven(job.id)).toBe(false);
  });

  it("injects into the target thread's own session, not a synthetic isolated one", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "a visitor question" });
    expect(spec.session).toBe("live");

    const { orch, ensured, runtimeFor } = makeOrch(dataDir, store);
    const out = await orch.dispatchInjectTurn(spec);

    // The live path ensures + runs the TARGET thread's session. The isolated
    // ingest path builds a synthetic record keyed on the dispatch id and never
    // touches either of these.
    expect(ensured).toContain(THREAD);
    expect(runtimeFor).toContain(`discord:${THREAD}`);
    expect(runtimeFor).not.toContain(spec.id);
    expect(orch.resolveIngestJob(spec.id)).toBeUndefined();
    expect(out.output).toContain("answered in-thread");
  });

  it("ledgers as an ingest aimed at the thread, and reports back to nobody", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "hi" });
    const { orch } = makeOrch(dataDir, store);
    await orch.dispatchInjectTurn(spec);

    const row = store.getDelegation(spec.id);
    expect(row?.kind).toBe("ingest");
    // The isolated path ledgers targetRef = notifyThread ?? null; the live one
    // ledgers the thread it actually ran in.
    expect(row?.targetRef).toBe(THREAD);
    expect(row?.status).toBe("completed");
    expect(spec.returnTo).toBeUndefined();
    expect(pendingDispatches()).toHaveLength(0);
  });

  it("turn end without submit_result settles the HTTP waiter as success", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "hi" });
    const { orch } = makeOrch(dataDir, store);
    const results = new ChoiceResultHub({ store, logger: silent });
    orch.setChoiceResults(results);
    const pending = expectJob(results, spec.id);

    await orch.dispatchInjectTurn(spec);

    await expect(pending).resolves.toEqual({ ok: true });
    expect(store.getChoiceResult(spec.id)?.status).toBe("ok");
  });

  it("a resultSchema still forces submit_result even on a clean turn", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "hi" });
    const { orch } = makeOrch(dataDir, store);
    const results = new ChoiceResultHub({ store, logger: silent });
    orch.setChoiceResults(results);
    const pending = expectJob(results, spec.id, { type: "object" });

    await orch.dispatchInjectTurn(spec);

    await expect(pending).rejects.toThrow(/no declared result/);
    expect(store.getChoiceResult(spec.id)?.status).toBe("missing");
  });

  it("a submit_result during the turn still wins over the optional success", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "hi" });
    const { orch } = makeOrch(dataDir, store, {
      answer: 'here you go\n```seam-result\n{"answer":42}\n```',
    });
    const results = new ChoiceResultHub({ store, logger: silent });
    orch.setChoiceResults(results);
    const pending = expectJob(results, spec.id);

    await orch.dispatchInjectTurn(spec);

    await expect(pending).resolves.toEqual({ answer: 42 });
    expect(store.getChoiceResult(spec.id)?.body).toEqual({ answer: 42 });
  });
});

/**
 * The settlement-order bug: `turnEnded(..., resultOptional)` runs in a `finally`,
 * BEFORE `dispatchInjectTurn` evaluates `result.error` / `result.timedOut` and
 * throws. Handing it an unconditional `resultOptional` therefore recorded a
 * broken handoff as HTTP 200 `{ ok: true }` — durably, so a later
 * `GET /ingest/jobs/{id}` agreed — while the delegation was ledgered failed.
 */
describe("#224 a failed live-ingest turn is never a successful HTTP job", () => {
  it("result.error (the agent threw mid-turn) fails the job, not 200 {ok:true}", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "hi" });
    const { orch } = makeOrch(dataDir, store, { mode: "throws" });
    const results = new ChoiceResultHub({ store, logger: silent });
    orch.setChoiceResults(results);
    const pending = expectJob(results, spec.id);

    await expect(orch.dispatchInjectTurn(spec)).rejects.toThrow(/agent blew up mid-turn/);

    await expect(pending).rejects.toThrow(/agent blew up mid-turn/);
    const row = store.getChoiceResult(spec.id);
    expect(row?.status).toBe("missing");
    expect(row?.body).toBeNull();
    expect(row?.error).toMatch(/the dispatched turn failed: agent blew up mid-turn/);
    // The ledger and the HTTP job now agree on the verdict.
    expect(store.getDelegation(spec.id)?.status).toBe("failed");
  });

  it("a thrown dispatch (no result at all) fails the job", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "hi" });
    const { orch } = makeOrch(dataDir, store);
    const results = new ChoiceResultHub({ store, logger: silent });
    orch.setChoiceResults(results);
    const pending = expectJob(results, spec.id);
    // injectTurn catches turn-level failures, so force the one shape it cannot
    // report: an exception escaping before `result` is ever assigned.
    (orch as unknown as { injectTurn: () => Promise<never> }).injectTurn = () => {
      throw new Error("runtime acquisition exploded");
    };

    await expect(orch.dispatchInjectTurn(spec)).rejects.toThrow(/runtime acquisition exploded/);

    await expect(pending).rejects.toThrow(/failed before it produced a result/);
    expect(store.getChoiceResult(spec.id)?.status).toBe("missing");
  });

  it("a timed-out turn fails the job", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "hi" });
    const { orch } = makeOrch(dataDir, store, { mode: "hangs", timeoutSeconds: 0.05 });
    const results = new ChoiceResultHub({ store, logger: silent });
    orch.setChoiceResults(results);
    const pending = expectJob(results, spec.id);

    await expect(orch.dispatchInjectTurn(spec)).rejects.toThrow(/timed out/);

    await expect(pending).rejects.toThrow(/timed out/);
    const row = store.getChoiceResult(spec.id);
    expect(row?.status).toBe("missing");
    expect(row?.error).toMatch(/the dispatched turn timed out/);
    expect(store.getDelegation(spec.id)?.status).toBe("timed_out");
  });
});

/**
 * Alias cleanup. `submit_result` finds its waiter through session/channel
 * aliases, and a LIVE ingest binds the target THREAD as a channel alias. The
 * already-`ok` early return in `turnEnded` used to drop only the waiter, so the
 * thread stayed pointed at a finished dispatch — and the next POST queued onto
 * that same thread would resolve the previous job.
 */
describe("#224 turnEnded releases channel/session aliases on every path", () => {
  // Both assertions below check the REASON, not just `ok: false`. With the
  // alias still bound, a stray submit resolves the stale dispatch and is
  // refused as "already submitted (first call wins)" — an `ok: false` that
  // silently confirms the thread is still wired to a finished job.
  const NO_WAITER = /No ingest waiter for this turn/;

  it("a live ingest that already submitted leaves no alias on the thread", async () => {
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "hi" });
    const { orch } = makeOrch(dataDir, store, {
      answer: 'done\n```seam-result\n{"answer":1}\n```',
    });
    const results = new ChoiceResultHub({ store, logger: silent });
    orch.setChoiceResults(results);
    const pending = expectJob(results, spec.id);

    await orch.dispatchInjectTurn(spec);
    await expect(pending).resolves.toEqual({ answer: 1 });

    // Nothing may still resolve through the thread or its session record.
    const viaChannel = results.submitFromChannel(THREAD, { answer: 2 });
    expect(viaChannel.ok).toBe(false);
    if (!viaChannel.ok) expect(viaChannel.error).toMatch(NO_WAITER);
    const viaSession = results.submitFromSession(`discord:${THREAD}`, { answer: 2 });
    expect(viaSession.ok).toBe(false);
    if (!viaSession.ok) expect(viaSession.error).toMatch(NO_WAITER);
    // …and the settled job keeps its first-call-wins body.
    expect(store.getChoiceResult(spec.id)?.body).toEqual({ answer: 1 });
  });

  it("an optional-success live ingest also releases the thread alias", async () => {
    // The `{ ok: true }` path already unbound; this pins the OTHER terminal
    // path — a job whose row was ok before turnEnded ran — to the same rule.
    const spec = planEndpointDispatch({ endpoint: endpoint(), payload: "hi" });
    const { orch } = makeOrch(dataDir, store);
    const results = new ChoiceResultHub({ store, logger: silent });
    orch.setChoiceResults(results);
    const pending = expectJob(results, spec.id);

    await orch.dispatchInjectTurn(spec);
    await expect(pending).resolves.toEqual({ ok: true });

    const stray = results.submitFromChannel(THREAD, { late: true });
    expect(stray.ok).toBe(false);
    if (!stray.ok) expect(stray.error).toMatch(NO_WAITER);
  });

  it("the next POST queued on that thread settles its OWN job", async () => {
    const results = new ChoiceResultHub({ store, logger: silent });
    const first = planEndpointDispatch({ endpoint: endpoint(), payload: "one" });
    const second = planEndpointDispatch({ endpoint: endpoint(), payload: "two" });

    const a = makeOrch(dataDir, store, { answer: 'a\n```seam-result\n{"n":1}\n```' });
    a.orch.setChoiceResults(results);
    const firstPending = expectJob(results, first.id);
    await a.orch.dispatchInjectTurn(first);
    await expect(firstPending).resolves.toEqual({ n: 1 });

    // The gap between two queued POSTs: the first has settled, the second has
    // not bound yet. The thread must point at nothing at all here.
    const inGap = results.submitFromChannel(THREAD, { n: 99 });
    expect(inGap.ok).toBe(false);
    if (!inGap.ok) expect(inGap.error).toMatch(NO_WAITER);

    const b = makeOrch(dataDir, store, { answer: 'b\n```seam-result\n{"n":2}\n```' });
    b.orch.setChoiceResults(results);
    const secondPending = expectJob(results, second.id);
    await b.orch.dispatchInjectTurn(second);

    await expect(secondPending).resolves.toEqual({ n: 2 });
    expect(store.getChoiceResult(first.id)?.body).toEqual({ n: 1 });
    expect(store.getChoiceResult(second.id)?.body).toEqual({ n: 2 });
  });
});

describe("#224 isolated ingest routing", () => {
  it("refuses an isolated HTTP ingest before it reaches synthetic injection (#308)", async () => {
    const row = endpoint({ thread: null, agentId: "claude" });
    store.insertIngestEndpoint(row);
    const spec = planEndpointDispatch({ endpoint: row, payload: "untrusted POST" });
    const refusal =
      'Refused: agent "claude" cannot run in channel "chan-1". Rule: "claude" is allowed only in channel(s): allowed.';
    const { orch, restrictionChecks, profileLookups } = makeOrch(dataDir, store, {
      profile: { id: "claude", defaultModel: "default" },
      restrictionError: refusal,
    });
    const inject = (orch as any).injectTurn = vi.fn();

    await expect(orch.dispatchInjectTurn(spec)).rejects.toThrow(refusal);
    expect(restrictionChecks).toEqual([{ id: "claude", channelId: "chan-1", location: "local" }]);
    expect(profileLookups).toEqual([]);
    expect(inject).not.toHaveBeenCalled();
    // Deleting the HTTP resolver lets this exact public ingest path start a
    // synthetic turn, bypassing the endpoint's authoring-channel rule.
  });

  it("an isolated ingest spec still takes the synthetic path (no regression)", async () => {
    const spec: DispatchSpec = planEndpointDispatch({
      endpoint: endpoint({ thread: null, agentId: "claude" }),
      payload: "hi",
    });
    expect(spec.session).toBe("isolated");

    const { orch, ensured } = makeOrch(dataDir, store);
    // The synthetic path resolves an agent profile; this fake router has none,
    // so it throws there — which is exactly the branch we want to prove it took.
    await expect(orch.dispatchInjectTurn(spec)).rejects.toThrow(/unknown agent|claude/);
    expect(ensured).toHaveLength(0);
  });

  it("judges a running headless ingest worker by its own dispatch, not by its notify thread", async () => {
    const profile = { id: "remote-only", defaultModel: "model" };
    const row = endpoint({ thread: null, notifyThread: THREAD, location: "studio", agentId: profile.id,
      model: null, cwd: "/remote/repo" });
    store.insertIngestEndpoint(row);
    const spec = planEndpointDispatch({ endpoint: row, payload: "hi" });
    const { orch } = makeOrch(dataDir, store, { profile, catalogProfile: profile, profileLocation: "studio" });
    orch.setBridgeHub({ markSessionBridge: () => {}, get: () => ({ mux: {} }),
      mcpServersForBridgeSpawn: () => undefined } as any);
    let seen: string | undefined = "not run";
    (orch as any).injectTurn = async () => {
      (orch as any).setTurnAuthors(THREAD, [{ id: "43", name: null }]);
      seen = orch.authorFor(orch.resolveIngestJob(`dispatch:${spec.id}`)!);
      return { text: "done", stopReason: "end_turn" };
    };

    await orch.dispatchInjectTurn(spec);

    expect(seen).toBeUndefined();
  });

  it("uses the frozen remote host and current catalog default for a remote-only isolated ingest", async () => {
    const profile = { id: "remote-only", defaultModel: "configured-old" };
    const row = endpoint({
      thread: null,
      location: "studio",
      agentId: profile.id,
      model: null,
      cwd: "/remote/repo",
    });
    store.insertIngestEndpoint(row);
    const spec = planEndpointDispatch({ endpoint: row, payload: "hi" });
    const { orch, profileLookups } = makeOrch(dataDir, store, {
      profile,
      catalogProfile: { id: profile.id, defaultModel: "catalog-current" },
      profileLocation: "studio",
    });
    const marked: Array<{ sessionId: string; location: string }> = [];
    orch.setBridgeHub({
      markSessionBridge: (sessionId: string, location: string) => {
        marked.push({ sessionId, location });
      },
      get: () => ({ mux: {} }),
      mcpServersForBridgeSpawn: () => undefined,
    } as any);
    let injected: any;
    (orch as any).injectTurn = async (_record: unknown, _prompt: string, opts: unknown) => {
      injected = opts;
      return { text: "remote score", stopReason: "end_turn" };
    };

    await orch.dispatchInjectTurn(spec);

    expect(profileLookups).toContainEqual({ id: "remote-only", location: "studio" });
    expect(marked).toEqual([{ sessionId: `dispatch:${spec.id}`, location: "studio" }]);
    expect(injected).toMatchObject({
      location: "studio",
      model: "catalog-current",
      strictModel: true,
    });
    expect(typeof injected.spawnFn).toBe("function");
  });
});

describe("#246 isolated ingest owns every terminal transition", () => {
  it("restarts pre-prompt work from the original spec only after durable ownership", async () => {
    const row = endpoint({
      thread: null,
      notifyThread: THREAD,
      agentId: "codex",
      model: null,
    });
    store.insertIngestEndpoint(row);
    const spec = planEndpointDispatch({ endpoint: row, payload: "synthetic pre-prompt input" });
    const results = new ChoiceResultHub({ store, logger: silent });
    expectJob(results, spec.id, row.resultSchema);
    simulateRetiredOwnerProcess();
    const first = makeOrch(dataDir, store, {
      profile: { id: "codex", defaultModel: "default" },
    }).orch;
    first.setChoiceResults(results);
    let entered!: () => void;
    let release!: () => void;
    const atPreflight = new Promise<void>((resolve) => { entered = resolve; });
    const preflightGate = new Promise<void>((resolve) => { release = resolve; });
    (first as any).adapter.getThreadLiveState = async () => {
      entered();
      await preflightGate;
      return { locked: false, archived: false };
    };
    let firstExecutions = 0;
    (first as any).injectTurn = async () => {
      firstExecutions++;
      return { text: "must not execute" };
    };

    const interrupted = first.dispatchInjectTurn(spec);
    await atPreflight;
    first.suspendForRestart();
    release();
    await expect(interrupted).rejects.toBeInstanceOf(DispatchSuspendedError);
    expect(firstExecutions).toBe(0);
    expect(store.turnAttempts.get(spec.id)).toMatchObject({
      state: "suspended",
      acpSessionId: null,
      promptStarted: false,
      outcome: null,
    });
    expect(store.getChoiceResult(spec.id)?.status).toBe("pending");
    expect(store.getDelegation(spec.id)?.status).toBe("dispatched");

    const restarted = makeOrch(dataDir, store, {
      profile: { id: "codex", defaultModel: "default" },
    }).orch;
    const riders = ["INGEST_CHANNEL_RIDER", "INGEST_THREAD_RIDER"];
    (restarted as any).config.channelPresets.set(row.authoringParentRef, { rider: { value: riders[0] } });
    (restarted as any).config.threadPresets.set(row.authoringChannelRef, { rider: { value: riders[1] } });
    restarted.setChoiceResults(results);
    const seen: Array<{ prompt: string; resumeSessionId?: string }> = [];
    (restarted as any).injectTurn = async (
      _target: unknown,
      prompt: string,
      opts: InjectTurnOptions
    ) => {
      seen.push({ prompt, resumeSessionId: opts.resumeSessionId });
      opts.lifecycle?.onRuntime?.(undefined, "fixture-local-codex");
      await opts.onSession?.("acp-preprompt-fresh");
      opts.lifecycle?.beforePrompt();
      return {
        text: '```seam-result\n{"answer":"fresh"}\n```',
        stopReason: "end_turn",
      };
    };
    await restarted.dispatchInjectTurn({ ...spec, resume: true });
    expect(seen).toEqual([{ prompt: withHarnessPreamble(spec.prompt, riders), resumeSessionId: undefined }]);
    expect(seen[0]!.prompt.indexOf(riders[0]!)).toBeLessThan(seen[0]!.prompt.indexOf(riders[1]!));
    expect(store.turnAttempts.get(spec.id)).toMatchObject({
      state: "completed",
      generation: 2,
      acpSessionId: "acp-preprompt-fresh",
      promptStarted: true,
    });
    expect(store.getChoiceResult(spec.id)?.status).toBe("ok");
    expect(store.getDelegation(spec.id)?.status).toBe("completed");
  });

  it("keeps an in-flight HTTP job pending across restart and resumes exact local Codex with continue", async () => {
    const row = endpoint({ thread: null, agentId: "codex", model: null });
    store.insertIngestEndpoint(row);
    const spec = planEndpointDispatch({ endpoint: row, payload: "synthetic original input" });
    const results = new ChoiceResultHub({ store, logger: silent });
    const pending = expectJob(results, spec.id, row.resultSchema);

    // Model a process boundary without pretending the still-running test PID
    // is dead. PID/boot ownership is exercised by #250's store tests; this
    // fixture follows the production isolated-ingest lifecycle around it.
    simulateRetiredOwnerProcess();
    const first = makeOrch(dataDir, store, {
      profile: { id: "codex", defaultModel: "default" },
    }).orch;
    first.setChoiceResults(results);
    let revocations = 0;
    let quotaCompletions = 0;
    (first as any).router.revokeMcpSession = () => { revocations++; };
    (first as any).plugins.turnActivity.register("observer", [
      { event: "turn-completed", handle: async () => { quotaCompletions++; } },
    ], { logger: silent, config: undefined });
    (first as any).injectTurn = async (
      _target: unknown,
      _prompt: string,
      opts: InjectTurnOptions
    ) => {
      opts.lifecycle?.onRuntime?.(undefined, "fixture-local-codex");
      await opts.onSession?.("acp-ingest-recorded");
      opts.lifecycle?.beforePrompt();
      first.suspendForRestart();
      opts.lifecycle?.onOutcome({ text: "obsolete callback" });
      return { text: "unreachable" };
    };

    await expect(first.dispatchInjectTurn(spec)).rejects.toBeInstanceOf(DispatchSuspendedError);
    expect(store.getChoiceResult(spec.id)?.status).toBe("pending");
    expect(store.getDelegation(spec.id)).toMatchObject({
      status: "running",
      acpSessionId: "acp-ingest-recorded",
    });
    expect(store.turnAttempts.get(spec.id)).toMatchObject({
      state: "suspended",
      acpSessionId: "acp-ingest-recorded",
      promptStarted: true,
      outcome: null,
    });
    expect(revocations).toBe(0);
    expect(quotaCompletions).toBe(0);

    const resumed = makeOrch(dataDir, store, {
      profile: { id: "codex", defaultModel: "default" },
    }).orch;
    resumed.setChoiceResults(results);
    const seen: Array<{ prompt: string; resumeSessionId?: string }> = [];
    (resumed as any).injectTurn = async (
      _target: unknown,
      prompt: string,
      opts: InjectTurnOptions
    ) => {
      seen.push({ prompt, resumeSessionId: opts.resumeSessionId });
      opts.lifecycle?.onRuntime?.(undefined, "fixture-local-codex");
      await opts.onSession?.("acp-ingest-recorded");
      opts.lifecycle?.beforePrompt();
      return {
        text: '```seam-result\n{"answer":9}\n```',
        stopReason: "end_turn",
      };
    };

    await expect(resumed.dispatchInjectTurn({ ...spec, resume: true })).resolves.toMatchObject({
      stopReason: "end_turn",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.prompt.startsWith("continue\n")).toBe(true);
    expect(seen[0]?.prompt).toContain("The process restarted while the turn was in flight.");
    expect(seen[0]?.prompt).not.toContain("synthetic original input");
    expect(seen[0]?.resumeSessionId).toBe("acp-ingest-recorded");
    await expect(pending).resolves.toEqual({ answer: 9 });
    expect(store.getChoiceResult(spec.id)).toMatchObject({ status: "ok", body: { answer: 9 } });
    expect(store.getDelegation(spec.id)?.status).toBe("completed");
    expect(store.turnAttempts.get(spec.id)).toMatchObject({ state: "completed", generation: 2 });
  });

  it("#421 resumes a submitted non-Codex HTTP job through its recorded session", async () => {
    const row = endpoint({ thread: null, agentId: "claude", model: null });
    store.insertIngestEndpoint(row);
    const spec = planEndpointDispatch({ endpoint: row, payload: "synthetic original input" });
    const results = new ChoiceResultHub({ store, logger: silent });
    expectJob(results, spec.id, row.resultSchema);
    simulateRetiredOwnerProcess();
    const first = makeOrch(dataDir, store, {
      profile: { id: "claude", defaultModel: "default" },
    }).orch;
    first.setChoiceResults(results);
    (first as any).injectTurn = async (
      _target: unknown,
      _prompt: string,
      opts: InjectTurnOptions
    ) => {
      opts.lifecycle?.onRuntime?.(undefined, "fixture-local-claude");
      await opts.onSession?.("acp-claude-recorded");
      opts.lifecycle?.beforePrompt();
      first.suspendForRestart();
      throw DispatchSuspendedError.shutdown(spec.id, "fixture restart");
    };
    await expect(first.dispatchInjectTurn(spec)).rejects.toBeInstanceOf(DispatchSuspendedError);

    const restarted = makeOrch(dataDir, store, {
      profile: { id: "claude", defaultModel: "default" },
    }).orch;
    restarted.setChoiceResults(results);
    const seen: Array<{ prompt: string; resumeSessionId?: string }> = [];
    (restarted as any).injectTurn = async (
      _target: unknown,
      prompt: string,
      opts: InjectTurnOptions,
    ) => {
      seen.push({ prompt, resumeSessionId: opts.resumeSessionId });
      opts.lifecycle?.onRuntime?.(undefined, "fixture-local-claude");
      await opts.onSession?.("acp-claude-recorded");
      opts.lifecycle?.beforePrompt();
      return { text: "continued Claude work", stopReason: "end_turn" };
    };
    await expect(restarted.dispatchInjectTurn({ ...spec, resume: true }))
      .resolves.toMatchObject({ stopReason: "end_turn" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.prompt.startsWith("continue\n")).toBe(true);
    expect(seen[0]?.prompt).toContain("The process restarted while the turn was in flight.");
    expect(seen[0]?.prompt).not.toContain("synthetic original input");
    expect(seen[0]?.resumeSessionId).toBe("acp-claude-recorded");
    expect(store.getDelegation(spec.id)?.status).toBe("completed");
    expect(store.turnAttempts.get(spec.id)).toMatchObject({
      state: "completed",
      generation: 2,
      acpSessionId: "acp-claude-recorded",
      promptStarted: true,
    });
  });

  it("terminalizes a preflight refusal and permits the next HTTP job and ordinary turn", async () => {
    const token = mintBridgeToken();
    const row = endpoint({
      tokenHash: hashBridgeToken(token),
      thread: null,
      agentId: "claude",
      model: null,
      resultSchema: {
        type: "object",
        required: ["answer"],
        properties: { answer: { type: "number" } },
      },
    });
    store.insertIngestEndpoint(row);
    const results = new ChoiceResultHub({ store, logger: silent });
    // This used to make the preflight fail by leaving `claude@local` without a
    // catalog at all, which #339 rule 15 deliberately no longer refuses: a
    // missing catalog is the #326 bootstrap deadlock, not a reason to fail a
    // turn. The terminalization machinery is still worth testing, so the
    // refusal is now the narrow one #339 keeps — the binding HAS a catalog and
    // the requested model is genuinely not in it.
    const broken = makeOrch(dataDir, store, {
      profile: { id: "claude", defaultModel: "default" },
    });
    (broken.orch as unknown as { injectTurn: () => Promise<never> }).injectTurn = async () => {
      throw new Error("provider refused: quota exhausted for claude@local");
    };
    broken.orch.setChoiceResults(results);
    let preflightRevocations = 0;
    let preflightQuotaStarts = 0;
    let preflightQuotaCompletions = 0;
    (broken.orch as any).router.revokeMcpSession = () => { preflightRevocations++; };
    (broken.orch as any).plugins.turnActivity.register("observer", [{ event: "turn-started", handle: async () => { preflightQuotaStarts++; } },
      { event: "turn-completed", handle: async () => { preflightQuotaCompletions++; } },
    ], { logger: silent, config: undefined });
    const failedWatcher = new DispatchWatcher({ attempts: store.turnAttempts,
      dataDir,
      logger: silent,
      onDispatch: (spec) => broken.orch.dispatchInjectTurn(spec),
    });
    const ingest = new ChoiceIngest({
      store,
      results,
      logger: silent,
      enqueue: (spec) => enqueueDispatchSpec(dataDir, spec),
      destLive: async () => "ok",
      authoringSession: () => sessionRecord(),
      publicBase: () => "http://127.0.0.1",
      waitMs: 2_000,
    });
    const server = createServer((req, res) => void ingest.handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    try {
      const admitted = await fetch(`http://127.0.0.1:${port}/ingest?wait=0`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "synthetic first job" }),
      });
      expect(admitted.status).toBe(202);
      const first = (await admitted.json()) as { jobId: string };

      await failedWatcher.start();
      failedWatcher.stop();
      expect(failedWatcher.inFlightCount).toBe(0);
      expect(broken.orch.resolveIngestJob(first.jobId)).toBeUndefined();
      const failedDone = JSON.parse(
        fs.readFileSync(path.join(dispatchDirs(dataDir).done, `${first.jobId}.json`), "utf8")
      ) as { status: string; error?: string };
      expect(failedDone).toMatchObject({
        status: "failed",
        error: expect.stringContaining("quota exhausted"),
      });

      const failedPoll = await fetch(`http://127.0.0.1:${port}/ingest/jobs/${first.jobId}`, {
        headers,
      });
      expect(failedPoll.status).toBe(422);
      expect(await failedPoll.json()).toMatchObject({
        jobId: first.jobId,
        status: "missing",
        error: expect.stringContaining("quota exhausted"),
      });
      expect(store.getDelegation(first.jobId)).toMatchObject({
        kind: "ingest",
        status: "failed",
      });
      expect(preflightRevocations).toBe(1);
      expect(preflightQuotaStarts).toBe(0);
      expect(preflightQuotaCompletions).toBe(0);

      // Same durable endpoint, no replay of the first input: a fresh synthetic
      // POST completes after catalog readiness is restored.
      const admittedSecond = await fetch(`http://127.0.0.1:${port}/ingest?wait=0`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "synthetic second job" }),
      });
      expect(admittedSecond.status).toBe(202);
      const second = (await admittedSecond.json()) as { jobId: string };
      const healthy = makeOrch(dataDir, store, {
        profile: { id: "claude", defaultModel: "default" },
      });
      healthy.orch.setChoiceResults(results);
      (healthy.orch as unknown as {
        injectTurn: () => Promise<{ text: string; stopReason: string }>;
      }).injectTurn = async () => ({
        text: 'fixture transcript\n```seam-result\n{"answer":42}\n```',
        stopReason: "end_turn",
      });
      const healthyWatcher = new DispatchWatcher({ attempts: store.turnAttempts,
        dataDir,
        logger: silent,
        onDispatch: (spec) => healthy.orch.dispatchInjectTurn(spec),
      });
      await healthyWatcher.start();
      healthyWatcher.stop();
      expect(healthyWatcher.inFlightCount).toBe(0);

      const completedPoll = await fetch(
        `http://127.0.0.1:${port}/ingest/jobs/${second.jobId}`,
        { headers }
      );
      expect(completedPoll.status).toBe(200);
      expect(await completedPoll.json()).toEqual({ answer: 42 });

      const ordinaryHost = makeOrch(dataDir, store, {
        profile: { id: "claude", defaultModel: "default" },
      });
      const ordinary = await ordinaryHost.orch.dispatchInjectTurn({
        id: "ordinary-after-ingest-failure",
        target: THREAD,
        prompt: "ordinary synthetic turn",
        session: "live",
        kind: "handoff",
        createdUtc: new Date().toISOString(),
      });
      expect(ordinary.output).toContain("answered in-thread");
    } finally {
      failedWatcher.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    {
      name: "spawn exception",
      run: () => {
        throw new Error("spawn exploded");
      },
      error: /spawn exploded/,
      ledger: "failed",
    },
    {
      name: "execution error",
      run: async () => ({ text: "", error: "execution exploded" }),
      error: /execution exploded/,
      ledger: "failed",
    },
    {
      name: "timeout without a separate error",
      run: async () => ({ text: "", timedOut: true }),
      error: /timed out/,
      ledger: "timed_out",
    },
    {
      name: "cancellation without a separate error",
      run: async () => ({ text: "", cancelled: true }),
      error: /cancelled/,
      ledger: "failed",
    },
  ])("terminalizes $name and releases token/quota/session ownership", async ({ run, error, ledger }) => {
    const row = endpoint({ thread: null, agentId: "claude", model: null });
    store.insertIngestEndpoint(row);
    const spec = planEndpointDispatch({ endpoint: row, payload: "synthetic" });
    const results = new ChoiceResultHub({ store, logger: silent });
    const pending = expectJob(results, spec.id, row.resultSchema);
    const { orch } = makeOrch(dataDir, store, {
      profile: { id: "claude", defaultModel: "default" },
    });
    orch.setChoiceResults(results);
    let revocations = 0;
    let quotaStarts = 0;
    let quotaCompletions = 0;
    (orch as any).router.revokeMcpSession = (id: string) => {
      expect(id).toBe(spec.id);
      revocations++;
    };
    (orch as any).plugins.turnActivity.register("observer", [{ event: "turn-started", handle: async () => { quotaStarts++; } },
      { event: "turn-completed", handle: async () => { quotaCompletions++; } },
    ], { logger: silent, config: undefined });
    (orch as any).injectTurn = run;

    await expect(orch.dispatchInjectTurn(spec)).rejects.toThrow(error);
    await expect(pending).rejects.toThrow(error);
    expect(store.getChoiceResult(spec.id)).toMatchObject({
      status: "missing",
      error: expect.stringMatching(error),
    });
    expect(store.getDelegation(spec.id)?.status).toBe(ledger);
    expect(orch.resolveIngestJob(spec.id)).toBeUndefined();
    expect(revocations).toBe(1);
    expect(quotaStarts).toBe(0);
    expect(quotaCompletions).toBe(0);
  });

  it("preserves a submitted success when later token cleanup fails", async () => {
    const row = endpoint({ thread: null, agentId: "claude", model: null });
    store.insertIngestEndpoint(row);
    const spec = planEndpointDispatch({ endpoint: row, payload: "synthetic" });
    const results = new ChoiceResultHub({ store, logger: silent });
    const pending = expectJob(results, spec.id, row.resultSchema);
    const { orch } = makeOrch(dataDir, store, {
      profile: { id: "claude", defaultModel: "default" },
    });
    orch.setChoiceResults(results);
    (orch as any).injectTurn = async () => ({
      text: '```seam-result\n{"overallScore":4,"prose":"kept"}\n```',
      stopReason: "end_turn",
    });
    (orch as any).router.revokeMcpSession = () => {
      throw new Error("token cleanup exploded");
    };

    await expect(orch.dispatchInjectTurn(spec)).rejects.toThrow(/token cleanup exploded/);
    await expect(pending).resolves.toEqual({ overallScore: 4, prose: "kept" });
    expect(store.getChoiceResult(spec.id)).toMatchObject({
      status: "ok",
      body: { overallScore: 4, prose: "kept" },
      error: null,
    });
    expect(store.getDelegation(spec.id)?.status).toBe("failed");
    expect(orch.resolveIngestJob(spec.id)).toBeUndefined();
  });

  it("leaves result-store failure recoverable from done evidence instead of replaying", async () => {
    const row = endpoint({ thread: null, agentId: "claude", model: null });
    store.insertIngestEndpoint(row);
    const spec = planEndpointDispatch({ endpoint: row, payload: "synthetic" });
    const results = new ChoiceResultHub({ store, logger: silent });
    const pending = expectJob(results, spec.id, row.resultSchema);
    const { orch } = makeOrch(dataDir, store, {
      profile: { id: "claude", defaultModel: "default" },
    });
    orch.setChoiceResults(results);
    (orch as any).injectTurn = async () => ({ text: "completed without declaration", stopReason: "end_turn" });
    const originalFinish = store.finishChoiceResult.bind(store);
    (store as any).finishChoiceResult = () => {
      throw new Error("result store unavailable");
    };
    let executions = 0;
    const watcher = new DispatchWatcher({ attempts: store.turnAttempts,
      dataDir,
      logger: silent,
      onDispatch: async (queued) => {
        executions++;
        return orch.dispatchInjectTurn(queued);
      },
    });
    await enqueueDispatchSpec(dataDir, spec);
    await watcher.start();
    watcher.stop();
    expect(executions).toBe(1);
    expect(store.getChoiceResult(spec.id)?.status).toBe("pending");
    expect(store.getDelegation(spec.id)?.status).toBe("dispatched");
    expect(JSON.parse(
      fs.readFileSync(path.join(dispatchDirs(dataDir).done, `${spec.id}.json`), "utf8")
    )).toMatchObject({ status: "failed", error: "result store unavailable", kind: "ingest" });

    (store as any).finishChoiceResult = originalFinish;
    const repaired = await reconcileCompletedDoneFiles({
      dataDir,
      logger: silent,
      getDelegation: (id) => store.getDelegation(id),
      listRecoveryCandidates: (after, limit) => store.listNonTerminalDelegations(after, limit),
      abandonUnprovable: (id, reason) => store.abandonUnprovableDelivery(id, reason),
      replay: (done, route) => orch.replayCompletedDispatch(done, route),
    });
    expect(repaired.reconciled).toBe(1);
    await expect(pending).rejects.toThrow(/result store unavailable/);
    expect(store.getChoiceResult(spec.id)?.status).toBe("missing");
    expect(store.getDelegation(spec.id)?.status).toBe("failed");
    expect(executions).toBe(1);
  });

  it("repairs a done-backed pending HTTP result without replaying the input", async () => {
    const dispatchId = "failed-before-result-settlement";
    const endpointId = "ie_recovery";
    store.insertIngestEndpoint(endpoint({ id: endpointId, thread: null }));
    store.insertChoiceResult({
      dispatchId,
      choiceId: endpointId,
      status: "pending",
      body: null,
      error: null,
      schema: { type: "object" },
      createdUtc: "2026-09-09T00:00:00.000Z",
      finishedUtc: null,
    });
    store.recordDelegation({
      id: dispatchId,
      kind: "ingest",
      sourceRef: null,
      targetRef: null,
      worker: null,
      promptPreview: "private input is deliberately absent from this fixture",
      correlationId: endpointId,
      status: "dispatched",
    });
    fs.mkdirSync(dispatchDirs(dataDir).done, { recursive: true });
    fs.writeFileSync(
      path.join(dispatchDirs(dataDir).done, `${dispatchId}.json`),
      JSON.stringify({
        id: dispatchId,
        target: `ingest:${endpointId}`,
        status: "failed",
        error: "catalog preflight unavailable",
        kind: "ingest",
        correlationId: endpointId,
        finishedUtc: "2026-09-09T00:00:01.000Z",
      })
    );
    const { orch } = makeOrch(dataDir, store);
    const results = new ChoiceResultHub({ store, logger: silent });
    orch.setChoiceResults(results);
    let replayCalls = 0;

    const summary = await reconcileCompletedDoneFiles({
      dataDir,
      logger: silent,
      getDelegation: (id) => store.getDelegation(id),
      listRecoveryCandidates: (after, limit) => store.listNonTerminalDelegations(after, limit),
      abandonUnprovable: (id, reason) => store.abandonUnprovableDelivery(id, reason),
      replay: async (done, route) => {
        replayCalls++;
        await orch.replayCompletedDispatch(done, route);
      },
    });

    expect(replayCalls).toBe(1);
    expect(summary.reconciled).toBe(1);
    expect(store.getChoiceResult(dispatchId)).toMatchObject({
      status: "missing",
      error: "ingest dispatch failed: catalog preflight unavailable",
    });
    expect(store.getDelegation(dispatchId)?.status).toBe("failed");

    // Idempotent second boot: terminal ledger rows are outside the recovery
    // index, and the already-terminal HTTP result remains byte-for-byte equal.
    const before = store.getChoiceResult(dispatchId);
    const again = await reconcileCompletedDoneFiles({
      dataDir,
      logger: silent,
      getDelegation: (id) => store.getDelegation(id),
      listRecoveryCandidates: (after, limit) => store.listNonTerminalDelegations(after, limit),
      abandonUnprovable: (id, reason) => store.abandonUnprovableDelivery(id, reason),
      replay: async (done, route) => {
        replayCalls++;
        await orch.replayCompletedDispatch(done, route);
      },
    });
    expect(again.reconciled).toBe(0);
    expect(replayCalls).toBe(1);
    expect(store.getChoiceResult(dispatchId)).toEqual(before);
  });

  it("keeps uncertain artifact-free work pending and recovers a durable declared result", async () => {
    const uncertainId = "uncertain-no-done";
    store.insertChoiceResult({
      dispatchId: uncertainId,
      choiceId: "ie_thread1",
      status: "pending",
      body: null,
      error: null,
      schema: null,
      createdUtc: "2026-09-09T00:00:00.000Z",
      finishedUtc: null,
    });
    store.recordDelegation({
      id: uncertainId,
      kind: "ingest",
      sourceRef: null,
      targetRef: null,
      worker: null,
      promptPreview: "not replayed",
      correlationId: "ie_thread1",
      status: "dispatched",
    });
    const summary = await reconcileCompletedDoneFiles({
      dataDir,
      logger: silent,
      getDelegation: (id) => store.getDelegation(id),
      listRecoveryCandidates: (after, limit) => store.listNonTerminalDelegations(after, limit),
      abandonUnprovable: (id, reason) => store.abandonUnprovableDelivery(id, reason),
      replay: async () => {
        throw new Error("artifact-free work must not replay");
      },
    });
    expect(summary.reconciled).toBe(0);
    expect(store.getChoiceResult(uncertainId)?.status).toBe("pending");
    expect(store.getDelegation(uncertainId)?.status).toBe("dispatched");

    const successId = "declared-before-cleanup-failure";
    store.insertChoiceResult({
      dispatchId: successId,
      choiceId: "ie_thread1",
      status: "pending",
      body: null,
      error: null,
      schema: null,
      createdUtc: "2026-09-09T00:00:00.000Z",
      finishedUtc: null,
    });
    store.recordDelegation({
      id: successId,
      kind: "ingest",
      sourceRef: null,
      targetRef: null,
      worker: null,
      promptPreview: "already handled",
      correlationId: "ie_thread1",
      status: "dispatched",
    });
    const restarted = makeOrch(dataDir, store).orch;
    restarted.setChoiceResults(new ChoiceResultHub({ store, logger: silent }));
    await restarted.replayCompletedDispatch(
      {
        id: successId,
        target: "ingest:ie_thread1",
        status: "failed",
        output: 'durable output\n```seam-result\n{"answer":7}\n```',
        error: "cleanup failed after submit_result",
        kind: "ingest",
        correlationId: "ie_thread1",
        finishedUtc: "2026-09-09T00:00:02.000Z",
      },
      { action: "terminalize" }
    );
    expect(store.getChoiceResult(successId)).toMatchObject({
      status: "ok",
      body: { answer: 7 },
      error: null,
    });
    expect(store.getDelegation(successId)?.status).toBe("failed");
  });
});


describe("portfolio MCP coordination across Discord guilds", () => {
  it("discovers, reads and dispatches through the durable queue and returns to the portfolio", async () => {
    const origin = "700000000000000001", local = "700000000000000002";
    const project = "700000000000000003", worker = "700000000000000004";
    const otherTopic = "700000000000000005";
    const file = path.join(dataDir, "projects.json");
    fs.writeFileSync(file, JSON.stringify({ threads: { [origin]: { projectChannels: [project] } } }));
    const config = buildChannelPresetMaps(file);
    for (const [id, parent] of [[origin, local], [worker, project], [otherTopic, project]]) {
      store.upsert(sessionRecord({ id: `discord:${id}`, channelRef: id!, parentRef: parent! }));
    }
    const caller = store.get(`discord:${origin}`)!;
    const { orch, rt, runtimeFor } = makeOrch(dataDir, store, { answer: "PROJECT_RESULT_1149" });
    const prompt = vi.spyOn(rt, "prompt");
    Object.assign((orch as any).router, { ensureSessionRecord: ({ channelRef }: { channelRef: string }) => store.getByChannelRef(channelRef)! });
    await orch.loadPlugins();
    const messages: Array<{ channel: string; text: string }> = [];
    const adapter = (orch as any).adapter;
    const send = adapter.sendMessage.bind(adapter);
    adapter.sendMessage = async (channel: ChannelRef, text: string) => {
      messages.push({ channel: channel.id, text });
      return send(channel, text);
    };
    const guilds = new Map([[origin, "guild-a"], [worker, "guild-b"], [otherTopic, "guild-b"]]);
    const reader = new MessageReader({ fetchMessagePage: async id => ({
      messages: [{ messageId: "700000000000000006", timestampMs: Date.UTC(2026, 11, 3),
        authorId: "synthetic-owner", authorName: "Owner", authorType: "human", content: "project update",
        attachmentNames: [], hasEmbeds: false, hasComponents: false,
        jumpUrl: `https://discord.com/channels/${guilds.get(id)}/${id}/700000000000000006` }],
      rawCount: 1, oldestRawId: "700000000000000006", oldestRawTimestampMs: Date.UTC(2026, 11, 3),
    }) });
    const registry = new SeamTokenRegistry();
    const token = registry.mint(caller.id);
    const server = new SeamMcpServer({ logger: silent,
      resolveSession: t => { const id = registry.resolve(t); return id ? store.get(id) ?? undefined : undefined; },
      projectChannels: c => projectChannelsFor(config, c),
      checkProjectChannel: id => assertProjectChannelAvailable(id, {
        allowedChannels: new Set([local, project]), isChannelActive: () => false,
        resolveChannel: async channel => ({ ...channel }),
      }),
      resolveThread: id => store.getByChannelRef(id),
      getThreadLiveState: async () => ({ locked: false, archived: false }),
      listThreads: (c, parent) => listSiblingThreadEntries(c, {
        listSessionsByParent: (platform, ref) => store.listSessionsByParent(platform, ref),
        describeConfig: rec => (orch as any).router.describeConfig(rec), isRuntimeBusy: () => false,
        adapter: { getThreadName: async ref => ref.id === worker ? "guild-b lead" : "guild-b topic" },
        inspectChannels: refs => orch.inspectChannelQueues(refs),
        locationFor: () => ({ location: "local", hostEmoji: "" }),
      }, parent),
      readMessages: (id, input) => reader.readMessages(id, input),
      searchMessages: input => new LiveMessageSearch(reader).search(input),
      enqueueDispatch: spec => enqueueDispatchSpec(dataDir, spec, store.turnAttempts),
    });
    const watcher = createRuntimeDispatchWatcher({ logger: silent, dataDir, attempts: store.turnAttempts, runtime: orch });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const busy = new Promise<void>(resolve => { entered = resolve; });
    const held = (orch as any).queueOnChannel(worker, async () => { entered(); await gate; });
    await busy;
    await server.start();
    const call = async (name: string, args: unknown = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST",
        headers: { "content-type": "application/json", "X-Seam-Session": token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      const body = await response.json() as any;
      expect(body.error).toBeUndefined(); expect(body.result.isError).not.toBe(true); return body.result;
    };
    try {
      const localList = await call("threads");
      expect(localList.content[0].text).not.toContain(worker);
      expect(localList.content[0].text).toContain(project);
      const localHistory = await call("read_messages", { thread: origin, limit: 1 });
      expect(localHistory.structuredContent.messages[0].jumpUrl).toContain("/guild-a/");
      const roster = await call("threads", { scope: project });
      expect(roster.structuredContent.threads).toHaveLength(2);
      expect(roster.structuredContent.threads.find((t: { id: string }) => t.id === worker)).toMatchObject({ busy: true, isSelf: false });
      const history = await call("read_messages", { thread: worker, limit: 1 });
      expect(history.structuredContent.messages).toHaveLength(1);
      expect(history.structuredContent.messages[0].jumpUrl).toContain(`/guild-b/${worker}/`);
      const search = await call("search_messages", { threads: [worker], query: "project update", limit: 1 });
      expect(search.structuredContent.hits[0].jumpUrl).toContain("/guild-b/");
      await call("handoff", { worker, prompt: "Produce the synthetic project status" });
      const pending = fs.readdirSync(dispatchDirs(dataDir).pending).map(f => JSON.parse(fs.readFileSync(path.join(dispatchDirs(dataDir).pending, f), "utf8")));
      expect(pending).toHaveLength(1);
      const spec = pending[0] as DispatchSpec;
      expect(spec).toMatchObject({ target: worker, session: "live", returnTo: origin, originThreadRef: origin });
      await watcher.start({ waitForInitialDispatches: false });
      expect(runtimeFor).toEqual([]);
      release(); await held;
      await watcher.initialDispatchesSettled();
      await watcher.tick();
      await watcher.drain();
      expect(store.turnAttempts.get(spec.id)?.state).toBe("completed");
      // The report-back is enqueued when the dispatch settles, after its row completes.
      await watcher.tick();
      await watcher.drain();
      expect(messages.some(m => m.channel === origin && m.text === "PROJECT_RESULT_1149")).toBe(true);
      expect(messages.filter(m => m.channel === worker && m.text === "PROJECT_RESULT_1149")).toHaveLength(1);
      const back = store.getReportBackByCorrelation(spec.correlationId!)!;
      expect(back).toMatchObject({ sourceRef: worker, targetRef: origin });
      expect(store.turnAttempts.get(back.id)?.spec).toMatchObject({ kind: "report_back", originThreadRef: worker, correlationId: spec.correlationId });
      expect([...new Set(runtimeFor)]).toEqual([`discord:${worker}`, `discord:${origin}`]);
      expect(prompt).toHaveBeenCalledTimes(2);
    } finally { release(); await held; watcher.stop(); await watcher.drain(); await server.stop(); }
  });
});

describe("dispatched work keeps the limits of the turn that started it", () => {
  const PARTICIPANT = "200000000000000001";
  const ADMIN = "200000000000000002";
  const SIBLING = "1516907849349857999";
  const NO_INGEST = "Restricted participants cannot create ingest endpoints.";
  const NOT_ADMIN = "This tool requires a config admin.";

  function fixture() {
    const own = sessionRecord({ id: `discord:${THREAD}`, channelRef: THREAD });
    store.upsert(own);
    store.upsert(sessionRecord({ id: `discord:${SIBLING}`, channelRef: SIBLING }));
    const { orch } = makeOrch(dataDir, store);
    const o = orch as any;
    Object.assign(o.config, { SPEAKER_IDENTITY_ENABLED: true,
      SEAM_PARTICIPANT_USER_IDS: new Set([PARTICIPANT]), SEAM_CONFIG_ADMIN_USER_IDS: new Set([ADMIN]) });
    const queued: DispatchSpec[] = [];
    const server = new SeamMcpServer({
      logger: silent,
      resolveSession: (token: string) => token.startsWith("dispatch:") ? orch.resolveIngestJob(token) : store.get(token) ?? undefined,
      enqueueDispatch: async (spec: DispatchSpec) => { queued.push(spec); },
      restrictsWork: (caller: SessionRecord) => o.restrictsWork(caller),
      resolveThread: (id: string) => store.getByChannelRef(id),
      currentSpeakerId: (record: SessionRecord) => o.speakerFor ? o.speakerFor(record) : orch.currentSpeaker(record.channelRef),
      configAdminUserIds: new Set([ADMIN]),
      configParticipantUserIds: new Set([PARTICIPANT]),
      pluginTools: { get: (name: string) => name === "admin_probe"
        ? { access: "mutating", authorization: "config-admin", handler: async () => "ran" } : undefined },
      createIngest: (record: SessionRecord, input: unknown) => orch.createIngest(record, input),
      prepareSelfMigration: async () => ({ ok: true, migration: {} }),
      createChain: () => ({ chainId: "chain-1", firstHop: SIBLING }),
      compactThread: async () => {},
    } as never);
    const tool = async (token: string, name: string, args: object = {}): Promise<string> => {
      const response = await (server as any).callTool(1, { name, arguments: args }, token);
      return response.result.content.map((c: { text?: string }) => c.text ?? "").join("\n");
    };
    const turn = (channel: string, id?: string) => id
      ? o.setTurnAuthors(channel, [{ id, name: null }])
      : o.resetTurnAuthors(channel);
    const ingest = (token: string) => tool(token, "create_ingest", { wrapper: "score {{payload}}" });
    /** Run a live dispatch and probe from inside its turn. */
    const during = async <T>(spec: DispatchSpec, probe: () => Promise<T>): Promise<T> => {
      let seen: T | undefined;
      o.injectTurn = async () => { seen = await probe(); return { text: "", stopReason: "end_turn" }; };
      await orch.dispatchInjectTurn(spec);
      return seen!;
    };
    /** The spec as a later process reads it back from the queue. */
    const fromDisk = (match: (spec: DispatchSpec) => boolean): DispatchSpec => {
      const dir = path.join(dataDir, "dispatch", "pending");
      const specs = fs.readdirSync(dir).filter(f => !f.startsWith("."))
        .map(f => parseDispatchSpec(f.replace(/\.json$/, ""), fs.readFileSync(path.join(dir, f), "utf8")));
      return specs.find(match)!;
    };
    /** Start an isolated worker from `starter`'s turn and return its caller token. */
    const worker = async (starter: string | undefined) => {
      turn(THREAD, starter);
      await tool(own.id, "handoff", { worker: "specialist", prompt: "work" });
      const spec = queued.at(-1)!;
      store.turnAttempts.claim(spec, executionIdentity({ agent: "codex", location: "local", session: "isolated" }), "boot");
      return isolatedBindSessionId(spec.id);
    };
    return { orch, o, own, queued, tool, turn, ingest, during, fromDisk, worker };
  }

  it("refuses a participant's isolated worker while an admin's turn is running", async () => {
    const f = fixture();
    const token = await f.worker(PARTICIPANT);
    f.turn(THREAD, ADMIN);
    expect(await f.ingest(token)).toContain(NO_INGEST);
    expect(await f.tool(token, "admin_probe")).not.toBe("ran");
  });

  it("refuses a participant's isolated worker while nobody's turn is running", async () => {
    const f = fixture();
    const token = await f.worker(PARTICIPANT);
    f.turn(THREAD);
    expect(await f.ingest(token)).toContain(NO_INGEST);
  });

  it("keeps a participant's handoff to a sibling thread restricted", async () => {
    const f = fixture();
    f.turn(THREAD, PARTICIPANT);
    await f.tool(f.own.id, "handoff", { worker: SIBLING, prompt: "work" });
    f.turn(THREAD);
    const seen = await f.during(f.queued[0]!, () => f.ingest(`discord:${SIBLING}`));
    expect(seen).toContain(NO_INGEST);
  });

  it("keeps the report-back into the participant's thread restricted", async () => {
    const f = fixture();
    f.turn(THREAD, PARTICIPANT);
    await f.tool(f.own.id, "handoff", { worker: SIBLING, prompt: "work" });
    f.turn(THREAD);
    await f.o.enqueueReportBack(f.queued[0]!, "done");
    const back = f.fromDisk(spec => spec.kind === "report_back");
    expect(await f.during(back, () => f.ingest(f.own.id))).toContain(NO_INGEST);
  });

  it("keeps a wake armed by a participant's turn restricted", async () => {
    const f = fixture();
    f.turn(THREAD, PARTICIPANT);
    const armed = f.orch.scheduleWake(f.own, { delaySeconds: 3600, prompt: "continue", reason: "later" });
    if (!armed.ok) throw new Error(armed.error);
    f.turn(THREAD);
    await f.orch.fireWake(store.getWake(armed.wakeId)!);
    const woken = f.fromDisk(spec => spec.kind === "wake");
    expect(await f.during(woken, () => f.ingest(f.own.id))).toContain(NO_INGEST);
  });

  it("gives a headless ingest worker no admin rights from its notify thread", async () => {
    const f = fixture();
    const spec: DispatchSpec = { id: "ingest-notify", kind: "ingest", target: THREAD, session: "isolated",
      prompt: "submission", createdUtc: new Date().toISOString() };
    store.turnAttempts.claim(spec, executionIdentity({ agent: "codex", location: "local", session: "isolated" }), "boot");
    f.turn(THREAD, ADMIN);
    expect(await f.tool(isolatedBindSessionId(spec.id), "admin_probe")).toContain(NOT_ADMIN);
  });

  it("leaves an unrestricted handoff with no speaker and no author", async () => {
    const f = fixture();
    f.turn(THREAD, ADMIN);
    await f.tool(f.own.id, "handoff", { worker: SIBLING, prompt: "work" });
    f.turn(THREAD);
    expect(f.queued[0]).not.toHaveProperty("restricted");
    const seen = await f.during(f.queued[0]!, async () =>
      [f.orch.currentSpeaker(SIBLING), f.orch.currentAuthorId(SIBLING)]);
    expect(seen).toEqual([undefined, undefined]);
  });

  it.each([
    ["migrate_self", { manifest: "carry on", model: "other" }],
    ["forward", { to: SIBLING, content: "work" }],
    ["steer", { thread: SIBLING, prompt: "work" }],
    ["chain", { workers: [SIBLING], prompt: "work" }],
    ["compact", { thread: SIBLING }],
  ])("keeps a participant's %s restricted", async (name, args) => {
    const f = fixture();
    f.turn(THREAD, PARTICIPANT);
    await f.tool(f.own.id, name, args);
    expect(f.queued).toHaveLength(1);
    expect(f.queued[0]!.restricted).toBe(true);
  });

  it("reads the restriction back from a queued spec file", () => {
    expect(parseDispatchSpec("queued", JSON.stringify(
      { target: THREAD, prompt: "work", restricted: true, createdUtc: new Date().toISOString() })).restricted).toBe(true);
  });

  const wakeRequest = { delaySeconds: 3600, prompt: "continue", reason: "later" };
  const watchRequest = () => ({ kind: "file" as const, spec: path.join(dataDir, "flag"),
    intervalSeconds: 60, prompt: "continue", reason: "later", expiresInSeconds: 3600 });

  it("keeps a watch made by a participant's turn restricted when it fires and when it expires", async () => {
    const f = fixture();
    f.turn(THREAD, PARTICIPANT);
    const made = f.orch.createWatch(f.own, watchRequest());
    if (!made.ok) throw new Error(made.error);
    f.turn(THREAD);
    const watch = store.getWatch(made.watchId)!;
    await f.orch.fireWatch(watch, "tripped");
    await f.orch.fireWatchExpiry(watch);
    for (const suffix of ["fire-1", "expiry"]) {
      const spec = f.fromDisk(s => s.id === `watch-${watch.id}-${suffix}`);
      expect(await f.during(spec, () => f.ingest(f.own.id))).toContain(NO_INGEST);
    }
  });

  it.each(["seam-wake", "seam-watch"])(
    "keeps what a restricted turn's %s fence arms restricted, whoever runs the thread now", async lang => {
      const f = fixture();
      f.turn(THREAD, ADMIN);
      const turnOrigin: DispatchSpec = { id: "restricted-turn", target: THREAD, prompt: "work", session: "live",
        kind: "handoff", restricted: true, createdUtc: new Date().toISOString() };
      await f.o.emitClosedFence({ platform: "discord", id: THREAD },
        { lang, content: JSON.stringify(lang === "seam-wake" ? wakeRequest : watchRequest()) }, 1, { turnOrigin });
      const armed = lang === "seam-wake" ? store.listWakesByChannel("discord", THREAD)
        : store.listWatchesByChannel("discord", THREAD);
      expect(armed.map(a => a.restricted)).toEqual([true]);
    });

  it.each([
    ["an isolated worker", "isolated", false, "b"],
    ["a headless job", undefined, true, "b"],
    ["a live reply", "live", false, "a"],
  ] as const)("records the host for a seam-watch block from %s (#1373)", async (_who, session, asJob, host) => {
    const f = fixture();
    f.o.config.threadPresets = new Map([[THREAD, { location: "a" }]]);
    const turnOrigin: DispatchSpec = { id: "watching-turn", target: THREAD, prompt: "work",
      session: session ?? "isolated", kind: "handoff", createdUtc: new Date().toISOString() };
    if (session) {
      store.turnAttempts.claim(turnOrigin, executionIdentity({ agent: "codex", location: "b", session }), "boot");
    }
    await f.o.emitClosedFence({ platform: "discord", id: THREAD },
      { lang: "seam-watch", content: JSON.stringify(watchRequest()) }, 1,
      { turnOrigin, ...(asJob ? { job: { location: "b", cwd: "/repo" } } : {}) });
    expect(store.listWatchesByChannel("discord", THREAD).map(watch => watch.host)).toEqual([host]);
  });

  it("holds a participant's isolated worker to every author gate while an admin's turn is running", async () => {
    const f = fixture();
    const token = await f.worker(PARTICIPANT);
    f.turn(THREAD, ADMIN);
    const caller = f.orch.resolveIngestJob(token)!;
    const mint = vi.fn(async () => ({ ok: true }));
    f.o.liveHelpManager = { mint };
    expect(await f.orch.cancelChoice(caller, "card"))
      .toEqual({ ok: false, error: "Restricted participants cannot cancel choice cards." });
    expect(await f.orch.cancelIngest(caller, "endpoint"))
      .toEqual({ ok: false, error: "Restricted participants cannot revoke ingest endpoints." });
    await f.orch.createLiveHelp(caller, {});
    expect(mint).toHaveBeenCalledWith(caller, {}, "unknown");
  });

  it("keeps a participant's interrupting send restricted", async () => {
    const f = fixture();
    f.turn(THREAD, PARTICIPANT);
    const sent = await f.orch.interruptRedirect(f.own, SIBLING, "work", false);
    if (!sent.ok) throw new Error(sent.error);
    expect(f.fromDisk(spec => spec.id === sent.dispatchId).restricted).toBe(true);
  });

  it("keeps a report-back replayed after a crash restricted", async () => {
    const f = fixture();
    const spec: DispatchSpec = { id: "replayed", target: SIBLING, prompt: "work", session: "live", kind: "handoff",
      returnTo: THREAD, correlationId: "replayed", restricted: true, createdUtc: new Date().toISOString() };
    store.turnAttempts.claim(spec, executionIdentity({ agent: "codex", location: "local", session: "live" }), "boot");
    await f.orch.replayCompletedDispatch(
      { id: spec.id, target: SIBLING, status: "completed", output: "done", correlationId: "replayed" } as never,
      { action: "report_back", returnTo: THREAD });
    expect(f.fromDisk(s => s.kind === "report_back").restricted).toBe(true);
  });

  it("keeps a participant's chain restricted through the next hop and the delivery", async () => {
    const f = fixture();
    store.createChain({ id: "chain-2", hops: [SIBLING], originRef: THREAD, promptPreview: "work" });
    const first: DispatchSpec = { id: "hop-1", target: SIBLING, prompt: "work", session: "live", kind: "handoff",
      chainId: "chain-2", restricted: true, createdUtc: new Date().toISOString() };
    await f.o.advanceChain(first, "one");
    const second = f.fromDisk(s => s.chainId === "chain-2");
    expect(second.restricted).toBe(true);
    await f.o.advanceChain(second, "two");
    expect(f.fromDisk(s => s.kind === "report_back").restricted).toBe(true);
  });

  it("does not give a headless worker the limits of whoever is running its notify thread", async () => {
    const f = fixture();
    const spec: DispatchSpec = { id: "ingest-cards", kind: "ingest", target: THREAD, session: "isolated",
      prompt: "submission", createdUtc: new Date().toISOString() };
    store.turnAttempts.claim(spec, executionIdentity({ agent: "codex", location: "local", session: "isolated" }), "boot");
    f.turn(THREAD, PARTICIPANT);
    const caller = f.orch.resolveIngestJob(isolatedBindSessionId(spec.id))!;
    f.o.adapter.sendChoiceCard = async (channel: unknown) => ({ channel, id: "choice" });
    expect(await f.orch.createChoice(caller,
      { title: "Next", options: [{ label: "Go", kind: "prompt", payload: "go" }] })).toMatchObject({ ok: true });
  });

  it("index.ts gives the MCP server both lookups", () => {
    const source = fs.readFileSync(new URL("../packages/core/src/index.ts", import.meta.url), "utf8");
    expect(source).toContain("restrictsWork: (caller) => orchestrator.restrictsWork(caller),");
    expect(source).toContain("currentSpeakerId: (record) => orchestrator.speakerFor(record),");
  });
});
