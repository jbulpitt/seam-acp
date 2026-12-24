import { testSessionRouter } from "./helpers/session-fixture.js";
/** #466: real scheduled runner + injectTurn + ACP, synthetic execution boundaries only. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { SessiondServer } from "../packages/bridge/src/sessiond-server.js";
import { SessiondClient } from "../packages/bridge/src/sessiond-client.js";
import { PassThrough, Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { BridgeUnreachableError, makeMux, classifyAgyError, manifestCatalogSource, readErrorClassification, SEAM_AGY_STDOUT_FALLBACK_META, type AgentAdapter } from "@seam/adapters";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SeamTokenRegistry } from "../packages/core/src/core/mcp/token-registry.js";
import { withHarnessPreamble } from "../packages/core/src/core/agent-conventions.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";
import { scheduledOccurrenceKey } from "../packages/core/src/core/scheduled-prompts/occurrence-store.js";
import { ScheduledPromptManager } from "../packages/core/src/core/scheduled-prompts/manager.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { DEFAULT_REMOTE_RUNG1_POLICY } from "../packages/core/src/core/remote-spawn.js";
import { ScheduleUi } from "../packages/core/src/plugins/schedule-ui/index.js";
import { scheduleUiPorts } from "../packages/core/src/core/schedule-ui.js";
import { dispatchBridgeRpc } from "../packages/bridge/src/rpc.js";
import { SupervisedSlots } from "../packages/bridge/src/supervised-slots.js";
import { fastProviderRetryClock } from "./helpers/provider-retry-clock.js";

const REMOTE = "remote-synthetic";
const MODEL = "synthetic-exact-model";
const RIDERS = ["SCHEDULE_CHANNEL_RIDER", "SCHEDULE_THREAD_RIDER"];
const OVERRIDE_MODEL = "synthetic-override-model";
const silent = pino({ level: "silent" }) as any;
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(fastProviderRetryClock);
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers(); vi.restoreAllMocks();
});

function setup(location = REMOTE, agentId = "agy") {
  const cwd = mkdtempSync(path.join(tmpdir(), "seam-466-"));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  // This path exists on the controller too. Its project config is NOT the remote config.
  writeFileSync(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: {
    controllerOnly: { command: "controller-only-sentinel", env: { PRIVATE: "controller-only" } },
  } }));
  const store = new SessionStore(path.join(cwd, "test.db"));
  cleanups.push(() => store.close());
  const calls = { initializes: [] as any[], news: [] as any[], loads: [] as any[], prompts: [] as any[], configs: [] as any[], children: [] as any[] };
  const onPrompt = vi.fn(async () => {});
  const onNew = vi.fn(async () => {});
  const afterText = vi.fn(async () => {});
  const fallback = { code: undefined as string | undefined };
  const logs: any[] = [];
  const logger = pino({ level: "warn" }, { write(line) { logs.push(JSON.parse(line)); } }) as any;
  function spawn() {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, slot: calls.children.length,
      pid: undefined, detached: false, killed: false, pending: true, exitCode: null, signalCode: null,
      kill() { if (!this.killed) { this.killed = true; this.emit("exit", null, "SIGTERM"); } return true; } });
    calls.children.push(child);
    const configOptions = [{ id: "model", name: "Model", type: "select" as const, currentValue: MODEL,
      options: [MODEL, OVERRIDE_MODEL].map(value => ({ value, name: value })) }];
    agent({ name: "synthetic-466" })
      .onRequest(methods.agent.initialize, ({ params }) => { calls.initializes.push(params); return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }; })
      .onRequest(methods.agent.session.new, async ({ params }) => { calls.news.push(params); await onNew(); return { sessionId: "scheduled-acp", configOptions }; })
      .onRequest(methods.agent.session.load, ({ params }) => { calls.loads.push(params); return { sessionId: params.sessionId, configOptions }; })
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        calls.configs.push(params); configOptions[0]!.currentValue = String(params.value); return { configOptions };
      })
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        calls.prompts.push(params); await onPrompt();
        await client.notify(methods.client.session.update, { sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "synthetic result" },
            ...(fallback.code ? { _meta: { [SEAM_AGY_STDOUT_FALLBACK_META]: { code: fallback.code } } } : {}) } });
        await afterText();
        return { stopReason: "end_turn" };
      })
      .onNotification(methods.agent.session.cancel, () => {})
      .connect(ndJsonStream(Writable.toWeb(stdout) as WritableStream<Uint8Array>, Readable.toWeb(stdin) as ReadableStream<Uint8Array>));
    return child as any;
  }
  const localSpawn = vi.fn(spawn), remoteSpawn = vi.fn(spawn), localDelete = vi.fn(async () => {});
  const profile = { id: agentId, displayName: "Synthetic", defaultModel: MODEL,
    catalog: manifestCatalogSource({ provider: "synthetic", backend: "fixture", credentialProfile: "test",
      defaultModel: MODEL, source: "fixture", adapterVersion: 1, applicationMode: "freshSession",
      models: () => [MODEL, OVERRIDE_MODEL].map(modelId => ({ modelId, name: modelId })) }),
    classifyError: classifyAgyError,
    effort: { mechanism: "spawnArgs", levels: ["high"] }, spawn: localSpawn,
    sessionManager: { deleteSession: localDelete } } as unknown as AgentAdapter;
  const now = new Date().toISOString();
  const record = { id: "discord:author", platform: "discord", channelRef: "author", parentRef: "parent",
    agentId: profile.id, acpSessionId: "live-session-untouched", repoPath: cwd, configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  const row: ScheduledPrompt = { id: "schedule-466", platform: "discord", channelRef: "author", parentRef: "parent",
    name: "Remote schedule", promptText: "ORIGINAL SCHEDULE", cron: "* * * * *", timezone: "UTC", model: null,
    cwd: null, targetChannel: "output", outputType: "card", sessionMode: "isolated", catchupSeconds: 0, enabled: true,
    legacyAttachmentCount: 0, createdBy: "user", createdUtc: now, updatedUtc: now, lastRunUtc: null, lastStatus: null,
    nextRunUtc: null, pinnedSessionId: null };
  store.upsertScheduled(row);
  const seam = { type: "http", name: "seam-mcp", url: "http://127.0.0.1:1234/mcp", headers: [{ name: "X-Seam-Session", value: "author-token" }] };
  const globalMcp = { name: "global-tool", command: "host-tool", args: [], env: [] };
  const remoteSeam = { ...seam, url: "https://seam.example/mcp" };
  const router = testSessionRouter({ permissionOptions: () => ({}), ensureSessionRecord: () => ({ ...record }), getProfile: () => profile, listProfiles: () => [profile],
    resolveProfileForChannel: () => profile, assertAgentAllowedForChannel() {}, assertAgentAllowedForRecord() {},
    reuseMcpServers: vi.fn(() => [globalMcp, seam]), isBusy: () => false,
    revokeMcpSession: vi.fn(),
    describeConfig: () => ({ agent: { value: profile.id }, model: { value: MODEL }, effort: { value: "high" },
      cwd: { value: cwd }, location: { value: location }, fastMode: { value: false } }) });
  const mux = { spawn: remoteSpawn, rpc: vi.fn(async (_method: string, _params: unknown, _opts?: unknown) => ({ projectMcpInjection: true })), releaseStdin: vi.fn((slot: number) => { const child = calls.children.find(child => child.slot === slot); if (child) child.pending = false; }),
    isPendingSpawn: (slot: number, child: any) => calls.children.includes(child) && child.slot === slot && child.pending && !child.killed,
    sendCmd: vi.fn(async (_action: string, _payload: unknown) => ({ health: calls.children.map(child => ({ slot: child.slot, alive: !child.killed })) })) };
  const hub = { markSessionBridge: vi.fn(), get: vi.fn(() => ({ mux })),
    isBridgeReady: vi.fn(() => true),
    mcpServersForBridgeSpawn: vi.fn(() => remoteSeam), rpc: vi.fn(async (_location: string, _method: string, _params: unknown, _agent: string) => ({})) };
  const adapter = { sendPanel: vi.fn(async (channel: any, _panel?: unknown) => ({ channel, id: "panel" })),
    sendMessage: vi.fn(async (channel: any, _text?: string) => ({ channel, id: "message" })),
    editPanel: vi.fn(async () => {}), editMessage: vi.fn(async () => {}),
    findMessageByNonce: vi.fn(async () => ({ status: "absent" })) };
  const make = () => {
    const orch = new Orchestrator({ logger, store, router: router as any, adapter: adapter as any,
      renderer: discordRenderer, modelCatalog: fixtureModelCatalog([profile]),
      config: { DATA_DIR: cwd, REPOS_ROOT: cwd, TURN_TIMEOUT_SECONDS: 15, SEAM_TURN_RESUME_ENABLED: true,
        REPO_EMOJIS: new Map(), bridgePresets: new Map([[location, { id: location }]]),
        channelPresets: new Map([["parent", { rider: { value: RIDERS[0] } }]]),
        threadPresets: new Map([["author", { rider: { value: RIDERS[1] } }]]) } as any });
    orch.setBridgeHub(hub as any);
    return orch;
  };
  return { cwd, store, calls, onNew, onPrompt, afterText, fallback, logs, logger, localSpawn, remoteSpawn, localDelete, profile, record, row, router, mux, hub, adapter, make, globalMcp, remoteSeam };
}

describe("scheduled ACP session/new failure cause", () => {
  it.each([
    { name: "retained ps timeout", message: "Internal error", details: "spawnSync /bin/ps ETIMEDOUT",
      expected: "Internal error: spawnSync /bin/ps ETIMEDOUT" },
    { name: "missing detail", message: "Internal error", details: undefined, expected: "Internal error" },
    { name: "blank detail", message: "Internal error", details: "  ", expected: "Internal error" },
    { name: "generic detail", message: "Internal error", details: "Internal error", expected: "Internal error" },
    { name: "non-text detail", message: "Internal error", details: { private: "not display text" }, expected: "Internal error" },
    { name: "descriptive provider error", message: "Workspace discovery failed: spawnSync /bin/ps ETIMEDOUT",
      details: "additional transport detail", expected: "Workspace discovery failed: spawnSync /bin/ps ETIMEDOUT" },
    { name: "redacted detail", message: "Internal error",
      details: "spawnSync /bin/ps ETIMEDOUT; token=sk-secret-diagnostic-canary-1234 user=student@example.com [redacted]",
      expected: "Internal error: spawnSync /bin/ps ETIMEDOUT; token=[redacted] user=[redacted] [redacted]" },
    { name: "overlapping environment and email detail", message: "Internal error",
      details: "spawnSync /bin/ps ETIMEDOUT; token=sk-test-diagnostic-canary-1234; student@example.test; [redacted]",
      expected: "Internal error: spawnSync /bin/ps ETIMEDOUT; token=[redacted] [redacted]; [redacted]" },
  ])("settles and delivers $name once without submitting a prompt", async ({ message, details, expected }) => {
    vi.stubEnv("NODE_ENV", "test");
    const h = setup(), orch = h.make();
    h.onNew.mockRejectedValue(new RequestError(-32603, message, details === undefined ? undefined : { details }));
    const settle = vi.spyOn(h.store.scheduledOccurrences, "settle");
    const manager = new ScheduledPromptManager({ store: h.store, logger: h.logger,
      resolveExecution: row => orch.scheduleExecution(row), onFire: (id, occurrence) => orch.runScheduledPrompt(id, occurrence) });
    const key = scheduledOccurrenceKey(h.row.id, "2026-12-10T14:06:00.000Z");
    try {
      await manager["fire"](h.row.id, key);
      const attempt = h.store.turnAttempts.get(key.id)!;
      if (typeof details === "string" && details.includes("student@")) {
        for (const display of [attempt.outcome?.error, JSON.stringify(h.adapter.sendPanel.mock.calls)]) {
          expect(display).toContain("spawnSync /bin/ps ETIMEDOUT");
          expect(display).not.toContain("student");
          expect(display).not.toContain("example");
          expect(display).not.toContain("diagnostic-canary");
        }
      }
      expect(attempt.outcome).toMatchObject({ status: "failed", error: expected });
      expect(attempt).toMatchObject({ state: "completed", deliveryDone: true, promptStarted: false, acpSessionId: null });
      expect(attempt.submissions).toBeUndefined();
      expect(h.calls.news).toHaveLength(1);
      expect(h.calls.prompts).toEqual([]);
      expect(h.calls.loads).toEqual([]);
      expect(h.store.get(h.record.id)?.acpSessionId).toBe("live-session-untouched");
      expect(h.logs).toContainEqual(expect.objectContaining({ operation: "session/new", errorCode: -32603,
        errorMessage: message, ...(details === undefined ? {} : { errorData: { details } }) }));
      expect(h.adapter.sendPanel).toHaveBeenLastCalledWith(expect.objectContaining({ id: "output" }),
        expect.objectContaining({ description: `❌ ${expected}` }), expect.anything());
      expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe(`error: ${expected}`);
      expect(settle).toHaveBeenCalledExactlyOnceWith(key.id);
      expect(h.store.scheduledOccurrences.pending()).toEqual([]);
      expect(h.calls.children.every(child => child.killed)).toBe(true);
      const deliveryCount = h.adapter.sendPanel.mock.calls.length;
      await manager["fire"](h.row.id, key);
      expect(h.calls.news).toHaveLength(1);
      expect(h.calls.prompts).toEqual([]);
      expect(h.adapter.sendPanel).toHaveBeenCalledTimes(deliveryCount);
      expect(settle).toHaveBeenCalledOnce();
    } finally { manager.stop(); vi.unstubAllEnvs(); }
  });
});

describe("#545 durable scheduled degradation", () => {
  it("records an isolated ingest fallback through real injectTurn and the durable attempt", async () => {
    const h = setup(); h.fallback.code = "unauthenticated";
    await h.make().dispatchInjectTurn({ id: "degraded-ingest", target: "headless", kind: "ingest",
      session: "isolated", agentId: "agy", location: REMOTE, cwd: h.cwd, model: MODEL,
      prompt: "fixture input", createdUtc: new Date().toISOString() });
    expect(h.store.turnAttempts.get("degraded-ingest")).toMatchObject({ state: "completed",
      stdoutFallback: { count: 1, reasons: { unauthenticated: 1 } } });
    // #536: without either ingest/inject hook, successful turns silently lose their submission receipt.
    expect(h.store.turnAttempts.get("degraded-ingest")!.submissions).toMatchObject([
      { phase: "local_write_completed", outcome: "completed", acceptance: { state: "unknown" } },
    ]);
  });

  it.each(["unauthenticated", "unimplemented", "http_503", undefined])("records %s without failing a completed remote turn", async code => {
    const h = setup(), orch = h.make(); h.fallback.code = code;
    await orch.runScheduledPrompt(h.row.id);
    const attempts = h.store.turnAttempts.list("completed");
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.outcome).toMatchObject({ status: "completed", output: "synthetic result" });
    // #536: scheduled work must use the same durable evidence path as conversational turns.
    expect(attempts[0]!.submissions).toMatchObject([
      { phase: "local_write_completed", outcome: "completed", acceptance: { state: "unknown" } },
    ]);
    if (code) expect(attempts[0]!.stdoutFallback).toMatchObject({ count: 1, reasons: { [code]: 1 } });
    else expect(attempts[0]!.stdoutFallback).toBeUndefined();
  });

  it("does not fail a successful turn when observational storage fails, and reports the gap", async () => {
    const h = setup(); h.fallback.code = "unauthenticated";
    vi.spyOn(h.store.turnAttempts, "recordStdoutFallback").mockImplementation(() => { throw new Error("fixture storage fault"); });
    await h.make().runScheduledPrompt(h.row.id);
    expect(h.store.turnAttempts.list("completed")).toHaveLength(1);
    expect(h.logs).toContainEqual(expect.objectContaining({ msg: "stdout fallback evidence could not be persisted", code: "unauthenticated" }));
  });
});

function offlineSchedule(mode: "live" | "isolated", cached = false, location = REMOTE, agentId = "agy") {
  const h = setup(location, agentId);
  const events = new EventEmitter();
  let ready = true;
  h.store.upsertScheduled({ ...h.row, sessionMode: mode, targetChannel: null });
  h.hub.isBridgeReady.mockImplementation(() => ready);
  h.hub.get.mockImplementation(() => ready ? { mux: h.mux } : undefined as any);
  Object.assign(h.hub, { onBridgeReady: (listener: (id: string) => void) => {
    events.on("ready", listener); return () => events.off("ready", listener);
  } });
  h.mux.rpc.mockImplementation(async () => {
    if (!ready) throw new BridgeUnreachableError("Remote bridge is offline. Make sure the bridge is running.", false);
    return { projectMcpInjection: true, rung1RecoveryVersion: 1 };
  });
  h.mux.sendCmd.mockImplementation(async (action, payload: any) => {
    if (!ready) throw new BridgeUnreachableError("Remote bridge is offline. Make sure the bridge is running.", false);
    if (action === "armRung1Recovery") return { version: 1, owner: "bridge", ...payload,
      rung: 1, phase: "armed", retry: 0, budget: 3, remaining: 3,
      disposition: "continue_same_session", updatedUtc: new Date().toISOString() } as any;
    return { health: h.calls.children.map(child => ({ slot: child.slot, alive: !child.killed })) };
  });
  const catalog = fixtureModelCatalog([h.profile]);
  const router = new SessionRouter({ logger: h.logger, store: h.store, profiles: [h.profile],
    modelCatalog: catalog, defaultAgentId: h.profile.id, defaultModel: MODEL, defaultCwd: h.cwd,
    threadPresets: new Map([["author", { location }]]),
    executionBridge: { isBridgeSession: () => true, muxForLocation: () => h.mux },
    bindSessionLocation: () => {},
  });
  cleanups.push(() => router.disposeAll());
  if (!cached) { h.record.acpSessionId = ""; h.store.upsert(h.record); }
  const orch = new Orchestrator({ logger: h.logger, store: h.store, router,
    recoverySleep: async () => {},
    adapter: h.adapter as any, renderer: discordRenderer, modelCatalog: catalog,
    config: { DATA_DIR: h.cwd, REPOS_ROOT: h.cwd, TURN_TIMEOUT_SECONDS: 1,
      SEAM_TURN_RESUME_ENABLED: true, REPO_EMOJIS: new Map(),
      bridgePresets: new Map([[location, { id: location }]]),
      channelPresets: new Map(), threadPresets: new Map([["author", { location }]]) } as any });
  orch.setBridgeHub(h.hub as any);
  const disconnect = () => { ready = false; };
  const reconnect = (id = location) => { if (id === location) ready = true; events.emit("ready", id); };
  return { ...h, router, orch, events, disconnect, reconnect };
}

async function drainPreprompt() {
  for (let i = 0; i < 30; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

async function prepromptBoundary(h: ReturnType<typeof offlineSchedule>, id: string) {
  for (let i = 0; i < 200; i++) {
    const attempt = h.store.turnAttempts.get(id);
    if (h.events.listenerCount("ready") || attempt && attempt.state !== "active") return;
    await delay(5);
  }
  throw new Error("the scheduled turn reached neither a bridge wait nor a terminal outcome");
}

describe("pre-prompt bridge reconnect on the scheduled execution paths", () => {
  it.each(["fresh", "stale"] as const)("delivers a scheduled turn on a retained session with %s activity", async activity => {
    const h = offlineSchedule("live", true);
    const updatedUtc = new Date(Date.now() - (activity === "stale" ? 60_000 : 0)).toISOString();
    h.store.upsert({ ...h.record, updatedUtc });
    const child = h.remoteSpawn();
    h.remoteSpawn.mockClear();
    const adopt = vi.fn(() => child);
    Object.assign(h.mux, { adopt });
    const sendCmd = h.mux.sendCmd.getMockImplementation()!;
    h.mux.sendCmd.mockImplementation((action, payload) => action === "listSlots"
      ? Promise.resolve({ health: [{
          slot: child.slot, alive: true,
          session: { agentId: h.record.agentId, acpSessionId: h.record.acpSessionId,
            threadId: h.record.channelRef, busy: false, updatedUtc },
        }] })
      : sendCmd(action, payload));
    await h.orch.loadPlugins();
    const manager = new ScheduledPromptManager({ store: h.store, logger: h.logger,
      resolveExecution: row => h.orch.scheduleExecution(row),
      onFire: (id, occurrence) => h.orch.runScheduledPrompt(id, occurrence) });
    const key = scheduledOccurrenceKey(h.row.id);
    try { await manager["fire"](h.row.id, key); }
    finally { manager.stop(); }

    expect(adopt).toHaveBeenCalledOnce();
    const attempt = h.store.turnAttempts.get(key.id);
    expect(attempt, JSON.stringify({
      error: attempt?.outcome?.error,
      submissions: attempt?.submissions?.map(({ phase, rpcInvokedUtc }) => ({ phase, rpcInvokedUtc })),
      prompts: h.calls.prompts.length,
    })).toMatchObject({
      state: "completed", deliveryDone: true, outcome: { status: "completed", output: "synthetic result" },
    });
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe("ok");
    expect(h.calls.prompts).toHaveLength(1);
    expect(h.calls.prompts[0].sessionId).toBe(h.record.acpSessionId);
    expect(h.remoteSpawn).not.toHaveBeenCalled();
    expect(h.calls.loads).toEqual([]);
  });

  it.each([true, false])("keeps only durable waits alive beyond the optional-analysis fallback (durable=%s)", async durable => {
    const h = offlineSchedule("live"); h.disconnect();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const id = "bridge-wait-split";
    if (durable) h.store.turnAttempts.admit({ id, target: h.row.channelRef, prompt: "pending work",
      session: "live", kind: "forward", location: REMOTE, createdUtc: new Date().toISOString() });
    let ended = false;
    const waiting = h.orch["waitForTurnHost"](id, REMOTE).then(
      () => { ended = true; return null; },
      error => { ended = true; return error; },
    );
    try {
      await drainPreprompt();
      expect(h.events.listenerCount("ready")).toBe(1);
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      if (durable) {
        await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
        expect(ended).toBe(false);
        expect(h.store.turnAttempts.get(id)?.state).toBe("pending");
        h.reconnect();
        expect(await waiting).toBeNull();
      } else {
        expect(await waiting).toMatchObject({ suspension: "defect",
          reason: `bridge "${REMOTE}" did not reconnect within 15 minutes` });
        expect(h.store.turnAttempts.get(id)).toBeNull();
      }
      expect(h.calls.prompts).toEqual([]);
      expect(h.events.listenerCount("ready")).toBe(0);
    } finally { h.reconnect(); await waiting; }
  });

  it.each((["ready", "tick"] as const).flatMap(trigger => [false, true].map(submitted => ({ trigger, submitted }))))
  ("recovers a legacy bridge suspension on $trigger (submitted=$submitted) without a new occurrence or replay", async ({ trigger, submitted }) => {
    const h = offlineSchedule("live", true);
    const row = h.store.getScheduled(h.row.id)!;
    const key = scheduledOccurrenceKey(row.id, "2026-10-22T19:50:00.000Z");
    const execution = h.orch.scheduleExecution(row);
    h.store.scheduledOccurrences.prepare(key, row, () => execution);
    const boot = h.orch["attemptBoot"];
    h.store.turnAttempts.registerOwner(boot);
    const attempt = h.store.turnAttempts.claim({ id: key.id, target: row.channelRef, prompt: row.promptText,
      session: "live", kind: "scheduled", createdUtc: key.scheduledFor!,
      agentId: execution.agentId, location: execution.location, model: execution.model, cwd: execution.cwd },
    execution.fingerprint, boot, "schedule");
    if (submitted) {
      h.store.turnAttempts.bind(attempt, h.record.acpSessionId);
      h.store.turnAttempts.startPrompt(attempt);
    }
    h.store.turnAttempts.markStalled(key.id, `bridge "${REMOTE}" did not reconnect within 15 minutes`);
    await h.orch.recoverWaitingTurns("another-host");
    expect(h.calls.prompts).toEqual([]);
    if (trigger === "ready") {
      await h.orch.recoverWaitingTurns(REMOTE);
      await h.orch["settleTrackedContinuations"]();
    } else {
      const manager = new ScheduledPromptManager({ store: h.store, logger: h.logger,
        resolveExecution: row => h.orch.scheduleExecution(row), onFire: (id, occurrence) => h.orch.runScheduledPrompt(id, occurrence) });
      try { await manager["fire"](row.id, scheduledOccurrenceKey(row.id, "2026-10-22T20:20:00.000Z")); }
      finally { manager.stop(); }
    }
    const recovered = h.store.turnAttempts.get(key.id)!;
    expect({ state: recovered.state, reason: recovered.stalledReason }).toEqual({ state: "completed", reason: null });
    expect(h.calls.prompts).toHaveLength(1);
    expect(h.calls.prompts[0].sessionId).toBe(h.record.acpSessionId);
    const text = h.calls.prompts[0].prompt[0].text;
    if (submitted) { expect(text).toMatch(/^continue\n/); expect(text).not.toContain(row.promptText); }
    else expect(text).toContain(row.promptText);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", deliveryDone: true });
    expect(h.store.scheduledOccurrences.pending()).toEqual([]);
    await h.orch.recoverWaitingTurns(REMOTE);
    await h.orch["settleTrackedContinuations"]();
    expect(h.calls.prompts).toHaveLength(1);
  });

  it.each([
    { mode: "live" as const, cached: true },
    { mode: "live" as const, cached: false },
    { mode: "isolated" as const, cached: false },
    { mode: "live" as const, cached: true, location: "local" },
  ])("waits before $mode submission (cached=$cached, location=$location), then delivers once on the same host", async ({ mode, cached, location }) => {
    const h = offlineSchedule(mode, cached, location);
    if (cached) await h.router.getOrStartRuntime(h.record);
    const spawns = h.remoteSpawn.mock.calls.length;
    const loads = h.calls.loads.length;
    h.disconnect();
    const key = scheduledOccurrenceKey(h.row.id);
    const turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await prepromptBoundary(h, key.id);
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "active", promptStarted: false });
      expect(h.calls.prompts).toEqual([]);
      expect(h.remoteSpawn).toHaveBeenCalledTimes(spawns);
      expect(h.mux.sendCmd.mock.calls.some(([action]) => action === "armRung1Recovery")).toBe(false);
      expect(JSON.stringify([...h.adapter.sendPanel.mock.calls, ...h.adapter.editPanel.mock.calls, ...h.adapter.sendMessage.mock.calls]))
        .toContain("Reconnecting to session");
      h.reconnect("another-host"); await drainPreprompt();
      expect(h.calls.prompts).toEqual([]);
      h.reconnect(); await turn;
      const recovered = h.store.turnAttempts.get(key.id)!;
      expect({ state: recovered.state, reason: recovered.stalledReason }).toEqual({ state: "completed", reason: null });
      expect(h.calls.prompts).toHaveLength(1);
      expect(h.calls.prompts[0].prompt[0].text).toContain(h.row.promptText);
      if (cached) {
        expect(h.remoteSpawn).toHaveBeenCalledTimes(spawns);
        expect(h.calls.loads).toHaveLength(loads);
        expect(h.calls.prompts[0].sessionId).toBe(h.record.acpSessionId);
      }
      expect(h.localSpawn).not.toHaveBeenCalled();
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", deliveryDone: true,
        outcome: { status: "completed", output: "synthetic result" } });
      expect(h.events.listenerCount("ready")).toBe(0);
    } finally { h.reconnect(); await turn; }
  });

  it.each(["live", "isolated"] as const)("keeps %s waiting beyond 15 minutes and submits once when the bridge returns", async mode => {
    const h = offlineSchedule(mode); h.disconnect();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const key = scheduledOccurrenceKey(h.row.id);
    const turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await prepromptBoundary(h, key.id); await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "active", promptStarted: false });
      expect(h.calls.prompts).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "active", promptStarted: false });
      expect(h.calls.prompts).toEqual([]);
      expect(h.events.listenerCount("ready")).toBe(1);
      h.reconnect(); await turn;
      const finished = h.store.turnAttempts.get(key.id)!;
      expect({ state: finished.state, reason: finished.stalledReason, error: finished.outcome?.error },
        JSON.stringify({ status: h.store.getScheduled(h.row.id)?.lastStatus, logs: h.logs }))
        .toEqual({ state: "completed", reason: null, error: undefined });
      expect(h.calls.prompts).toHaveLength(1);
      expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
      expect(h.events.listenerCount("ready")).toBe(0);
    } finally { h.reconnect(); await turn; }
  });

  it.each((["live", "isolated"] as const).flatMap(mode =>
    (["cancel", "shutdown"] as const).map(action => ({ mode, action }))))
  ("releases the $mode wait beyond 15 minutes on $action without submitting", async ({ mode, action }) => {
    const h = offlineSchedule(mode); h.disconnect();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const key = scheduledOccurrenceKey(h.row.id);
    const turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await prepromptBoundary(h, key.id);
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "active", promptStarted: false });
      if (action === "shutdown") h.orch.suspendForRestart();
      else if (mode === "live") await h.orch.cancelChannel({ platform: "discord", id: h.row.channelRef });
      else h.store.turnAttempts.cancel(key.id, "cancelled by operator");
      await turn;
      expect(h.calls.prompts).toEqual([]);
      expect(h.events.listenerCount("ready")).toBe(0);
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({
        state: action === "cancel" ? "cancelled" : "suspended", promptStarted: false });
    } finally { h.reconnect(); await turn; }
  });

  it.each(["live", "isolated"] as const)("refuses an unknown %s bridge location without waiting", async mode => {
    const h = offlineSchedule(mode, false, "unpaired-host"); h.disconnect();
    (h.orch as any).config.bridgePresets.clear();
    const key = scheduledOccurrenceKey(h.row.id);
    await h.orch.runScheduledPrompt(h.row.id, key);
    expect(h.calls.prompts).toEqual([]);
    expect(h.events.listenerCount("ready")).toBe(0);
    expect(JSON.stringify(h.store.turnAttempts.get(key.id))).toMatch(/Unknown bridge location.*unpaired-host/);
  });

  it("surfaces an agent-not-installed cause immediately, not as a reconnect wait", async () => {
    const h = offlineSchedule("isolated");
    const cause = "agent 'agy' is not installed on this host";
    h.mux.rpc.mockRejectedValue(new Error(cause));
    const key = scheduledOccurrenceKey(h.row.id);
    await h.orch.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed",
      outcome: { status: "failed", error: cause } });
    expect(h.calls.prompts).toEqual([]);
    expect(h.events.listenerCount("ready")).toBe(0);
  });
});

class AcquisitionSocket extends EventEmitter {
  readyState = 1;
  sent: any[] = [];
  onSend?: (frame: any) => void;
  send(raw: string) { const frame = JSON.parse(raw); this.sent.push(frame); this.onSend?.(frame); }
  ping() {}
  terminate() { this.close(); }
  close() { this.readyState = 3; this.emit("close"); }
  deliver(frame: object) { this.emit("message", Buffer.from(JSON.stringify(frame))); }
}

function configuringSchedule() {
  const h = offlineSchedule("isolated");
  const socket = new AcquisitionSocket();
  const mux = makeMux({ id: REMOTE, onDisconnect: () => h.disconnect() });
  mux.attach(socket as never);
  cleanups.push(() => socket.close());
  const applied: Array<{ slot: number; config: unknown }> = [];
  const client = { listSlots: vi.fn(async () => ({ slots: [], health: [] })) };
  const slots = new SupervisedSlots({ client: client as any, localCwd: h.cwd,
    copilotCmd: "/unused/synthetic", onFrame() {}, onStderr() {} });
  const causes: unknown[] = [];
  h.mux.rpc.mockImplementation(async (method, params, opts) => {
    try { return await mux.rpc(method, params, opts as any); }
    catch (error) { causes.push(error); throw error; }
  });
  let replyMode: "lost" | "refused" = "lost";
  let paused = false, configured!: () => void, release!: () => void;
  const configuration = new Promise<void>(resolve => { configured = resolve; });
  const reply = new Promise<void>(resolve => { release = resolve; });
  socket.onSend = frame => {
    if (frame.type !== "rpc") return;
    void dispatchBridgeRpc(frame.method, frame.params, frame.agentId, {
      adapters: new Map([["agy", h.profile]]), workspaceRoot: h.cwd, cwd: h.cwd,
      configureSlot(slot, config) {
        if (replyMode === "refused") throw new Error("synthetic configuration refused");
        slots.configure(slot, config); applied.push({ slot, config }); configured();
      },
    }).then(async () => { if (paused) await reply; socket.close(); }, error => socket.deliver({ type: "rpc_reply", id: frame.id,
      ok: false, error: error.message }));
  };
  return { ...h, socket, wireMux: mux, slots, client, applied, causes,
    refuse: () => { replyMode = "refused"; }, configuration,
    holdReply: () => { paused = true; }, releaseReply: release };
}

async function nativeConfiguringSchedule(appliedInitially = true, losses = 1) {
  const h = offlineSchedule("isolated", false, REMOTE, "copilot");
  h.store.upsertScheduled({ ...h.row, promptText: "continue synthetic scheduled startup" });
  const nativeRequests = path.join(h.cwd, "native-requests.ndjson");
  const server = new SessiondServer({ socketPath: path.join(h.cwd, "sessiond.sock"), statePath: path.join(h.cwd, "slots.json") });
  await server.start();
  const client = await SessiondClient.connect(path.join(h.cwd, "sessiond.sock"));
  const spawned = vi.spyOn(client, "spawn");
  const http = createServer(), wss = new WebSocketServer({ server: http });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;
  let peer: WebSocket | undefined;
  const peers: WebSocket[] = [], controllers: WebSocket[] = [];
  const frames: any[] = [], configurations: any[] = [], configured: any[] = [], input: any[] = [], causes: any[] = [], promptBindings: any[] = [];
  const wireMux = makeMux({ id: REMOTE, turnTimeoutSeconds: 15, onDisconnect: h.disconnect,
    onHello: () => h.reconnect() });
  const slots = new SupervisedSlots({ client, localCwd: h.cwd,
    copilotCmd: fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url)),
    adapterChildPath: fileURLToPath(new URL("./helpers/adapter-child-source.mjs", import.meta.url)),
    environment: { HOME: h.cwd, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      FAKE_AGENT_REQUESTS: nativeRequests, FAKE_AGENT_NEW_SESSION_ID: "scheduled-acp" },
    onFrame: frame => { frames.push(frame); if (peer?.readyState === WebSocket.OPEN) peer.send(JSON.stringify(frame)); },
    onStderr() {},
  });
  let refuseNext = false, holdNext = false;
  let heldReply: (() => void) | undefined;
  let controller: WebSocket | undefined;
  const accept = async (frame: any) => dispatchBridgeRpc(frame.method, frame.params, frame.agentId, {
    adapters: new Map([["copilot", h.profile]]), cwd: h.cwd, workspaceRoot: h.cwd,
    configureSlot(slot, config) { slots.configure(slot, config); configured.push({ slot, config }); },
  });
  const reconnectTransport = async (instanceId = "1187-same", durable = true) => {
    const incoming = once(wss, "connection");
    const next = new WebSocket(`ws://127.0.0.1:${port}`); next.on("error", () => {}); peers.push(next);
    const [accepted] = await incoming; controller = accepted; controllers.push(accepted);
    accepted.on("error", () => {}); wireMux.attach(accepted);
    peer = next;
    next.on("message", raw => { void (async () => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === "rpc") {
        configurations.push(frame);
        if (configurations.length <= losses) {
          if (appliedInitially || configurations.length > 1) await accept(frame);
          next.close(); return;
        }
        if (refuseNext) { next.send(JSON.stringify({ type: "rpc_reply", id: frame.id, ok: false, error: "synthetic configuration refused" })); return; }
        const result = await accept(frame);
        const reply = () => next.send(JSON.stringify({ type: "rpc_reply", id: frame.id, ok: true, result }));
        if (holdNext) heldReply = reply; else reply();
      } else if (frame.type === "data") {
        const messages = frame.data.trim().split("\n").map((line: string) => JSON.parse(line));
        input.push(...messages);
        if (messages.some((message: any) => message.method === "session/prompt")) {
          const active = h.store.turnAttempts.list("active");
          promptBindings.push(active.map(row => ({ acp: row.acpSessionId, started: row.promptStarted })));
        }
        await slots.writeInput(frame.slot, frame.data);
      } else if (frame.type === "kill") await slots.kill(frame.slot).catch(() => {});
      else if (frame.type === "cmd") {
        let payload: unknown;
        if (frame.action === "listSlots") payload = await slots.listSlots();
        else if (frame.action === "armRung1Recovery") payload = await slots.armRecovery(frame.payload.slot, frame.payload);
        else if (frame.action === "disarmRung1Recovery") payload = await slots.disarmRecovery(frame.payload.slot, frame.payload.submissionId);
        else if (frame.action === "replayOutput") {
          const replay = await slots.replay(frame.payload.slot, frame.payload.afterSeq);
          next.send(JSON.stringify({ type: "cmd_reply", cmdId: frame.cmdId, payload: replay.result })); replay.activate(); return;
        } else if (frame.action === "ackOutput") payload = await slots.ack(frame.payload.slot, frame.payload.throughSeq);
        else throw new Error(`unexpected test command ${frame.action}`);
        next.send(JSON.stringify({ type: "cmd_reply", cmdId: frame.cmdId, payload }));
      }
    })().catch(error => { if (next.readyState === WebSocket.OPEN) next.send(JSON.stringify({ type: "cmd_reply", error: String(error) })); }); });
    await once(next, "open");
    next.send(JSON.stringify({ type: "hello", instanceId, ...(durable ? { capabilities: { durableSlots: true } } : {}) }));
    await drainPreprompt();
  };
  let closeAtAllocation = false;
  h.remoteSpawn.mockImplementation(opts => {
    if (closeAtAllocation) { closeAtAllocation = false; controller!.close(); }
    const child = wireMux.spawn(opts); h.calls.children.push(child); return child;
  });
  h.mux.rpc.mockImplementation(async (method, params, opts) => {
    try { return await wireMux.rpc(method, params, opts as any); }
    catch (error) { causes.push(error); throw error; }
  });
  h.mux.releaseStdin.mockImplementation(slot => wireMux.releaseStdin(slot));
  h.mux.isPendingSpawn = (slot, child) => wireMux.isPendingSpawn(slot, child);
  Object.assign(h.mux, { connected: () => wireMux.connected() });
  h.mux.sendCmd.mockImplementation((action, payload) => wireMux.sendCmd(action, payload));
  cleanups.push(async () => {
    heldReply?.();
    for (const socket of [...peers, ...controllers]) socket.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => http.close(() => resolve()));
    client.close(); await server.close({ terminateChildren: true });
  });
  await reconnectTransport();
  return { ...h, wireMux, slots, client, spawned, frames, input, configurations, configured, causes,
    reconnectTransport, nativeRequests, promptBindings, closeOnAllocation: () => { closeAtAllocation = true; }, refuse: () => { refuseNext = true; },
    holdReply: () => { holdNext = true; }, reply: () => heldReply?.(),
    oldReply: () => peer?.send(JSON.stringify({ type: "rpc_reply", id: configurations[0].id, ok: true, result: { projectMcpInjection: true } })),
  };
}

describe("#1187 isolated scheduled configuration acknowledgement", () => {
  it.each([{ applied: true, losses: 1 }, { applied: false, losses: 1 }, { applied: true, losses: 2 }])
  ("reattaches the same native startup and delivers once (initialApplied=$applied, losses=$losses)", async ({ applied, losses }) => {
    const h = await nativeConfiguringSchedule(applied, losses);
    const key = scheduledOccurrenceKey(h.row.id), turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await prepromptBoundary(h, key.id); await drainPreprompt();
      expect(h.causes[0]).toMatchObject({ outcomeUnknown: true, message: "Remote bridge connection closed before the reply arrived." });
      expect(h.configurations).toHaveLength(1); expect(h.configured).toHaveLength(applied ? 1 : 0);
      expect(h.input).toEqual([]); expect(h.spawned).not.toHaveBeenCalled();
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "active", promptStarted: false, acpSessionId: null, deliveryDone: false });
      expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(false);
      for (let reconnect = 1; reconnect <= losses; reconnect++) {
        await h.reconnectTransport(applied ? "1187-same" : "1187-replaced", applied);
        if (reconnect < losses) {
          await prepromptBoundary(h, key.id); expect(h.input).toEqual([]); expect(h.spawned).not.toHaveBeenCalled();
        }
      }
      await turn;
      expect(h.configurations).toHaveLength(losses + 1);
      for (const configuration of h.configurations.slice(1)) {
        expect(configuration.params).toEqual(h.configurations[0].params);
        expect(configuration.id).not.toBe(h.configurations[0].id);
      }
      expect(h.remoteSpawn).toHaveBeenCalledTimes(1); expect(h.spawned).toHaveBeenCalledTimes(1);
      expect(h.input.filter(frame => frame.method === "initialize")).toHaveLength(1);
      expect(h.input.filter(frame => frame.method === "session/new")).toHaveLength(1);
      expect(h.input.filter(frame => frame.method === "session/prompt")).toHaveLength(1);
      expect(h.promptBindings).toEqual([[{ acp: "scheduled-acp", started: true }]]);
      const native = readFileSync(h.nativeRequests, "utf8").trim().split("\n").map(line => JSON.parse(line));
      for (const method of ["initialize", "session/new", "session/prompt"]) expect(native.filter(row => row.method === method)).toHaveLength(1);
      expect(new Set(native.map(row => row.pid)).size).toBe(1);
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", deliveryDone: true,
        acpSessionId: "scheduled-acp", outcome: { status: "completed", output: "resumed ok" } });
      expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
      expect(h.adapter.sendPanel.mock.calls.filter(([, panel]: any[]) => panel?.title === `⏰ ${h.row.name}`)).toHaveLength(1);
      expect(h.calls.children[0].remoteStartupCause).toBe(h.causes[0]);
      console.info("1187_NATIVE_RECOVERY", JSON.stringify({ applied, losses, nativePidCount: new Set(native.map(row => row.pid)).size,
        nativeMethods: native.map(row => row.method), slots: h.configurations.map(frame => frame.params.slot),
        initialOutcomeUnknown: h.causes[0].outcomeUnknown, spawns: h.spawned.mock.calls.length,
        methods: h.input.map(frame => frame.method), result: h.store.turnAttempts.get(key.id)?.outcome, deliveryDone: true }));
    } finally {
      h.store.turnAttempts.cancel(key.id, "synthetic test teardown");
      h.reconnect(); await turn;
    }
  }, 30_000);

  it("waits for an eligible reconnect when the actual socket enters CLOSING during allocation", async () => {
    const h = await nativeConfiguringSchedule(true, 0); h.closeOnAllocation();
    const wait = h.orch["waitForTurnHost"].bind(h.orch);
    let waits = 0;
    vi.spyOn(h.orch as any, "waitForTurnHost").mockImplementation(async (...args: any[]) => {
      // Stop a regression's microtask spin so the test can report its state.
      if (++waits > 5) throw new Error("synthetic observer stopped repeated retries on the same closing transport");
      return (wait as any)(...args);
    });
    const key = scheduledOccurrenceKey(h.row.id), turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await prepromptBoundary(h, key.id); await drainPreprompt();
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "active", promptStarted: false });
      expect(h.causes[0]).toMatchObject({ outcomeUnknown: false });
      expect(waits).toBeLessThanOrEqual(2); expect(h.configurations).toEqual([]); expect(h.spawned).not.toHaveBeenCalled();
      await h.reconnectTransport(); await turn;
      expect(h.configurations).toHaveLength(1); expect(h.spawned).toHaveBeenCalledTimes(1);
      expect(h.input.filter(frame => frame.method === "session/prompt")).toHaveLength(1);
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", deliveryDone: true,
        outcome: { status: "completed", output: "resumed ok" } });
    } finally { h.store.turnAttempts.cancel(key.id, "synthetic teardown"); h.reconnect(); await turn; }
  }, 30_000);

  it.each(["cancel", "supersede"] as const)("stops native configuration replay on %s during reconnect", async action => {
    const h = await nativeConfiguringSchedule();
    const key = scheduledOccurrenceKey(h.row.id), turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await prepromptBoundary(h, key.id); await drainPreprompt();
      const old = h.store.turnAttempts.get(key.id)!;
      expect(old).toMatchObject({ state: "active", promptStarted: false });
      if (action === "cancel") h.store.turnAttempts.cancel(key.id, "synthetic owner cancellation");
      else {
        h.store.turnAttempts.markStalled(key.id, "synthetic supersession");
        h.store.turnAttempts.claim(old.spec, old.identity, old.ownerBoot, "schedule");
      }
      await h.reconnectTransport(); await turn;
      expect(h.configurations).toHaveLength(1); expect(h.spawned).not.toHaveBeenCalled(); expect(h.input).toEqual([]);
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: action === "cancel" ? "cancelled" : "active",
        generation: action === "cancel" ? old.generation : old.generation + 1, promptStarted: false, acpSessionId: null });
      expect(h.adapter.sendPanel.mock.calls.some(([, panel]: any[]) => panel?.title === `⏰ ${h.row.name}`)).toBe(false);
    } finally { h.store.turnAttempts.cancel(key.id, "synthetic teardown"); h.reconnect(); await turn; }
  }, 30_000);

  it("keeps the existing reconnect wait beyond 15 minutes, then cancels without native startup", async () => {
    const h = await nativeConfiguringSchedule();
    const key = scheduledOccurrenceKey(h.row.id), turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await prepromptBoundary(h, key.id); await drainPreprompt();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "active", promptStarted: false });
      expect(h.input).toEqual([]); expect(h.configurations).toHaveLength(1);
      h.store.turnAttempts.cancel(key.id, "synthetic wait cancelled"); await turn;
      expect(h.store.turnAttempts.get(key.id)?.state).toBe("cancelled");
      expect(h.spawned).not.toHaveBeenCalled(); expect(h.input).toEqual([]);
    } finally { vi.useRealTimers(); h.store.turnAttempts.cancel(key.id, "synthetic teardown"); h.reconnect(); await turn; }
  }, 30_000);

  it("keeps a definitive configuration refusal terminal with its cause and no prompt", async () => {
    const h = configuringSchedule(); h.refuse();
    const key = scheduledOccurrenceKey(h.row.id);
    await h.orch.runScheduledPrompt(h.row.id, key);
    expect(h.causes[0]).not.toBeInstanceOf(BridgeUnreachableError);
    expect(h.causes[0]).toMatchObject({ message: "synthetic configuration refused" });
    expect(h.applied).toEqual([]);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", promptStarted: false,
      deliveryDone: true, outcome: { status: "failed", error: "synthetic configuration refused" } });
    expect(h.calls.initializes).toEqual([]); expect(h.calls.news).toEqual([]); expect(h.calls.prompts).toEqual([]);
    expect(h.socket.sent.filter(frame => frame.type === "rpc")).toHaveLength(1);
  });

  it.each(["cancel", "supersede"] as const)("does not submit after %s while the configuration reply is outstanding", async action => {
    const h = configuringSchedule(); h.holdReply();
    const key = scheduledOccurrenceKey(h.row.id);
    const turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await h.configuration;
      const old = h.store.turnAttempts.get(key.id)!;
      expect(old).toMatchObject({ state: "active", promptStarted: false, acpSessionId: null });
      expect(h.calls.initializes).toEqual([]); expect(h.calls.prompts).toEqual([]);
      if (action === "cancel") expect(h.store.turnAttempts.cancel(key.id, "synthetic operator cancellation")).toBe(true);
      else {
        h.store.turnAttempts.markStalled(key.id, "synthetic newer acquisition");
        const next = h.store.turnAttempts.claim(old.spec, old.identity, old.ownerBoot, "schedule");
        expect(next.generation).toBe(old.generation + 1);
      }
      h.releaseReply(); await turn; h.reconnect(); await drainPreprompt();
      const current = h.store.turnAttempts.get(key.id)!;
      console.info("1187_OWNERSHIP_RECEIPT", JSON.stringify({ action, oldGeneration: old.generation,
        generation: current.generation, state: current.state, promptCalls: h.calls.prompts.length,
        initializeCalls: h.calls.initializes.length, outcomeUnknown: (h.causes[0] as BridgeUnreachableError).outcomeUnknown }));
      expect(current).toMatchObject({ state: action === "cancel" ? "cancelled" : "active",
        generation: old.generation + (action === "supersede" ? 1 : 0), promptStarted: false, acpSessionId: null });
      expect(h.calls.initializes).toEqual([]); expect(h.calls.news).toEqual([]); expect(h.calls.prompts).toEqual([]);
      expect(h.causes[0]).toMatchObject({ outcomeUnknown: true });
      expect(h.socket.sent.filter(frame => frame.type === "rpc")).toHaveLength(1);
    } finally { h.releaseReply(); h.reconnect(); await turn; }
  });

  it("cannot distinguish accepted unstarted, foreign, and absent configurations through existing inventory", async () => {
    const h = configuringSchedule();
    const dispatch = (model: string) => dispatchBridgeRpc("spawn", { slot: 1187, agentId: "agy", cwd: h.cwd,
      model, mcpServers: [], threadIdentity: { threadId: "synthetic-thread", channelId: "synthetic-channel", agentId: "agy" } }, "agy", {
      adapters: new Map([["agy", h.profile]]), workspaceRoot: h.cwd, cwd: h.cwd,
      configureSlot: (slot, config) => h.slots.configure(slot, config),
    });
    const absent = await h.slots.listSlots();
    const ownAck = await dispatch(MODEL);
    const accepted = await h.slots.listSlots();
    const foreignAck = await dispatch("foreign-synthetic-model");
    const foreign = await h.slots.listSlots();
    expect(ownAck).toMatchObject({ ok: true, slot: 1187 });
    expect(foreignAck).toMatchObject({ ok: true, slot: 1187 });
    expect(accepted).toEqual(absent); expect(foreign).toEqual(absent);
    expect(absent).toEqual({ slots: [], health: [] });
    // Inventory is public; this internal read establishes why it is inconclusive.
    const retained = (h.slots as unknown as { configs: Map<number, { model: string }> }).configs.get(1187);
    expect(retained?.model).toBe("foreign-synthetic-model");
    console.info("1187_CONTRACT_RECEIPT", JSON.stringify({ absent, accepted, foreign,
      ownAck, foreignAck, retainedModel: retained?.model, promptCalls: h.calls.prompts.length }));
    expect(h.calls.prompts).toEqual([]);
  });
});

describe("#487 production remote construction paths", () => {
  const failAfterText = () => { throw new RequestError(-32603, "Internal error: native AGY exited_early", { code: "exited_early" }); };
  const failingEpisode = (h: ReturnType<typeof setup>) => {
    h.afterText.mockImplementationOnce(failAfterText);
    // One partial answer, then failed continuations without fresh progress.
    h.onPrompt.mockImplementation(async () => { if (h.calls.prompts.length > 1) failAfterText(); });
  };

  it("consults the live bridge before scheduled occurrence recovery and only then cleans up", async () => {
    const h = setup(); failingEpisode(h);
    await h.make().runScheduledPrompt(h.row.id);
    expect(h.calls.prompts).toHaveLength(8);
    expect(h.calls.prompts.every(prompt => prompt.sessionId === "scheduled-acp")).toBe(true);
    expect(h.calls.prompts.slice(1).every(prompt => prompt.prompt[0].text.startsWith("continue\n"))).toBe(true);
    expect(h.mux.sendCmd.mock.calls).toEqual(Array.from({ length: 8 }, () => ["listSlots", {}]));
    expect(h.logs).toContainEqual(expect.objectContaining({ msg: "bridge slot health consulted before exit classification", slot: 0, alive: true }));
    expect(h.logs).toContainEqual(expect.objectContaining({ msg: "adapter error classified", errorKind: "protocol_error" }));
    expect(h.logs).not.toContainEqual(expect.objectContaining({ msg: "adapter error classified", errorKind: "agent_exit" }));
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toContain("native AGY exited_early");
    expect(h.calls.children[0].killed).toBe(true); // Cleanup is a consequence, not evidence of death.
    expect(h.localSpawn).not.toHaveBeenCalled();
  });

  it("pins the real router runtime's health query to its spawning mux", async () => {
    const h = setup(); failingEpisode(h);
    const muxForLocation = vi.fn(() => h.mux);
    const router = new SessionRouter({ logger: h.logger, store: h.store, profiles: [h.profile],
      modelCatalog: fixtureModelCatalog([h.profile]), defaultAgentId: "agy", defaultModel: MODEL,
      threadPresets: new Map([["author", { location: REMOTE }]]), defaultCwd: h.cwd,
      seamMcp: { registry: new SeamTokenRegistry(), getPort: () => undefined, isBridgeSession: () => true, muxForLocation } });
    try {
      const runtime = await router.getOrStartRuntime(h.record);
      // A later binding change must not ask a different host about this slot.
      const other = { ...h.mux, sendCmd: vi.fn(async () => ({ health: [{ slot: 0, alive: false }] })) };
      muxForLocation.mockReturnValue(other);
      const error = await runtime.prompt("fixture", undefined, { recoveryScope: "ephemeral" }).catch(error => error);
      expect(readErrorClassification(error)?.errorKind).toBe("protocol_error");
      expect(h.mux.sendCmd.mock.calls).toEqual(Array.from({ length: 8 }, () => ["listSlots", {}]));
      expect(other.sendCmd).not.toHaveBeenCalled();
      expect(h.calls.children[0].killed).toBe(false);
    } finally { await router.disposeAll(); }
  });

  it("surfaces a bridge-proven host OOM through the real scheduled turn state without replaying", async () => {
    const h = setup();
    h.onPrompt.mockImplementation(async () => {
      const child = h.calls.children[0];
      child.remoteExit = {
        bridgeId: "remote-a",
        hostOom: { kind: "host_oom", killedPid: 221249, observedAt: 1_790_033_574_259, scope: "global" },
      };
      child.exitCode = 1;
      child.emit("exit", 1, null);
      // Ensure the runtime's death rejection wins the ACP response race.
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await h.make().runScheduledPrompt(h.row.id);
    expect(h.calls.prompts).toHaveLength(1);
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toContain("memory exhaustion on host 'remote-a'");
    expect(h.logs).toContainEqual(expect.objectContaining({
      msg: "adapter error classified",
      errorKind: "host_oom",
    }));
    expect(h.logs).toContainEqual(expect.objectContaining({
      msg: "turn recovery resolved",
      resolution: expect.objectContaining({
        errorKind: "host_oom",
        transience: "transient",
        startRung: 3,
      }),
    }));
  });

  it("names a code-only remote supervisor exit without inventing a SIGKILL cause", async () => {
    const h = setup();
    h.onPrompt.mockImplementation(async () => {
      const child = h.calls.children[0];
      child.remoteExit = { bridgeId: "remote-a" };
      child.killed = true;
      child.exitCode = 1;
      child.emit("exit", 1, null);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await h.make().runScheduledPrompt(h.row.id);
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toContain(
      "remote agent supervisor exited mid-turn on host 'remote-a' (code=1, signal=null)"
    );
    expect(h.store.getScheduled(h.row.id)?.lastStatus).not.toContain("memory exhaustion");
    expect(h.logs).toContainEqual(expect.objectContaining({
      msg: "adapter error classified",
      errorKind: "agent_exit",
    }));
  });
});

function configuringOwnerSchedule() {
  const h = offlineSchedule("isolated");
  const socket = new AcquisitionSocket();
  const mux = makeMux({ id: REMOTE, onDisconnect: () => h.disconnect() });
  mux.attach(socket as never);
  cleanups.push(() => socket.close());
  const applied: Array<{ slot: number; config: unknown }> = [];
  const client = { listSlots: vi.fn(async () => ({ slots: [], health: [] })) };
  const slots = new SupervisedSlots({ client: client as any, localCwd: h.cwd,
    copilotCmd: "/unused/synthetic", onFrame() {}, onStderr() {} });
  const causes: unknown[] = [];
  const subsequentRpc = h.mux.rpc.getMockImplementation()!;
  let firstConfiguration = true;
  h.mux.rpc.mockImplementation(async (method, params, opts) => {
    if (!firstConfiguration) return subsequentRpc(method, params, opts);
    firstConfiguration = false;
    try { return await mux.rpc(method, params, opts as any); }
    catch (error) { causes.push(error); throw error; }
  });
  let paused = false, configured!: () => void, release!: () => void;
  const configuration = new Promise<void>(resolve => { configured = resolve; });
  const reply = new Promise<void>(resolve => { release = resolve; });
  socket.onSend = frame => {
    if (frame.type !== "rpc") return;
    void dispatchBridgeRpc(frame.method, frame.params, frame.agentId, {
      adapters: new Map([["agy", h.profile]]), workspaceRoot: h.cwd, cwd: h.cwd,
      configureSlot(slot, config) {
        slots.configure(slot, config); applied.push({ slot, config }); configured();
      },
    }).then(async () => { if (paused) await reply; socket.close(); }, error => socket.deliver({ type: "rpc_reply", id: frame.id,
      ok: false, error: error.message }));
  };
  return { ...h, socket, wireMux: mux, slots, client, applied, causes,
    configuration,
    holdReply: () => { paused = true; }, releaseReply: release };
}

function scheduledGate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe("scheduled ownership across parent resolution", () => {
  function missingParent() {
    const h = offlineSchedule("isolated");
    h.store.upsert({ ...h.record, parentRef: null });
    h.store.deleteScheduled(h.row.id);
    h.store.upsertScheduled({ ...h.row, parentRef: null });
    expect(h.store.get(h.record.id)?.parentRef).toBeNull();
    expect(h.store.getScheduled(h.row.id)?.parentRef).toBeNull();
    const entered = [scheduledGate(), scheduledGate()];
    const finish = [scheduledGate(), scheduledGate()];
    let lookups = 0;
    const resolveChannel = vi.fn(async (channel: any) => {
      if (channel.id !== h.record.channelRef) return channel;
      const index = lookups++;
      if (index < entered.length) { entered[index]!.release(); await finish[index]!.promise; }
      return { ...channel, parentId: "parent" };
    });
    Object.assign(h.adapter, { resolveChannel });
    const counts = () => ({ allocations: h.remoteSpawn.mock.calls.length,
      configurationRpcs: h.mux.rpc.mock.calls.filter(([method]) => method === "spawn").length,
      initializes: h.calls.initializes.length, sessions: h.calls.news.length, prompts: h.calls.prompts.length,
      resultPanels: h.adapter.sendPanel.mock.calls.filter(([, panel]: any[]) => panel?.title === `⏰ ${h.row.name}`).length });
    const release = () => { for (const gate of finish) gate.release(); };
    return { ...h, entered, finish, counts, release, resolveChannel };
  }

  it("stops the original claim after parent lookup while its same-boot successor delivers once", async () => {
    const h = missingParent();
    const key = scheduledOccurrenceKey(h.row.id);
    const original = h.orch.runScheduledPrompt(h.row.id, key);
    let replacement: Promise<void> | undefined;
    try {
      await h.entered[0]!.promise;
      const old = h.store.turnAttempts.get(key.id)!;
      expect(old).toMatchObject({ state: "active", generation: 1, promptStarted: false, acpSessionId: null });
      expect(h.counts()).toEqual({ allocations: 0, configurationRpcs: 0, initializes: 0, sessions: 0, prompts: 0, resultPanels: 0 });
      h.store.turnAttempts.markStalled(key.id, "synthetic parent lookup supersession");
      replacement = h.orch.runScheduledPrompt(h.row.id, key);
      await h.entered[1]!.promise;
      const successor = h.store.turnAttempts.get(key.id)!;
      expect(successor).toMatchObject({ state: "active", generation: old.generation + 1,
        ownerBoot: old.ownerBoot, promptStarted: false, acpSessionId: null });
      const before = h.counts();
      const scheduleStatus = h.store.getScheduled(h.row.id)?.lastStatus;
      const occurrenceBefore = h.store.scheduledOccurrences.get(key.id);
      h.finish[0]!.release(); await original;
      const stale = h.counts();
      const afterOld = h.store.turnAttempts.get(key.id)!;
      const occurrenceAfterOld = h.store.scheduledOccurrences.get(key.id);
      const settledAfterOld = occurrenceAfterOld?.settled;
      const statusAfterOld = h.store.getScheduled(h.row.id)?.lastStatus;
      h.finish[1]!.release(); await replacement;
      const complete = h.store.turnAttempts.get(key.id)!;
      console.info("1190_PARENT_OWNERSHIP", JSON.stringify({
        before, stale, originalGeneration: old.generation, successorGeneration: successor.generation,
        successorUnchangedAfterOld: JSON.stringify(afterOld) === JSON.stringify(successor),
        occurrenceUnchangedAfterOld: JSON.stringify(occurrenceAfterOld) === JSON.stringify(occurrenceBefore),
        scheduleStatusUnchangedAfterOld: statusAfterOld === scheduleStatus,
        settledAfterOld, final: h.counts(), outcome: complete.outcome,
        state: complete.state, generation: complete.generation, acp: complete.acpSessionId,
        deliveryDone: complete.deliveryDone, settled: h.store.scheduledOccurrences.get(key.id)?.settled,
      }));
      expect(stale).toEqual(before);
      expect(afterOld).toEqual(successor);
      expect(occurrenceAfterOld).toEqual(occurrenceBefore);
      expect(statusAfterOld).toBe(scheduleStatus);
      expect(settledAfterOld).toBe(false);
      expect(complete).toMatchObject({ state: "completed", generation: successor.generation,
        deliveryDone: true, acpSessionId: "scheduled-acp", outcome: { status: "completed", output: "synthetic result" } });
      expect(h.counts()).toEqual({ allocations: 1, configurationRpcs: 1, initializes: 1, sessions: 1, prompts: 1, resultPanels: 1 });
      expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
    } finally { h.release(); h.reconnect(); await Promise.allSettled([original, ...(replacement ? [replacement] : [])]); }
  });

  it.each(["cancel", "shutdown"] as const)("keeps %s terminal before startup when parent resolution resumes", async action => {
    const h = missingParent();
    const key = scheduledOccurrenceKey(h.row.id), turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await h.entered[0]!.promise;
      const old = h.store.turnAttempts.get(key.id)!;
      if (action === "cancel") h.store.turnAttempts.cancel(key.id, "synthetic parent lookup cancellation");
      else h.orch.suspendForRestart();
      h.finish[0]!.release(); await turn;
      expect(h.counts()).toEqual({ allocations: 0, configurationRpcs: 0, initializes: 0, sessions: 0, prompts: 0, resultPanels: 0 });
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ generation: old.generation, ownerBoot: old.ownerBoot,
        state: action === "cancel" ? "cancelled" : "suspended", promptStarted: false, acpSessionId: null });
    } finally { h.release(); h.reconnect(); await turn; }
  });

  it("lets the original current claim finish once after resolving its missing parent", async () => {
    const h = missingParent();
    const key = scheduledOccurrenceKey(h.row.id), turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await h.entered[0]!.promise; h.finish[0]!.release(); await turn;
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ generation: 1, state: "completed", deliveryDone: true,
        outcome: { status: "completed", output: "synthetic result" } });
      expect(h.counts()).toEqual({ allocations: 1, configurationRpcs: 1, initializes: 1, sessions: 1, prompts: 1, resultPanels: 1 });
    } finally { h.release(); h.reconnect(); await turn; }
  });
});

describe("same-boot scheduled generation ownership", () => {
  it.each(["active", "delivering"] as const)("keeps the newer %s owner intact when old configuration fails late", async phase => {
    const h = configuringOwnerSchedule(); h.holdReply();
    await h.orch.loadPlugins();
    const reached = scheduledGate(), finish = scheduledGate();
    if (phase === "active") h.onPrompt.mockImplementation(async () => { reached.release(); await finish.promise; });
    else h.adapter.sendPanel.mockImplementation(async (channel, panel: any) => {
      if (panel?.title === `⏰ ${h.row.name}`) { reached.release(); await finish.promise; }
      return { channel, id: "panel" };
    });
    const key = scheduledOccurrenceKey(h.row.id);
    const oldRun = h.orch.runScheduledPrompt(h.row.id, key);
    let replacement: Promise<void> | undefined;
    try {
      await h.configuration;
      const old = h.store.turnAttempts.get(key.id)!;
      expect(old).toMatchObject({ state: "active", promptStarted: false, acpSessionId: null });
      expect(h.calls.initializes).toEqual([]); expect(h.calls.prompts).toEqual([]);
      h.store.turnAttempts.markStalled(key.id, "synthetic newer acquisition");
      replacement = h.orch.runScheduledPrompt(h.row.id, key);
      await reached.promise;
      const newer = h.store.turnAttempts.get(key.id)!;
      expect(newer).toMatchObject({ generation: old.generation + 1, ownerBoot: old.ownerBoot,
        state: phase === "active" ? "active" : "completed", promptStarted: true, deliveryDone: false });
      const status = h.store.getScheduled(h.row.id)!.lastStatus;
      const panelCount = h.adapter.sendPanel.mock.calls.length;
      const messageCount = h.adapter.sendMessage.mock.calls.length;
      expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(false);
      h.releaseReply(); await oldRun; h.reconnect(); await drainPreprompt();
      const current = h.store.turnAttempts.get(key.id)!;
      console.info("1188_LATE_OWNER_RECEIPT", JSON.stringify({ phase, oldGeneration: old.generation,
        generation: current.generation, state: current.state, settled: h.store.scheduledOccurrences.get(key.id)?.settled,
        deliveryDone: current.deliveryDone, promptCalls: h.calls.prompts.length }));
      expect(current).toEqual(newer);
      expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(false);
      expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe(status);
      expect(h.adapter.sendPanel.mock.calls).toHaveLength(panelCount);
      expect(h.adapter.sendMessage.mock.calls).toHaveLength(messageCount);
      expect(h.causes[0]).toMatchObject({ outcomeUnknown: true });
      finish.release(); await replacement;
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ generation: newer.generation,
        state: "completed", deliveryDone: true, outcome: { status: "completed", output: "synthetic result" } });
      expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
      expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe("ok");
      expect(h.calls.initializes).toHaveLength(1); expect(h.calls.news).toHaveLength(1);
      expect(h.calls.prompts).toHaveLength(1);
      expect(h.adapter.sendPanel.mock.calls.filter(([, panel]: any[]) => panel?.title === `⏰ ${h.row.name}`)).toHaveLength(1);
      expect(h.adapter.sendPanel.mock.calls.some(([, panel]: any[]) => panel?.title?.endsWith("— failed"))).toBe(false);
    } finally {
      h.releaseReply(); h.reconnect(); finish.release();
      await Promise.allSettled([oldRun, ...(replacement ? [replacement] : [])]);
    }
  });

  it("keeps current-owner cancellation terminal when configuration fails late", async () => {
    const h = configuringOwnerSchedule(); h.holdReply();
    await h.orch.loadPlugins();
    const key = scheduledOccurrenceKey(h.row.id), turn = h.orch.runScheduledPrompt(h.row.id, key);
    try {
      await h.configuration;
      const before = h.store.turnAttempts.get(key.id)!;
      expect(h.store.turnAttempts.cancel(key.id, "synthetic operator cancellation")).toBe(true);
      const cancelled = h.store.turnAttempts.get(key.id)!;
      h.releaseReply(); await turn; h.reconnect(); await drainPreprompt();
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ generation: before.generation,
        state: "cancelled", promptStarted: false, acpSessionId: null, deliveryDone: false });
      expect(h.store.turnAttempts.get(key.id)).toEqual(cancelled);
      expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
      expect(h.calls.initializes).toEqual([]); expect(h.calls.prompts).toEqual([]);
      expect(h.adapter.sendPanel.mock.calls.some(([, panel]: any[]) => panel?.title?.endsWith("— failed"))).toBe(false);
    } finally { h.releaseReply(); h.reconnect(); await turn; }
  });
});

describe("#466 scheduled execution boundary", () => {
  it("runs the issue reproduction through the real isolated job and injectTurn", async () => {
    const h = setup();
    h.localSpawn.mockImplementation(() => { throw new Error("synthetic local spawn reached"); });
    const key = scheduledOccurrenceKey(h.row.id);
    const orch = h.make();
    const occurrence = h.store.scheduledOccurrences.prepare(key, h.row, row => orch.scheduleExecution(row))!;
    // The owned snapshot, not a later mutable thread binding, determines launch.
    const described = h.router.describeConfig();
    vi.spyOn(h.router, "describeConfig").mockReturnValue({ ...described, location: { value: "local" } });
    h.store.turnAttempts.registerOwner("repro");
    const attempt = h.store.turnAttempts.claim({ id: key.id, target: "author", prompt: h.row.promptText,
      session: "isolated", kind: "scheduled", createdUtc: h.row.createdUtc }, occurrence.execution!.fingerprint, "repro", "schedule");
    const result = await (orch as any).runIsolatedScheduledJob({ profile: h.profile, record: h.record, cwd: h.cwd,
      model: MODEL, effort: "high", channel: { platform: "discord", id: "output" }, promptText: h.row.promptText,
      owned: { occurrence, attempt } });
    expect({ result, localSpawns: h.localSpawn.mock.calls.length, remoteSpawns: h.remoteSpawn.mock.calls.length })
      .toMatchObject({ result: { text: "synthetic result", stopReason: "end_turn" }, localSpawns: 0, remoteSpawns: 1 });
  });

  it("routes an ordinary durable occurrence remotely with exact inputs, host MCP, output and cleanup", async () => {
    const h = setup(), orch = h.make();
    const manager = new ScheduledPromptManager({ store: h.store, logger: silent,
      resolveExecution: row => orch.scheduleExecution(row), onFire: (id, key) => orch.runScheduledPrompt(id, key) });
    try { await manager.runNow(h.row.id); } finally { manager.stop(); }
    expect(h.localSpawn).not.toHaveBeenCalled();
    expect(h.remoteSpawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ holdStdinUntilReady: true }));
    expect(h.mux.rpc).toHaveBeenCalledExactlyOnceWith("spawn", {
      slot: 0, agentId: "agy", model: MODEL, effort: "high", cwd: h.cwd,
      threadIdentity: { threadId: "author", channelId: "parent", agentId: `agy@${REMOTE}` },
      mcpServers: [h.globalMcp, h.remoteSeam],
      rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY,
    }, { agentId: "agy" });
    expect(h.hub.get).toHaveBeenCalledWith(REMOTE);
    expect(h.hub.markSessionBridge).toHaveBeenCalledWith(h.record.id, REMOTE);
    // The run's Seam tools authenticate as the run, not as the thread.
    expect(h.hub.mcpServersForBridgeSpawn).toHaveBeenCalledExactlyOnceWith(
      `scheduled-run:${h.store.turnAttempts.list("completed")[0]!.id}`, REMOTE);
    expect(h.router.reuseMcpServers).toHaveBeenCalledExactlyOnceWith(h.record.id);
    expect(h.calls.news).toEqual([expect.objectContaining({ cwd: h.cwd, mcpServers: [h.globalMcp, h.remoteSeam] })]);
    expect(h.calls.configs).toEqual([]); // The advertised model is already exact.
    expect(h.calls.prompts).toHaveLength(1);
    expect(h.calls.prompts[0].prompt).toEqual([{ type: "text", text: withHarnessPreamble(h.row.promptText, RIDERS) }]);
    const submitted = h.calls.prompts[0].prompt[0].text as string;
    expect(submitted.indexOf(RIDERS[0]!)).toBeLessThan(submitted.indexOf(RIDERS[1]!));
    expect(h.adapter.sendPanel).toHaveBeenLastCalledWith(expect.objectContaining({ id: "output" }),
      expect.objectContaining({ description: "synthetic result", fields: expect.arrayContaining([{ name: "Host", value: `\`${REMOTE}\``, inline: true }]) }), expect.anything());
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("live-session-untouched");
    const attempt = h.store.turnAttempts.list("completed")[0]!;
    expect(attempt).toMatchObject({ source: "schedule", promptStarted: true, acpSessionId: "scheduled-acp", deliveryDone: true });
    expect(h.store.scheduledOccurrences.get(attempt.id)).toMatchObject({ settled: true, execution: { location: REMOTE } });
    expect(h.calls.children.every(child => child.killed)).toBe(true);
    expect(h.localDelete).not.toHaveBeenCalled();
    expect(h.hub.rpc).toHaveBeenCalledExactlyOnceWith(REMOTE, "deleteSession", { cwd: h.cwd, sessionId: "scheduled-acp" }, "agy");
  });

  it("routes a local isolated schedule through the local bridge", async () => {
    const h = setup("local");
    await h.make().runScheduledPrompt(h.row.id);
    expect(h.localSpawn).not.toHaveBeenCalled();
    expect(h.remoteSpawn).toHaveBeenCalledTimes(1);
    expect(h.localDelete).not.toHaveBeenCalled();
    expect(h.hub.rpc).toHaveBeenCalledWith("local", "deleteSession", {
      cwd: h.cwd,
      sessionId: "scheduled-acp",
    }, "agy");
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe("ok");
  });

  it("preserves explicit schedule model/cwd overrides and inherited effort at the remote boundary", async () => {
    const h = setup();
    const cwd = "/remote-only/explicit-schedule-workspace";
    h.store.upsertScheduled({ ...h.row, model: OVERRIDE_MODEL, cwd });
    await h.make().runScheduledPrompt(h.row.id);
    expect(h.mux.rpc).toHaveBeenCalledWith("spawn", expect.objectContaining({ model: OVERRIDE_MODEL, effort: "high", cwd }), { agentId: "agy" });
    expect(h.calls.news[0]).toMatchObject({ cwd });
    expect(h.calls.configs).toContainEqual(expect.objectContaining({ configId: "model", value: OVERRIDE_MODEL }));
    expect(h.hub.rpc).toHaveBeenCalledWith(REMOTE, "deleteSession", { cwd, sessionId: "scheduled-acp" }, "agy");
    expect(h.localSpawn).not.toHaveBeenCalled();
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe("ok");
  });

  it.each(["no-connection", "no-hub", "spawn-rpc"])("reports %s honestly without local fallback, while local work remains usable", async failure => {
    const h = setup(), orch = h.make();
    if (failure === "no-connection") h.hub.get.mockReturnValue(undefined as any);
    if (failure === "no-hub") (orch as any).bridgeHub = undefined;
    if (failure === "spawn-rpc") h.mux.rpc.mockRejectedValue(new Error(`bridge "${REMOTE}" lost transport during spawn`));
    await orch.runScheduledPrompt(h.row.id);
    expect(h.localSpawn).not.toHaveBeenCalled();
    expect(h.calls.prompts).toEqual([]);
    const reason = failure === "spawn-rpc" ? `bridge "${REMOTE}" lost transport during spawn` : `bridge "${REMOTE}" is not connected`;
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe(`error: ${reason}`);
    expect(h.store.turnAttempts.list("completed")[0]?.outcome).toMatchObject({ status: "failed", error: reason });
    expect(h.adapter.sendPanel).toHaveBeenLastCalledWith(expect.objectContaining({ id: "output" }),
      expect.objectContaining({ description: `❌ ${reason}`, fields: expect.arrayContaining([{ name: "Host", value: `\`${REMOTE}\``, inline: true }]) }), expect.anything());
    expect(h.calls.children.every(child => child.killed)).toBe(true);
    const local = setup("local"); await local.make().runScheduledPrompt(local.row.id);
    expect(local.localSpawn).not.toHaveBeenCalled();
    expect(local.remoteSpawn).toHaveBeenCalledTimes(1);
    expect(local.store.getScheduled(local.row.id)?.lastStatus).toBe("ok");
  });

  it("recovers the same remote occurrence and recorded session with continue, never replacement work", async () => {
    const h = setup(); simulateRetiredOwnerProcess();
    const first = h.make(), key = scheduledOccurrenceKey(h.row.id);
    h.onPrompt.mockImplementationOnce(async () => {
      first.suspendForRestart();
      const child = h.calls.children[0];
      child.killed = true;
      child.exitCode = 1;
      child.emit("exit", 1, null);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    await first.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "suspended", acpSessionId: "scheduled-acp", promptStarted: true });
    expect(h.hub.rpc).not.toHaveBeenCalled();
    expect(h.calls.children[0].killed).toBe(true);
    await h.make().runScheduledPrompt(h.row.id, key);
    expect(h.localSpawn).not.toHaveBeenCalled();
    expect(h.remoteSpawn).toHaveBeenCalledTimes(2);
    expect(h.calls.news).toHaveLength(1);
    expect(h.calls.loads).toEqual([expect.objectContaining({ sessionId: "scheduled-acp", cwd: h.cwd })]);
    const sent = h.calls.prompts.map(p => p.prompt[0].text as string);
    expect(sent[0]).toBe(withHarnessPreamble(h.row.promptText, RIDERS));
    expect(sent[0]!.indexOf(RIDERS[0]!)).toBeLessThan(sent[0]!.indexOf(RIDERS[1]!));
    expect(sent[1]?.startsWith("continue\n")).toBe(true);
    expect(sent[1]).toContain("The process restarted while the turn was in flight.");
    expect(sent[1]).toContain(`The session runs on ${REMOTE}. This resume does not include that host's git state.`);
    expect(sent[1]).not.toContain("ORIGINAL SCHEDULE");
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", generation: 2, deliveryDone: true });
    expect(h.store.scheduledOccurrences.get(key.id)).toMatchObject({ settled: true, execution: { location: REMOTE } });
    expect(h.hub.rpc).toHaveBeenCalledTimes(1);
  });
});


describe("settled scheduled outcome reporting", () => {
  const cause = "Invalid params: SYNTHETIC request rejected; credential [redacted]";

  async function runNow(h: ReturnType<typeof offlineSchedule>) {
    await h.orch.loadPlugins();
    const manager = new ScheduledPromptManager({ store: h.store, logger: h.logger,
      resolveExecution: row => h.orch.scheduleExecution(row),
      onFire: (id, key) => h.orch.runScheduledPrompt(id, key) });
    cleanups.push(() => manager.stop());
    const ui = new ScheduleUi(scheduleUiPorts({ store: h.store, logger: h.logger, router: h.router,
      modelCatalog: fixtureModelCatalog([h.profile]), config: { REPOS_ROOT: h.cwd } as any,
      manager: () => manager, runNow: id => h.orch.runScheduledPrompt(id) },
      () => { throw new Error("unused slash"); }, () => { throw new Error("unused component wrapper"); }));
    const followUp = vi.fn(async (_view: any) => {}), editReply = vi.fn(async (_view: any) => {});
    await ui.handleListClick({ channelRef: { platform: "discord", id: "author" },
      messageButtons: [], messageId: "list", customId: `sl:run:${h.row.id}`,
      mutationRefusal: () => undefined, followUp, editReply } as any);
    return { followUp, editReply };
  }

  it.each(["live", "isolated"] as const)("Run now reports the settled %s failure and safe cause without another submission", async mode => {
    const h = offlineSchedule(mode, true);
    h.onPrompt.mockRejectedValue(new RequestError(-32602, cause));
    const ui = await runNow(h);
    const done = h.store.turnAttempts.list("completed")[0]!;
    expect(done).toMatchObject({ state: "completed", deliveryDone: true,
      outcome: { status: "failed", error: cause } });
    expect(done.submissions).toHaveLength(1);
    expect(h.store.scheduledOccurrences.get(done.id)?.settled).toBe(true);
    expect(h.calls.prompts).toHaveLength(1);
    const visible = JSON.stringify([h.adapter.sendPanel.mock.calls, h.adapter.editPanel.mock.calls, h.adapter.sendMessage.mock.calls]);
    expect(visible).toContain(cause);
    expect(h.store.get(h.record.id)?.acpSessionId).toBe(h.record.acpSessionId);
    expect(h.adapter.sendPanel.mock.calls.filter(([channel, panel]: any[]) => mode === "live"
      ? channel.id === "author" : panel.title.endsWith("— failed"))).toHaveLength(1);
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe(`error: ${cause}`);
    expect(JSON.stringify(ui.followUp.mock.calls)).toContain(`error: ${cause}`);
    expect(JSON.stringify(ui.editReply.mock.calls)).toContain(`error: ${cause}`);
  });

  it.each(["live", "isolated"] as const)("keeps successful %s Run now reporting and one delivery", async mode => {
    const h = offlineSchedule(mode, true);
    const ui = await runNow(h);
    const done = h.store.turnAttempts.list("completed")[0]!;
    expect(done).toMatchObject({ deliveryDone: true, outcome: { status: "completed", output: "synthetic result" } });
    expect(done.submissions).toHaveLength(1);
    expect(h.calls.prompts).toHaveLength(1);
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe("ok");
    expect(h.adapter.sendPanel.mock.calls.filter(([channel, panel]: any[]) => mode === "live"
      ? channel.id === "author" : panel.title === `⏰ ${h.row.name}`)).toHaveLength(1);
    expect(JSON.stringify(ui.followUp.mock.calls)).toContain("finished — last: `ok`");
    expect(h.store.get(h.record.id)?.acpSessionId).toBe(h.record.acpSessionId);
  });

  it.each(["failed", "completed"] as const)("keeps the %s isolated outcome when a delivered terminal nonce is reconciled", async status => {
    const h = offlineSchedule("isolated", true);
    if (status === "failed") h.onPrompt.mockRejectedValue(new RequestError(-32602, cause));
    const delivered: any[] = [];
    h.adapter.sendPanel.mockImplementation(async (channel, panel: any) => {
      if (!panel.title.startsWith("⏰ Running scheduled:")) {
        delivered.push({ channel, id: "accepted-terminal", panel });
        throw new Error("SYNTHETIC terminal acknowledgement lost");
      }
      return { channel, id: "announce" };
    });
    await runNow(h);
    const done = h.store.turnAttempts.list("completed")[0]!;
    expect(done).toMatchObject({ deliveryDone: false, outcome: status === "failed"
      ? { status, error: cause } : { status, output: "synthetic result" } });
    expect(done.deliveryNonce).toBeTruthy();
    expect(delivered).toHaveLength(1);
    h.adapter.findMessageByNonce.mockResolvedValue({ status: "found", message: delivered[0] } as any);
    // The regular durable recovery entry reuses the occurrence, never Run now's new key.
    await h.orch.runScheduledPrompt(h.row.id, { id: done.id, scheduledFor: null });
    const settled = h.store.turnAttempts.get(done.id)!;
    expect(settled).toMatchObject({ generation: done.generation, deliveryDone: true, outcome: done.outcome });
    expect(h.calls.prompts).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe(status === "failed" ? `error: ${cause}` : "ok");
  });
});
