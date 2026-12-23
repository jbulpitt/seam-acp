import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeClaudeProfile } from "@seam/adapters";
import { loadConfig } from "../packages/core/src/config.js";
import { ModelCatalogService } from "../packages/core/src/core/model-catalog/service.js";
import { ModelCatalogStore } from "../packages/core/src/core/model-catalog/store.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { ThreadReconfiguration } from "../packages/core/src/core/thread-reconfigure.js";
import { snapshotFromDescribe } from "../packages/core/src/platforms/discord/config-editor.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { localBridgeHub, localBridgeWiring } from "./local-bridge-fixture.js";

// Every way to change only the model of a Claude thread (#1342). The catalog is
// Claude's real source; only the provider process is fake.
vi.mock("../packages/core/src/agents/agent-runtime.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../packages/core/src/agents/agent-runtime.js")>();
  return { ...actual, AgentRuntime: class TestRuntime {
    static nextSlot = 0;
    readonly slot = TestRuntime.nextSlot++;
    busy = false;
    disposed = false;
    lastActivityAtMs = Date.now();
    loadedModel?: string;
    sessionId = "";
    constructor(readonly options: any) {}
    async start() {}
    getPromptCapabilities() { return undefined; }
    async loadSession(input: { sessionId: string; model?: string }) {
      this.sessionId = input.sessionId;
      this.loadedModel = input.model;
    }
    async newSession() {
      this.sessionId = "replacement-acp";
      return { sessionId: this.sessionId };
    }
    getSessionInfo() { return { sessionId: this.sessionId, currentModelId: this.loadedModel, availableModels: [] }; }
    getSlot() { return this.slot; }
    getLastModelFallbackNotice() { return undefined; }
    getFastModeOutcome() { return undefined; }
    hasDelegatedTurnInFlight() { return false; }
    supportsSessionLoad() { return true; }
    getConfigSelectValues() { return []; }
    markActivity() { this.lastActivityAtMs = Date.now(); }
    async dispose() { this.disposed = true; }
    async detach() {}
    async setModel(model: string) { this.loadedModel = model; }
    async setConfigOption() {}
  } };
});

const logger = pino({ level: "silent" });
const actor = { id: "123", name: "Operator" };
const channel = { platform: "discord", id: "111111111111111111", parentId: "222222222222222222" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

async function fixture(presets: { channel?: object; thread?: object } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-model-paths-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "presets.json");
  fs.writeFileSync(file, JSON.stringify({
    channels: presets.channel ? { [channel.parentId]: presets.channel } : {},
    threads: presets.thread ? { [channel.id]: presets.thread } : {},
  }));
  const config = loadConfig({ env: { DISCORD_BOT_TOKEN: "fixture", DISCORD_ALLOWED_USER_IDS: actor.id,
    DEFAULT_AGENT: "claude", DEFAULT_MODEL: "one", REPOS_ROOT: dir, DATA_DIR: dir, AGY_ENABLED: "false",
    CHANNEL_PRESETS_FILE: file, SEAM_CONFIG_MUTATION_TIER_C_ENABLED: "true" }, warn: () => {} });
  const profile = makeClaudeProfile({ cliPath: "false", configDir: dir, defaultModel: "one",
    staticModels: [{ modelId: "one", name: "One" }, { modelId: "two", name: "Two" }] });
  const profiles = [profile];
  const db = path.join(dir, "seam.db");
  const catalogs = new ModelCatalogStore(db), store = new SessionStore(db);
  cleanups.push(() => { catalogs.close(); store.close(); });
  const binding = { agentId: "claude", location: "local" };
  const candidate = await profile.catalog!.fetch();
  const catalog = new ModelCatalogService({ store: catalogs, logger, bindings: () => [binding],
    scope: () => profile.catalog!.scope(), fetch: async () => structuredClone(candidate) });
  await catalog.refresh(binding);
  const router = new SessionRouter({ store, logger, profiles, modelCatalog: catalog,
    channelPresets: config.channelPresets, threadPresets: config.threadPresets,
    defaultAgentId: "claude", defaultModel: "one", defaultCwd: dir, seamMcp: localBridgeWiring(profiles) });
  cleanups.push(() => router.disposeAll());
  const row = router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id, parentRef: channel.parentId, cwd: dir });
  store.upsert({ ...row, acpSessionId: "retained-acp" }, { source: "fixture", cause: "existing provider conversation" });
  const adapter = { sendMessage: vi.fn(async (to: any) => ({ channel: to, id: "message" })),
    sendPanel: vi.fn(async (to: any) => ({ channel: to, id: "panel" })), editPanel: vi.fn(async () => {}),
    sendElicitationCard: vi.fn(async (to: any) => ({ channel: to, id: "proposal-card" })),
    editElicitationCard: vi.fn(async () => {}),
    getThreadName: vi.fn(async () => "test"), renameThread: vi.fn(async () => {}),
    getThreadLiveState: vi.fn(async () => ({ exists: true, archived: false, locked: false })),
    configParentChannels: vi.fn(async () => [{ id: channel.parentId, guildId: "guild" }]),
    configurationThread: vi.fn(async () => ({ name: "test", parentId: channel.parentId, guildId: "guild" })) };
  const orchestrator = new Orchestrator({ config, logger, store, router, modelCatalog: catalog,
    adapter: adapter as never, renderer: discordRenderer }) as any;
  const hub = localBridgeHub(profiles, dir);
  const connected = hub.get("local");
  hub.get = () => connected;
  orchestrator.setBridgeHub(hub);
  await orchestrator.loadPlugins();
  cleanups.push(() => orchestrator.plugins.dispose());
  const record = () => store.get(row.id)!;
  const warm = await router.getOrStartRuntime(record()) as any;
  return { dir, config, store, router, orchestrator, adapter, record, warm, plan: orchestrator.getConfigApplyPlan() };
}
type Harness = Awaited<ReturnType<typeof fixture>>;

