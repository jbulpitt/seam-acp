import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { makeGrokProfile, manifestCatalogSource, classifyGrokError, resolveError } from "@seam/adapters";
import { pino } from "pino";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { DEFAULT_ERROR_RULES } from "../packages/core/src/core/error-resolution-rules.js";
import { buildRecoveryDirective } from "../packages/core/src/core/recovery-directive.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { testSessionRouter } from "./helpers/session-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { fastProviderRetryClock } from "./helpers/provider-retry-clock.js";

// Provider wording and wrapper shape retained; all identities and stack paths are synthetic.
const spendingLimit = "API error (status 402 Payment Required): personal-team-blocked:spending-limit: You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/?_s=subscription";
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(fastProviderRetryClock);
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

function fixture(profileId: string, code: number, message: string, status: number, providerMessage: string, mode: "live" | "isolated" = "isolated") {
  const cwd = mkdtempSync(path.join(tmpdir(), "seam-grok-billing-"));
  const store = new SessionStore(path.join(cwd, "test.db"));
  const calls = { prompts: 0, news: 0, loads: 0, cancels: 0 };
  const logs: any[] = [], connections: Array<{ close(): void }> = [], streams: PassThrough[] = [];
  const logger = pino({ level: "warn" }, { write(line) { logs.push(JSON.parse(line)); } }) as any;
  const profile = makeGrokProfile({ id: profileId, defaultModel: "fixture-model", cliPath: "/fixture/never-spawned" });
  profile.catalog = manifestCatalogSource({ provider: "fixture", defaultModel: "fixture-model", adapterVersion: 1, applicationMode: "freshSession",
    models: () => [{ modelId: "fixture-model", name: "Fixture" }] });
  profile.sessionManager = { deleteSession: vi.fn(async () => {}) } as any;
  profile.spawn = () => {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    streams.push(stdin, stdout, stderr);
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, pid: undefined, killed: false,
      kill() { this.killed = true; this.emit("exit", 0, null); return true; } });
    const configOptions = [{ id: "model", name: "Model", type: "select" as const, currentValue: "fixture-model",
      options: [{ value: "fixture-model", name: "Fixture" }] }];
    connections.push(agent({ name: "grok-billing-fixture" })
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }))
      .onRequest(methods.agent.session.new, () => { calls.news++; return { sessionId: "fixture-acp", configOptions }; })
      .onRequest(methods.agent.session.load, () => { calls.loads++; return { configOptions }; })
      .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions }))
      .onRequest(methods.agent.session.prompt, () => {
        calls.prompts++;
        throw new RequestError(code, message, { type: "Object", http_status: status, message: providerMessage,
          stack: "Error: synthetic provider refusal", fixture: "retained" });
      })
      .onNotification(methods.agent.session.cancel, () => { calls.cancels++; })
      .connect(ndJsonStream(Writable.toWeb(stdout) as WritableStream<Uint8Array>, Readable.toWeb(stdin) as ReadableStream<Uint8Array>)));
    return child as any;
  };
  const now = new Date().toISOString();
  const record = { id: "discord:author", platform: "discord", channelRef: "author", parentRef: "parent",
    agentId: profile.id, acpSessionId: "original-acp-untouched", repoPath: cwd, configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  store.upsertScheduled({ id: "billing-schedule", platform: "discord", channelRef: "author", parentRef: "parent",
    name: "Synthetic billing", promptText: "Synthetic request only", cron: "* * * * *", timezone: "UTC", model: null,
    cwd: null, targetChannel: "output", outputType: "card", sessionMode: mode, catchupSeconds: 0, enabled: true,
    legacyAttachmentCount: 0, createdBy: "fixture", createdUtc: now, updatedUtc: now, lastRunUtc: null, lastStatus: null,
    nextRunUtc: null, pinnedSessionId: null });
  const adapter = { sendPanel: vi.fn(async (channel: any) => ({ channel, id: "panel" })),
    editPanel: vi.fn(async () => {}), sendMessage: vi.fn(async (channel: any) => ({ channel, id: "message" })),
    editMessage: vi.fn(async () => {}), findMessageByNonce: vi.fn(async () => ({ status: "absent" })) };
  let liveRuntime: AgentRuntime | undefined;
  const router = testSessionRouter({
    getOrStartRuntime: async () => {
      if (!liveRuntime) {
        liveRuntime = new AgentRuntime({ profile, logger, spawnFn: () => profile.spawn!() });
        await liveRuntime.start();
        await liveRuntime.loadSession({ sessionId: record.acpSessionId, cwd });
      }
      return liveRuntime;
    }, permissionOptions: () => ({}), ensureSessionRecord: () => ({ ...record }),
    getProfile: () => profile, listProfiles: () => [profile], resolveProfileForChannel: () => profile,
    assertAgentAllowedForChannel() {}, assertAgentAllowedForRecord() {}, reuseMcpServers: () => [],
    revokeMcpSession() {}, isBusy: () => false,
    describeConfig: () => ({ agent: { value: profile.id }, model: { value: "fixture-model" }, effort: { value: null },
      role: { value: "worker" }, disableThreadPrefix: { value: false },
      cwd: { value: cwd }, location: { value: "local" }, fastMode: { value: false } }) });
  const orch = new Orchestrator({ logger, store, router: router as any, adapter: adapter as any,
    renderer: discordRenderer, modelCatalog: fixtureModelCatalog([profile]),
    config: { DATA_DIR: cwd, REPOS_ROOT: cwd, TURN_TIMEOUT_SECONDS: 15, REPO_EMOJIS: new Map(),
      channelPresets: new Map(), threadPresets: new Map() } as any });
  const pending = new Map<number, unknown>();
  let nextSlot = 0;
  const mux = { spawn: () => {
    const child = Object.assign(profile.spawn!(), { slot: ++nextSlot });
    pending.set(child.slot, child);
    return child;
  },
    isPendingSpawn: (slot: number, child: { killed: boolean }) => pending.get(slot) === child && !child.killed,
    rpc: vi.fn(async () => ({ projectMcpInjection: true })),
    releaseStdin(slot: number) { pending.delete(slot); }, sendCmd: vi.fn(async () => ({ health: [] })) };
  orch.setBridgeHub({ markSessionBridge() {}, get: () => ({ mux }), isBridgeReady: () => true,
    mcpServersForBridgeSpawn: () => [], rpc: async () => ({}) } as any);
  cleanups.push(async () => { await liveRuntime?.dispose(); for (const connection of connections) connection.close(); for (const stream of streams) stream.destroy(); store.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { store, calls, logs, adapter, record, run: () => orch.runScheduledPrompt("billing-schedule") };
}

it.each([
  ["grok", "isolated"], ["grok", "live"], ["grok-custom", "isolated"], ["grok-custom", "live"],
] as const)("settles the wrapped spending-limit prompt once with actionable quota output for %s / %s", async (id, mode) => {
  const h = fixture(id, -32603, "Internal error", 402, spendingLimit, mode);
  await h.run();
  const attempt = h.store.turnAttempts.list("completed")[0]!;
  expect(h.calls.prompts, JSON.stringify(attempt?.outcome)).toBe(1);
  expect(h.logs).toContainEqual(expect.objectContaining({ operation: "session/prompt", errorKind: "quota_exhausted" }));
  expect(attempt).toMatchObject({ state: "completed", promptStarted: true, deliveryDone: true,
    outcome: { status: "failed", error: expect.stringContaining("You have run out of credits or need a Grok subscription") } });
  expect(attempt.submissions).toHaveLength(1);
  expect(attempt.submissions![0]).toMatchObject({ failure: { kind: "quota_exhausted" }, outcome: "failed" });
  const visible = JSON.stringify([h.adapter.sendPanel.mock.calls, h.adapter.editPanel.mock.calls, h.adapter.sendMessage.mock.calls]);
  expect(visible).toContain("personal-team-blocked:spending-limit");
  expect(visible).not.toMatch(/<t:|resetsAt|reset at \d|Try again at/);
  expect(h.logs).toContainEqual(expect.objectContaining({ errorCode: -32603, errorStatus: 402,
    errorData: expect.objectContaining({ http_status: 402, message: spendingLimit, fixture: "retained" }) }));
  expect(h.calls).toEqual({ prompts: 1, news: mode === "isolated" ? 1 : 0, loads: mode === "live" ? 1 : 0, cancels: mode === "isolated" ? 1 : 0 });
  expect(h.store.get(h.record.id)?.acpSessionId).toBe("original-acp-untouched");
  if (mode === "live") {
    // Live schedules update their one bound-thread status card, ignoring the output channel.
    expect(h.adapter.sendPanel.mock.calls.filter(([channel]) => channel.id === "author")).toHaveLength(1);
    expect(attempt.statusCard).toMatchObject({ channelId: "author", messageId: "panel" });
  } else {
    expect(h.adapter.sendPanel.mock.calls.filter(([channel, panel]) => channel.id === "output" && /— failed$/.test((panel as any).title))).toHaveLength(1);
  }
});

it("keeps a genuine invalid request out of quota handling", async () => {
  const h = fixture("grok", -32602, "Invalid params", 400, "Unsupported tool schema");
  await h.run();
  const attempt = h.store.turnAttempts.list("completed")[0]!;
  expect(h.calls.prompts, JSON.stringify(attempt?.outcome)).toBe(1);
  expect(h.logs).toContainEqual(expect.objectContaining({ operation: "session/prompt", errorKind: "invalid_request" }));
  expect(attempt.outcome).toMatchObject({ status: "failed", error: "Invalid params" });
  expect(attempt.submissions).toHaveLength(1);
  expect(JSON.stringify(h.adapter.sendPanel.mock.calls)).not.toContain("Paused — quota or balance exhausted");
  expect(h.calls).toEqual({ prompts: 1, news: 1, loads: 0, cancels: 1 });
});

it.each([
  ["isolated", "test"], ["live", "test"], ["isolated", "com"], ["live", "com"],
] as const)("redacts overlapping Grok diagnostic spans in the scheduled %s result / .%s", async (mode, domain) => {
  vi.stubEnv("NODE_ENV", "test");
  try {
    const h = fixture("grok", -32603, "Internal error", 402,
      `${spendingLimit}; student@example.${domain} token=sk-test-diagnostic-canary-1234`, mode);
    await h.run();
    const attempt = h.store.turnAttempts.list("completed")[0]!;
    expect(h.calls.prompts).toBe(1);
    expect(attempt).toMatchObject({ state: "completed", deliveryDone: true, outcome: { status: "failed" } });
    expect(attempt.submissions).toHaveLength(1);
    const visible = JSON.stringify([attempt.outcome?.error, h.adapter.sendPanel.mock.calls,
      h.adapter.editPanel.mock.calls, h.adapter.sendMessage.mock.calls]);
    expect(visible).toContain("personal-team-blocked:spending-limit");
    expect(visible).toContain("Add credits");
    expect(visible).not.toMatch(/student|example|diagnostic-canary/);
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("original-acp-untouched");
  } finally { vi.unstubAllEnvs(); }
});

it.each([
  [402, "Another payment refusal"], [400, spendingLimit], [403, spendingLimit],
])("does not infer spending-limit quota from an unrelated status/message combination: %s", (status, message) => {
  expect(classifyGrokError(new RequestError(-32603, "Internal error", { http_status: status, message })).errorKind)
    .not.toBe("quota_exhausted");
});

it("stops only the observed spending-limit policy and preserves ordinary quota recovery", () => {
  const verdict = resolveError({ agentId: "grok", errorKind: "quota_exhausted", sourceKind: "personal-team-blocked:spending-limit" }, DEFAULT_ERROR_RULES);
  expect(verdict).toMatchObject({ action: "stop", charged: "unknown", sideEffects: "unknown" });
  expect(buildRecoveryDirective(verdict, "ephemeral").steps).toEqual([{ rung: 5, retryCount: 0, backoffMs: [], optionIds: [] }]);
  const ordinary = resolveError({ agentId: "grok", errorKind: "quota_exhausted" }, DEFAULT_ERROR_RULES);
  expect(ordinary.action).toBe("recover");
  expect(buildRecoveryDirective(ordinary, "ephemeral").steps[0]).toMatchObject({ rung: 1, retryCount: 1, backoffMs: [300_000] });
});