async function expectSameSessionOnModelTwo(h: Harness) {
  const next = await h.router.getOrStartRuntime(h.record()) as any;
  expect(next).not.toBe(h.warm);
  expect(h.warm.disposed).toBe(true);
  expect(next.loadedModel).toBe("two");
  expect(next.sessionId).toBe("retained-acp");
  expect(h.record().acpSessionId).toBe("retained-acp");
}

const paths: Array<[string, (h: Harness) => Promise<void>]> = [
  ["configure_thread", async h => {
    const outcome = await h.orchestrator.getRuntimeTransition().configure(h.record(), h.record(), { model: "two" }, actor);
    expect(outcome).toMatchObject({ ok: true, sessionReset: false });
  }],
  ["bulk reconfiguration", async h => {
    const service = new ThreadReconfiguration({ config: h.config, store: h.store, router: h.router,
      adapter: h.adapter as never, plan: () => h.plan, runtime: () => h.orchestrator.getRuntimeTransition(),
      allowed: () => true, busy: () => false });
    const request = { scope: "all" as const, targetModel: "two" };
    const preview = await service.preview(actor, request);
    expect(preview.rows).toMatchObject([{ status: "eligible", consequence: "reload" }]);
    expect(await service.apply(actor, { id: "plan", actor, origin: "origin", request, ...preview }))
      .toMatchObject([{ status: "changed" }]);
  }],
  ["/seam config model", async h => {
    expect(await h.orchestrator.applyModelChange(channel, h.record(), "two")).toMatchObject({ ok: true });
  }],
  ["/seam config set", async h => {
    const request = { json: null, rebuild: false, supplied: ["model" as const],
      values: { agent: null, model: "two", effort: null, repo: null, role: null, permissions: null,
        card: null, gif: null, "queue-mode": null } };
    const prepared = await h.plan.prepareConfigSet(h.record(), channel, request);
    expect(prepared.ok).toBe(true);
    expect(await h.plan.applyPreparedConfigSet(h.record(), channel, request, prepared.prepared, actor,
      { retireRuntime: true, applyName: false })).toMatchObject({ ok: true });
  }],
  ["settings card Save", async h => {
    const before = h.router.describeConfig(h.record());
    const saved = await h.plan.saveEditor({ id: "card", threadId: channel.id, parentRef: channel.parentId,
      userId: actor.id, createdAt: Date.now(), updatedAt: Date.now(), warnings: [], overlay: { model: "two" },
      snapshot: snapshotFromDescribe(before, {
        location: "local", agent: "claude", model: "one", effort: before.effort.value ?? "", cwd: h.dir,
        permission: before.permission.value, detached: false, fastMode: false, statusCardStyle: "full",
        simpleCardGif: false, role: null, disableThreadPrefix: false,
      }) }, actor, () => true);
    expect(saved.ok).toBe(true);
  }],
  ["named preset", async h => {
    await h.plan.applyPresetToSession(channel, h.record(), { id: "preset-1", name: "Two", model: "two", disableThreadPrefix: null } as never);
  }],
  ["config_propose card", async h => {
    expect(await h.orchestrator.proposeConfig(h.record(), { threadPreset: { model: "two" } })).toMatchObject({ ok: true });
    const [card] = h.store.actionCards.proposals();
    await h.orchestrator.actionCards.handleProposal({ customId: `seam-cfg:apply:${card!.id}`, channel: card!.channel,
      messageId: card!.messageId, userId: actor.id, userName: actor.name, interactionId: "apply", kind: "button",
      replyEphemeral: async () => {}, followUpEphemeral: async () => {} });
  }],
];

describe("a model-only change keeps the Claude session on every path (#1342)", () => {
  it.each(paths)("%s", async (_name, change) => {
    const h = await fixture();
    await change(h);
    await expectSameSessionOnModelTwo(h);
  });

  it("clearing a thread's model override", async () => {
    const h = await fixture({ channel: { model: { value: "two" } }, thread: { model: { value: "one" } } });
    await h.plan.clearThreadOverrides(channel, ["model", "effort"], actor);
    await expectSameSessionOnModelTwo(h);
  });

  it("a channel default change, once the runtime restarts", async () => {
    const h = await fixture();
    expect(await h.plan.applyChannelSet(channel, { channelId: channel.parentId, changes: { model: "two" } }, actor))
      .toMatchObject({ ok: true });
    await h.router.invalidate(h.record().id);
    await expectSameSessionOnModelTwo(h);
  });
});
