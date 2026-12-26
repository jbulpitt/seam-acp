import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { pino } from "pino";
import { MessageFlags } from "discord.js";
import type { AgentAdapter } from "@seam/adapters";
import type { ChannelPreset, ThreadPreset } from "../packages/core/src/config.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { CODEX_ACP_2_0_1_MODES } from "./fixtures/codex-acp-modes.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import type { SessionConfigState, SessionRecord } from "../packages/core/src/core/types.js";
import type { ChannelRef } from "../packages/core/src/platforms/chat-adapter.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { catalogScopeFingerprint } from "@seam/adapters";
import { ModelCatalogService } from "../packages/core/src/core/model-catalog/service.js";
import { ModelCatalogStore } from "../packages/core/src/core/model-catalog/store.js";
import { localBridgeHub, localBridgeWiring } from "./local-bridge-fixture.js";
import { acknowledgedHandler } from "./acknowledged-handler-fixture.js";

const silent = pino({ level: "silent" }) as unknown as Logger;
const THREAD = "333333333333333333";
const NEW_THREAD = "444444444444444444";
const PARENT = "111111111111111111";
const USER = "1487094572696867019";

let dir: string;
let reposRoot: string;
let harnessSequence = 0;

const profiles = [
  {
    id: "claude",
    displayName: "Claude",
    defaultModel: "claude-opus-5",
    staticModels: [
      { modelId: "claude-opus-5", name: "Opus 5" },
      { modelId: "gpt-5.4", name: "GPT-5.4 compatibility" },
    ],
    effort: { mechanism: "meta", levels: ["low", "high"] },
  },
  {
    id: "codex",
    displayName: "OpenAI Codex",
    defaultModel: "gpt-5.6-sol",
    staticModels: [
      { modelId: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
      { modelId: "gpt-5.4", name: "GPT-5.4" },
    ],
    effort: { mechanism: "configOption", levels: ["low", "high"] },
  },
] as unknown as AgentAdapter[];

function interaction(
  strings: Record<string, string | null>,
  booleans: Record<string, boolean | null> = {},
  target: { channelId?: string; parentId?: string } = {}
) {
  const replies: string[] = [];
  const edits: string[] = [];
  const order: string[] = [];
  const i = {
    options: {
      getString: (name: string) => strings[name] ?? null,
      getBoolean: (name: string) => booleans[name] ?? null,
      getSubcommand: () => "new",
      getSubcommandGroup: () => null,
      data: [],
    },
    user: { id: USER, username: "alex", displayName: "Alex" },
    channelId: target.channelId ?? THREAD,
    channel: { isThread: () => true, parentId: target.parentId ?? PARENT },
    deferred: false,
    replied: false,
    ephemeral: true,
    reply: vi.fn(async (payload: { content?: string; flags?: number }) => {
      i.replied = true;
      order.push("reply");
      replies.push(payload.content ?? "");
      expect(payload.flags).toBe(MessageFlags.Ephemeral);
    }),
    deferReply: vi.fn(async (payload: { flags?: number }) => {
      i.deferred = true;
      order.push("defer");
      expect(payload.flags).toBe(MessageFlags.Ephemeral);
    }),
    editReply: vi.fn(async (payload: string | { content?: string }) => {
      const content = typeof payload === "string" ? payload : payload.content ?? "";
      order.push("edit");
      edits.push(content);
      replies.push(content);
    }),
  };
  return { i, replies, edits, order };
}

function makeHarness(opts?: { channelPreset?: ChannelPreset; remote?: { root?: string }; inbox?: boolean; withoutPresets?: boolean; catalog?: ModelCatalogService }) {
  const harnessDir = path.join(dir, `harness-${++harnessSequence}`);
  fs.mkdirSync(harnessDir, { recursive: true });
  const presetsFile = path.join(harnessDir, "channel-presets.json");
  if (!opts?.withoutPresets) fs.writeFileSync(
    presetsFile,
    JSON.stringify({
      channels: opts?.channelPreset ? { [PARENT]: opts.channelPreset } : {},
      threads: {},
    })
  );
  const store = new SessionStore(path.join(harnessDir, "seam.db"));
  const channelPresets = new Map<string, ChannelPreset>(
    opts?.channelPreset ? [[PARENT, opts.channelPreset]] : []
  );
  const threadPresets = new Map<string, ThreadPreset>();
  const router = new SessionRouter({
    logger: silent,
    store,
    profiles,
    modelCatalog: opts?.catalog ?? fixtureModelCatalog(profiles),
    defaultAgentId: "claude",
    defaultModel: "claude-opus-5",
    defaultPermissionMode: "ask",
    midturnReplyMode: opts?.inbox ? "inbox" : "abort",
    channelPresets,
    threadPresets,
    seamMcp: localBridgeWiring(profiles),
  });
  const created: Array<{ parent: ChannelRef; name: string }> = [];
  const addedMembers: Array<{ channel: ChannelRef; userId: string }> = [];
  const orch = new Orchestrator({
    logger: silent,
    config: {
      DATA_DIR: harnessDir,
      REPOS_ROOT: reposRoot,
      TURN_TIMEOUT_SECONDS: 60,
      SEAM_MIDTURN_REPLY_MODE: opts?.inbox ? "inbox" : "abort",
      DEFAULT_MODEL: "claude-opus-5",
      DEFAULT_AGENT: "claude",
      CHANNEL_PRESETS_FILE: opts?.withoutPresets ? undefined : presetsFile,
      SEAM_CONFIG_MUTATION_TIER_C_ENABLED: false,
      channelPresets,
      threadPresets,
      bridgePresets: new Map(),
      REPO_EMOJIS: new Map(),
    } as any,
    adapter: {
      createThread: async (parent: ChannelRef, name: string): Promise<ChannelRef> => {
        created.push({ parent, name });
        return { platform: "discord", id: NEW_THREAD, parentId: PARENT };
      },
      addThreadMember: async (channel: ChannelRef, userId: string) => {
        addedMembers.push({ channel, userId });
      },
      sendMessage: vi.fn(async () => ({ id: "message" })),
    } as any,
    modelCatalog: opts?.catalog ?? fixtureModelCatalog(profiles),
    router,
    store,
    renderer: { codeBlock: (value: string) => value } as any,
  });
  const hub = localBridgeHub(profiles, reposRoot);
  if (opts?.remote) {
    const getLocal = hub.get.bind(hub);
    hub.get = location => location === "macbook-air"
      ? { ...getLocal("local")!, host: { workspaceRoot: opts.remote!.root } } as any : getLocal(location);
  }
  orch.setBridgeHub(hub);
  const identityEffects = (orch as any).identityEffects;
  const realFlush = identityEffects.flush.bind(identityEffects);
  const flushIdentity = vi.spyOn(identityEffects, "flush").mockImplementation(realFlush);
  const cfg: SessionConfigState = {
    model: "claude-opus-5",
    reasoningEffort: "low",
    role: "worker",
    permissionPolicy: "ask",
    statusCardStyle: "full",
    simpleCardGif: false,
    lastContextUsage: {
      used: 10,
      size: 100,
      model: "claude-opus-5",
      atUtc: "2026-09-04T00:00:00.000Z",
    },
  };
  const record: SessionRecord = {
    id: `discord:${THREAD}`,
    platform: "discord",
    channelRef: THREAD,
    parentRef: PARENT,
    agentId: "claude",
    acpSessionId: "acp-old",
    repoPath: reposRoot,
    configJson: JSON.stringify(cfg),
    createdUtc: "2026-09-04T00:00:00.000Z",
    updatedUtc: "2026-09-04T00:00:00.000Z",
  };
  store.upsert(record);
  return { orch, router, store, threadPresets, created, addedMembers, flushIdentity, presetsFile };
}

function read(store: SessionStore) {
  const record = store.get(`discord:${THREAD}`)!;
  return { record, cfg: store.readConfig(record) };
}

/** Real catalog service: `claude-opus-5` lacks `max` (except on `fullHost`), `gpt-5.4` has it. */
async function maxEffortCatalog(opts?: { fullHost?: string; liveSwitch?: boolean; isOnline?: () => boolean }) {
  const binding = { agentId: "claude", location: "local" };
  const all = fixtureModelCatalog([{ ...profiles[0], effort: { mechanism: "meta", levels: ["low", "high", "max"] } } as AgentAdapter])
    .models(binding).map(model => !opts?.liveSwitch ? model : { ...model, applicationMode: "live" as const,
      effort: { ...model.effort, mechanism: "configOption" as const, configId: "effort" } });
  const limited = all.map(model => model.id !== "claude-opus-5" ? model : { ...model,
    effort: { ...model.effort, choices: model.effort.choices.filter(choice => choice.id !== "max") },
    bindings: model.bindings.filter(entry => entry.effort !== "max") });
  const bindings = [binding, ...(opts?.fullHost ? [{ agentId: "claude", location: opts.fullHost }] : [])];
  const catalog = new ModelCatalogService({ store: new ModelCatalogStore(":memory:"), logger: silent,
    bindings: () => bindings, ...(opts?.isOnline ? { isOnline: opts.isOnline } : {}), fetch: async target => {
      const provider = `fixture-1456-${target.location}`;
      return { schemaVersion: 1, scope: { fingerprint: catalogScopeFingerprint({ provider }), provider },
        models: target.location === opts?.fullHost ? all : limited, source: "fixture", sourceVersion: "1",
        adapterVersion: 1, fetchedAt: "2026-09-12T12:00:00.000Z" };
    } });
  for (const target of bindings) await catalog.refresh(target);
  return catalog;
}

async function holdIncoming(h: ReturnType<typeof makeHarness>, threadId = THREAD) {
  let running = false, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const inner = vi.spyOn(h.orch as any, "handleIncomingMessageInner").mockImplementation(async () => {
    if (!running) { running = true; await gate; }
  });
  const target = { platform: "discord", id: threadId, parentId: PARENT };
  const message = (messageId: string, text: string) => (h.orch as any).handleIncomingMessage({
    messageId, text, channel: target, authorId: USER, authorIsBot: false,
  }) as Promise<void>;
  const first = message("synthetic-first", "SYNTHETIC ACTIVE TURN");
  try { await vi.waitFor(() => expect(running).toBe(true)); }
  catch (error) { h.orch.stopIntake(); release(); await first; inner.mockRestore(); throw error; }
  return { target, inner, message, async close() {
    h.orch.stopIntake(); release(); await first;
    await (h.orch as any).settleTrackedContinuations(); h.orch.suspendForRestart(); inner.mockRestore();
  } };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-config-set-"));
  harnessSequence = 0;
  reposRoot = path.join(dir, "repos");
  fs.mkdirSync(path.join(reposRoot, "alpha"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("/seam config set named parameters", () => {
  it.each(["on", "off", "default"])("queue-mode:%s does not require or touch a presets file", async mode => {
    for (const existingFile of [false, true]) {
      const h = makeHarness({ withoutPresets: true });
      const sentinel = "unconfigured deployment file must stay untouched\n";
      if (existingFile) fs.writeFileSync(h.presetsFile, sentinel);
      const before = read(h.store);
      h.store.upsert({ ...before.record, configJson: h.store.writeConfig({ ...before.cfg, messagesWhileBusy: "queue" }) });
      const call = interaction({ "queue-mode": mode });
      try {
        await acknowledgedHandler(call.i, () => (h.orch as any).cmdConfigSet(call.i));
        expect(call.edits.at(-1)).toContain("Updated");
        expect(read(h.store).cfg.messagesWhileBusy).toBe(mode === "on" ? "queue" : mode === "off" ? "interrupt" : undefined);
        expect(read(h.store).record.acpSessionId).toBe(before.record.acpSessionId);
        expect(fs.existsSync(h.presetsFile)).toBe(existingFile);
        if (existingFile) expect(fs.readFileSync(h.presetsFile, "utf8")).toBe(sentinel);
      } finally { h.store.close(); }
    }
  });

  it.each(["on", "off", "default"])("new queue-mode:%s works without creating a presets file", async mode => {
    for (const existingFile of [false, true]) {
      const h = makeHarness({ withoutPresets: true }), call = interaction({ "queue-mode": mode });
      const sentinel = "unconfigured deployment file must stay untouched\n";
      if (existingFile) fs.writeFileSync(h.presetsFile, sentinel);
      try {
        await acknowledgedHandler(call.i, () => (h.orch as any).cmdNew(call.i));
        expect(call.edits.at(-1)).toContain("Created and configured thread");
        const row = h.store.get(`discord:${NEW_THREAD}`)!;
        expect(h.store.readConfig(row).messagesWhileBusy).toBe(mode === "on" ? "queue" : mode === "off" ? "interrupt" : undefined);
        expect(fs.existsSync(h.presetsFile)).toBe(existingFile);
        if (existingFile) expect(fs.readFileSync(h.presetsFile, "utf8")).toBe(sentinel);
        expect(h.addedMembers).toHaveLength(1);
      } finally { h.store.close(); }
    }
  });

  it.each([
    ["on", "queue"], ["off", "interrupt"], ["default", "inbox"],
  ] as const)("queue-mode:%s uses the shared setting and reports %s", async (mode, effective) => {
    const h = makeHarness({ inbox: true });
    const row = read(h.store).record;
    const original = h.store.readConfig(row);
    h.store.upsert({ ...row, configJson: h.store.writeConfig({ ...original, messagesWhileBusy: "queue" }) });
    const call = interaction({ "queue-mode": mode });
    try {
      await acknowledgedHandler(call.i, () => (h.orch as any).cmdConfigSet(call.i));
      const after = read(h.store);
      expect(after.cfg).toEqual(mode === "default" ? original : { ...original, messagesWhileBusy: effective });
      expect(after.record.acpSessionId).toBe(row.acpSessionId);
      expect(h.router.describeConfig(after.record).messagesWhileBusy?.value).toBe(effective);
      expect(call.edits.at(-1)).toContain(`messages while busy \`${effective}\``);
      const show = interaction({});
      Object.assign(show.i, { commandName: "seam" });
      Object.assign(show.i.options, { getSubcommand: () => "show", getSubcommandGroup: () => "config" });
      await h.orch.handleSlashInteraction(show.i as never);
      expect(show.edits.at(-1)).toContain(`Messages while busy: \`${effective}\``);
    } finally { h.store.close(); }
  });

  it("combines queue-mode with named changes and inherited-field clears", async () => {
    const h = makeHarness();
    try {
      for (const values of [{ "queue-mode": "on", role: "qa" }, { "queue-mode": "off", role: "auto" }]) {
        const call = interaction(values);
        await acknowledgedHandler(call.i, () => (h.orch as any).cmdConfigSet(call.i));
        expect(call.edits.at(-1)).toContain("Updated");
        expect(read(h.store).cfg.messagesWhileBusy).toBe(values["queue-mode"] === "on" ? "queue" : "interrupt");
      }
      expect(h.router.describeConfig(read(h.store).record).role.value).toBeNull();
    } finally { h.store.close(); }
  });

  it.each([
    [{ "queue-mode": "invalid", role: "qa" }, /queue-mode.*on.*off.*default/],
    [{ "queue-mode": "invalid", model: "gpt-5.4" }, /queue-mode.*on.*off.*default/],
    [{ "queue-mode": "on", permissions: "invalid" }, /permissions.*always.*ask.*deny/],
    [{ "queue-mode": "on", scope: "channel", role: "qa" }, /queue-mode.*thread.*channel/],
  ] as const)("refuses %j without partially applying another field", async (values, cause) => {
    const h = makeHarness();
    const before = read(h.store).record, presets = new Map(h.threadPresets);
    const call = interaction(values);
    try {
      await acknowledgedHandler(call.i, () => (h.orch as any).cmdConfigSet(call.i));
      expect(call.edits.at(-1)).toMatch(cause);
      expect(read(h.store).record).toEqual(before);
      expect(h.threadPresets).toEqual(presets);
    } finally { h.store.close(); }
  });

  it("offers the same canonical on/off/default autocomplete on set and new", async () => {
    const h = makeHarness();
    try {
      await (h.orch as any).configUi.ready;
      for (const group of ["config", null]) {
        const responder = (h.orch as any).autocomplete.get(group, group ? "set" : "new", "queue-mode");
        expect(responder).toBeTypeOf("function");
        expect((await responder({ group, subcommand: group ? "set" : "new", optionName: "queue-mode",
          focusedValue: "", projectScopeId: PARENT })).map((o: { value: string }) => o.value)).toEqual(["on", "off", "default"]);
      }
    } finally { h.store.close(); }
  });

  it("changes only queue mode while an admitted turn and a durable batch are waiting", async () => {
    const h = makeHarness(), initial = read(h.store);
    const { model: _model, reasoningEffort: _effort, ...unpinned } = initial.cfg;
    h.store.upsert({ ...initial.record, configJson: h.store.writeConfig(unpinned) });
    const active = await holdIncoming(h);
    const abort = vi.spyOn(h.router, "abortTurn"), invalidate = vi.spyOn(h.router, "invalidate");
    try {
      const queue = interaction({ prompt: "SYNTHETIC WAITING BATCH" });
      await acknowledgedHandler(queue.i, () => (h.orch as any).cmdQueue(queue.i));
      const batch = h.store.getParkedByChannel("discord", THREAD);
      expect(batch?.prompt).toBe("SYNTHETIC WAITING BATCH");
      const before = read(h.store);
      const call = interaction({ "queue-mode": "on" });
      await acknowledgedHandler(call.i, () => (h.orch as any).cmdConfigSet(call.i));
      expect(read(h.store).record.acpSessionId).toBe(before.record.acpSessionId);
      expect(read(h.store).cfg).toEqual({ ...before.cfg, messagesWhileBusy: "queue" });
      expect(read(h.store).cfg.model).toBeUndefined();
      expect(read(h.store).cfg.reasoningEffort).toBeUndefined();
      expect(h.store.getParkedByChannel("discord", THREAD)).toEqual(batch);
      expect(h.orch.isChannelBusy(active.target)).toBe(true);
      expect(active.inner).toHaveBeenCalledOnce();
      expect(abort).not.toHaveBeenCalled(); expect(invalidate).not.toHaveBeenCalled();
    } finally { await active.close(); h.store.close(); }
  });

  it("new saves queue mode before a held member add and queues the second message during that wait", async () => {
    const h = makeHarness(), call = interaction({ "queue-mode": "on" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const member = vi.spyOn((h.orch as any).adapter, "addThreadMember").mockImplementation(async () => { await gate; });
    const creation = acknowledgedHandler(call.i, () => (h.orch as any).cmdNew(call.i));
    let active: Awaited<ReturnType<typeof holdIncoming>> | undefined;
    try {
      await vi.waitFor(() => expect(member).toHaveBeenCalledOnce());
      const row = h.store.get(`discord:${NEW_THREAD}`)!;
      expect(row).toBeDefined(); expect(h.store.readConfig(row).messagesWhileBusy).toBe("queue");
      active = await holdIncoming(h, NEW_THREAD);
      const abort = vi.spyOn(h.router, "abortTurn");
      await active.message("synthetic-second", "SYNTHETIC SECOND MESSAGE");
      expect(h.store.getParkedByChannel("discord", NEW_THREAD)?.prompt).toBe("SYNTHETIC SECOND MESSAGE");
      expect(active.inner).toHaveBeenCalledOnce(); expect(abort).not.toHaveBeenCalled();
      expect(h.orch.isChannelBusy(active.target)).toBe(true);
    } finally { await active?.close(); release(); await creation; h.store.close(); }
  });

  it.each(["configured", "bare", "apply-failure"])("new still mentions its member after an add failure (%s)", async kind => {
    const h = makeHarness();
    (h.orch as any).openConfigEditorCard = vi.fn(async () => true);
    const member = vi.spyOn((h.orch as any).adapter, "addThreadMember").mockRejectedValueOnce(new Error("synthetic member add failed"));
    if (kind === "apply-failure") (h.orch as any).configMutation.applyThreadOverlay = () => ({ ok: false, error: "injected overlay failure" });
    const call = interaction(kind === "bare" ? {} : kind === "configured" ? { "queue-mode": "on" } : { agent: "codex@local" });
    try {
      await acknowledgedHandler(call.i, () => (h.orch as any).cmdNew(call.i));
      expect(h.created).toHaveLength(1); expect(member).toHaveBeenCalledOnce();
      expect((h.orch as any).adapter.sendMessage).toHaveBeenCalledWith(
        { platform: "discord", id: NEW_THREAD, parentId: PARENT }, `<@${USER}>`);
      if (kind === "apply-failure") expect(call.edits.at(-1)).toContain("configuration was not applied");
    } finally { h.store.close(); }
  });

  it("applies all named fields together and clears the old ACP binding on agent change", async () => {
    const { orch, router, store } = makeHarness();
    const { i, edits, order } = interaction({
      agent: "codex@local",
      model: "gpt-5.4",
      effort: "high",
      repo: "alpha",
      role: "qa",
      permissions: "always",
      card: "simple",
      gif: "on",
    });

    await acknowledgedHandler(i, () => (orch as any).cmdConfigSet(i));

    expect(order[0]).toBe("defer");
    expect(edits.at(-1)).toMatch(/Updated `agent`, `model`, `effort`, `repo`, `role`, `permissions`, `card`, `gif`/);
    const { record, cfg } = read(store);
    expect(record.agentId).toBe("codex");
    expect(record.acpSessionId).toBe("");
    expect(record.repoPath).toBe(path.join(reposRoot, "alpha"));
    expect(cfg).toMatchObject({
      model: "gpt-5.4",
      reasoningEffort: "high",
      role: "qa",
      permissionPolicy: "always",
      statusCardStyle: "simple",
      simpleCardGif: true,
    });
    expect(cfg.lastContextUsage).toBeUndefined();
    expect(router.describeConfig(record).agent.value).toBe("codex");
    expect(router.describeConfig(record).model.value).toBe("gpt-5.4");
    store.close();
  });

  it("patches only supplied fields and preserves the resumable session", async () => {
    const { orch, router, store } = makeHarness();
    const invalidate = vi.spyOn(router, "invalidate");
    const applyPermissions = vi.spyOn(router, "applyPermissionMode");
    const { i, edits } = interaction({
      role: "analyst",
      permissions: "deny",
      card: "default",
      gif: "default",
    });

    await acknowledgedHandler(i, () => (orch as any).cmdConfigSet(i));

    const { record, cfg } = read(store);
    expect(record.agentId).toBe("claude");
    expect(record.acpSessionId).toBe("acp-old");
    expect(record.repoPath).toBe(reposRoot);
    expect(cfg.model).toBe("claude-opus-5");
    expect(cfg.reasoningEffort).toBe("low");
    expect(cfg.role).toBe("analyst");
    expect(cfg.permissionPolicy).toBe("deny");
    expect(cfg.statusCardStyle).toBeUndefined();
    expect(cfg.simpleCardGif).toBeUndefined();
    expect(invalidate).not.toHaveBeenCalled();
    expect(applyPermissions).toHaveBeenCalledWith(record);
    expect(edits.at(-1)).toContain("Updated `role`, `permissions`, `card`, `gif`");
    store.close();
  });

  it("rolls a failed live permission mode change back and shows its cause", async () => {
    const { orch, router, store } = makeHarness();
    vi.spyOn(router, "applyPermissionMode").mockRejectedValueOnce(new Error("session/set_mode: unsupported full access"));
    const call = interaction({ permissions: "always" });
    await acknowledgedHandler(call.i, () => (orch as any).cmdConfigSet(call.i));
    expect(call.edits.at(-1)).toContain("session/set_mode: unsupported full access");
    expect(read(store).cfg.permissionPolicy).toBe("ask");
    store.close();
  });

  it("defers approval-policy changes before applying the live mode", async () => {
    const { orch, router, store } = makeHarness();
    const call = interaction({ policy: "always" });
    vi.spyOn(router, "applyPermissionMode").mockImplementation(async record => {
      expect(call.order).toEqual(["defer"]);
      expect(store.readConfig(store.get(record.id)!).permissionPolicy).toBe("always");
      call.order.push("mode");
    });
    await acknowledgedHandler(call.i, () => (orch as any).cmdApprove(call.i));
    expect(call.order).toEqual(["defer", "mode", "edit"]);
    expect(call.edits.at(-1)).toContain("Approval policy set to `always`");
    store.close();
  });

  it("does not acknowledge a rejected approval mode as successful", async () => {
    const { orch, router, store } = makeHarness();
    const failure = new Error("session/set_mode: agent refusal");
    vi.spyOn(router, "applyPermissionMode").mockRejectedValueOnce(failure);
    const call = interaction({ policy: "always" });
    await expect(acknowledgedHandler(call.i, () => (orch as any).cmdApprove(call.i))).rejects.toBe(failure);
    expect(call.order).toEqual(["defer"]);
    expect(call.edits).toEqual([]);
    store.close();
  });

  it("keeps advertised modes through adoption and rereads the live resolved policy", async () => {
    const { orch, router, store } = makeHarness();
    await acknowledgedHandler(interaction({ agent: "codex@local" }).i, () => (orch as any).cmdConfigSet(interaction({ agent: "codex@local" }).i));
    const record = read(store).record;
    const connection = {
      newSession: vi.fn(async () => ({ sessionId: "s1", modes: { currentModeId: "agent", availableModes: [
        { id: "agent", name: "Auto review" }, { id: "agent-full-access", name: "Full access" },
      ] } })),
      setSessionMode: vi.fn(async () => ({})),
    };
    const runtime = (router as any).makeRuntime(record, router.planRuntimeSpawn(record), "gpt-5.6-sol", undefined);
    Object.assign(runtime, { connection, promptCapabilities: {} });
    await runtime.newSession({ cwd: reposRoot });
    expect(connection.setSessionMode).not.toHaveBeenCalled();
    expect(read(store).cfg.codexModes).toMatchObject({ sessionId: "s1", currentModeId: "agent" });

    const change = (patch: Record<string, unknown>) => {
      const fresh = read(store);
      const { permissionPolicy: _policy, ...cfg } = fresh.cfg;
      store.upsert({ ...fresh.record, configJson: store.writeConfig({ ...cfg, ...patch }) });
    };
    change({ autoApprovePermissions: true });
    await runtime.applyPermissionMode();
    expect(connection.setSessionMode).toHaveBeenLastCalledWith({ sessionId: "s1", modeId: "agent-full-access" });
    expect(read(store).cfg.codexModes?.currentModeId).toBe("agent-full-access");

    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const adopted = router.adoptRecoveryRuntime(read(store).record, child as any, "s1");
    Object.assign(adopted, { connection });
    change({ permissionPolicy: "deny", autoApprovePermissions: true });
    await router.applyPermissionMode(record);
    expect(connection.setSessionMode).toHaveBeenLastCalledWith({ sessionId: "s1", modeId: "agent" });
    expect(read(store).cfg.codexModes?.currentModeId).toBe("agent");
    adopted.releaseRecovery();
    child.stdout.end();
    child.stdin.end();
    child.stderr.end();
    store.close();
  });

  it("gives a Claude thread's runtime the mode picked with /seam config mode", async () => {
    const { orch, router, store } = makeHarness();
    const bind = interaction({ agent: "claude@local" });
    await acknowledgedHandler(bind.i, () => (orch as any).cmdConfigSet(bind.i));
    const record = read(store).record;
    const connection = { setSessionMode: vi.fn(async () => ({})) };
    const runtime = (router as any).makeRuntime(record, router.planRuntimeSpawn(record), "claude-opus-5", undefined);
    Object.assign(runtime, { connection, sessionId: "s1", profile: { ...(runtime as any).profile, harness: "claude" },
      sessionInfo: { sessionId: "s1", availableModels: [], availableModes: [], currentModeId: "auto" } });
    const pick = (mode: string | undefined) => {
      const fresh = read(store);
      const { mode: _mode, ...cfg } = fresh.cfg;
      store.upsert({ ...fresh.record, configJson: store.writeConfig({ ...cfg, ...(mode ? { mode } : {}) }) });
    };
    pick("bypassPermissions");
    await runtime.applyPermissionMode();
    expect(connection.setSessionMode).toHaveBeenLastCalledWith({ sessionId: "s1", modeId: "bypassPermissions" });
    pick(undefined);
    await runtime.applyPermissionMode();
    expect(connection.setSessionMode).toHaveBeenLastCalledWith({ sessionId: "s1", modeId: "default" });
    store.close();
  });

  it.each(["always", "ask"] as const)("uses the resolved %s policy for a fresh isolated Codex turn", async policy => {
    const { orch, store } = makeHarness();
    await acknowledgedHandler(interaction({ agent: "codex@local", permissions: policy }).i, () => (orch as any).cmdConfigSet(interaction({ agent: "codex@local", permissions: policy }).i));
    const bound = read(store);
    const modes = { sessionId: "bound-s1", ...structuredClone(CODEX_ACP_2_0_1_MODES) };
    store.upsert({ ...bound.record, acpSessionId: modes.sessionId,
      configJson: store.writeConfig({ ...bound.cfg, codexModes: modes }) }, { source: "fixture", cause: "set provider binding for test" });
    const connection = {
      newSession: vi.fn(async () => ({ sessionId: "isolated-s1", modes: structuredClone(CODEX_ACP_2_0_1_MODES),
        models: { currentModelId: "gpt-5.6-sol", availableModels: [] } })),
      setSessionMode: vi.fn(async () => ({})),
      prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
    };
    const start = vi.spyOn(AgentRuntime.prototype, "start").mockImplementation(async function () {
      Object.assign(this, { connection, promptCapabilities: {} });
    });
    const dispose = vi.spyOn(AgentRuntime.prototype, "dispose").mockResolvedValue(undefined);
    try {
      const result = await orch.injectTurn(read(store).record, "isolated check", {
        session: "isolated", profile: profiles[1], model: "gpt-5.6-sol", cwd: reposRoot,
      });
      expect(result.error).toBeUndefined();
      expect(connection.prompt).toHaveBeenCalledTimes(1);
      expect(connection.setSessionMode.mock.calls).toEqual(policy === "always"
        ? [[{ sessionId: "isolated-s1", modeId: "agent-full-access" }]] : []);
      expect(read(store).cfg.codexModes).toEqual(modes);
    } finally {
      start.mockRestore();
      dispose.mockRestore();
      store.close();
    }
  });

  it("uses the selected agent default model when model is omitted", async () => {
    const { orch, router, store, threadPresets } = makeHarness();
    await acknowledgedHandler(interaction({ agent: "codex@local" }).i, () => (orch as any).cmdConfigSet(interaction({ agent: "codex@local" }).i));
    const { record, cfg } = read(store);
    expect(record.agentId).toBe("codex");
    expect(cfg.model).toBeUndefined();
    expect(cfg.reasoningEffort).toBeUndefined();
    expect(threadPresets.get(THREAD)?.model).toBeUndefined();
    expect(threadPresets.get(THREAD)?.effort).toBeUndefined();
    expect(router.describeConfig(record).model.value).toBe("gpt-5.6-sol");
    expect(cfg.lastContextUsage).toBeUndefined();
    store.close();
  });

  it("writes an agent/model thread overlay so a locked channel preset cannot shadow the bulk set", async () => {
    const { orch, router, store, threadPresets } = makeHarness({
      channelPreset: {
        agent: { value: "claude" },
        model: { value: "claude-opus-5" },
        locked: true,
      },
    });
    await acknowledgedHandler(interaction({ agent: "codex@local", model: "gpt-5.4", effort: "high" }).i, () => (orch as any).cmdConfigSet(
      interaction({ agent: "codex@local", model: "gpt-5.4", effort: "high" }).i
    ));
    const record = read(store).record;
    expect(threadPresets.get(THREAD)?.agent?.value).toBe("codex");
    expect(threadPresets.get(THREAD)?.model?.value).toBe("gpt-5.4");
    expect(threadPresets.get(THREAD)?.effort?.value).toBe("high");
    expect(router.describeConfig(record).agent.value).toBe("codex");
    expect(router.describeConfig(record).model.value).toBe("gpt-5.4");
    expect(router.describeConfig(record).effort.value).toBe("high");
    store.close();
  });

  it("rolls the session row back when the thread overlay cannot be committed", async () => {
    const { orch, store } = makeHarness();
    (orch as any).configMutation.applyThreadOverlay = () => ({
      ok: false,
      error: "injected overlay failure",
    });
    const call = interaction({
      agent: "codex@local",
      model: "gpt-5.4",
      permissions: "always",
    });

    await acknowledgedHandler(call.i, () => (orch as any).cmdConfigSet(call.i));

    expect(call.edits.at(-1)).toMatch(/Could not update config: injected overlay failure/);
    const { record, cfg } = read(store);
    expect(record.agentId).toBe("claude");
    expect(record.acpSessionId).toBe("acp-old");
    expect(cfg.model).toBe("claude-opus-5");
    expect(cfg.permissionPolicy).toBe("ask");
    store.close();
  });

  it("refuses mixed JSON/named mode and unsupported effort without mutating", async () => {
    const { orch, store } = makeHarness();
    const mixed = interaction({ json: '{"model":"x"}', role: "qa" });
    await acknowledgedHandler(mixed.i, () => (orch as any).cmdConfigSet(mixed.i));
    expect(mixed.replies[0]).toMatch(/either `json:` or named fields/);
    expect(read(store).cfg.role).toBe("worker");

    const unsupported = interaction({ agent: "codex@local", effort: "ultra" });
    await acknowledgedHandler(unsupported.i, () => (orch as any).cmdConfigSet(unsupported.i));
    expect(unsupported.edits[0]).toMatch(/not supported by `codex\/gpt-5\.6-sol`/);
    expect(read(store).record.agentId).toBe("claude");
    store.close();
  });

  it("keeps JSON as full replacement mode and acknowledges before invalidation", async () => {
    const { orch, store } = makeHarness();
    const call = interaction({ json: '{"role":"planner","permissionPolicy":"deny"}' });
    await acknowledgedHandler(call.i, () => (orch as any).cmdConfigSet(call.i));
    expect(call.order[0]).toBe("defer");
    expect(call.edits.at(-1)).toMatch(/Config replaced/);
    const { record, cfg } = read(store);
    expect(record.acpSessionId).toBe("acp-old");
    expect(cfg).toEqual({ role: "planner", permissionPolicy: "deny", model: "claude-opus-5", reasoningEffort: "default" });
    store.close();
  });

  const saveJson = async (h: ReturnType<typeof makeHarness>, json: Record<string, unknown>) => {
    const call = interaction({ json: JSON.stringify(json) });
    await acknowledgedHandler(call.i, () => (h.orch as any).cmdConfigSet(call.i));
    return call.edits.at(-1)!;
  };
  const replaced = "Config replaced; next turn starts a fresh runtime.";

  it("says when the thread preset hides a model and effort saved as JSON (#1285)", async () => {
    const h = makeHarness();
    h.threadPresets.set(THREAD, { model: { value: "claude-opus-5" }, effort: { value: "high" } });

    expect(await saveJson(h, { model: "gpt-5.4", reasoningEffort: "low" })).toBe(
      `${replaced}\n` +
        "⚠️ The saved model `gpt-5.4` has no effect right now. The thread preset sets model `claude-opus-5`, " +
        "which overrides it.\n" +
        "⚠️ The saved effort `low` has no effect right now. The thread preset sets effort `high`, " +
        "which overrides it.\n" +
        "Clearing those thread settings with `inherit` also discards the saved values."
    );
    // The wording changes nothing: the JSON is stored and the preset still wins.
    expect(read(h.store).cfg).toMatchObject({ model: "gpt-5.4", reasoningEffort: "low" });
    expect(h.router.describeConfig(read(h.store).record)).toMatchObject({
      model: { value: "claude-opus-5" }, effort: { value: "high" },
    });
    h.store.close();
  });

  it("names the channel preset, and mentions `inherit` only for the thread value (#1285)", async () => {
    const h = makeHarness({ channelPreset: { model: { value: "claude-opus-5" } } });
    const channelLine = "⚠️ The saved model `gpt-5.4` has no effect right now. The channel preset sets model " +
      "`claude-opus-5`, which overrides it.";
    expect(await saveJson(h, { model: "gpt-5.4" })).toBe(`${replaced}\n${channelLine}`);

    h.threadPresets.set(THREAD, { effort: { value: "high" } });
    expect(await saveJson(h, { model: "gpt-5.4", reasoningEffort: "low" })).toBe(
      `${replaced}\n${channelLine}\n` +
        "⚠️ The saved effort `low` has no effect right now. The thread preset sets effort `high`, which overrides it.\n" +
        "Clearing that thread setting with `inherit` also discards the saved value."
    );
    h.store.close();
  });

  it("does discard the saved value when the thread setting is cleared with `inherit` (#1285)", async () => {
    const h = makeHarness();
    const pin = interaction({ model: "claude-opus-5" });
    await acknowledgedHandler(pin.i, () => (h.orch as any).cmdConfigSet(pin.i));
    expect(await saveJson(h, { model: "gpt-5.4" })).toBe(
      `${replaced}\n` +
        "⚠️ The saved model `gpt-5.4` has no effect right now. The thread preset sets model `claude-opus-5`, " +
        "which overrides it.\n" +
        "Clearing that thread setting with `inherit` also discards the saved value."
    );
    const clear = interaction({ model: "inherit" });
    await (h.orch as any).configUi.ready;
    await acknowledgedHandler(clear.i, () => (h.orch as any).tryScopedConfigField(clear.i, "model", "model"));
    expect(read(h.store).cfg.model).toBeUndefined();
    h.store.close();
  });

  it("warns only about the saved values that are not the ones in use (#1285)", async () => {
    const h = makeHarness();
    h.threadPresets.set(THREAD, { model: { value: "claude-opus-5" }, effort: { value: "high" } });

    // Saved model matches the pin, and no effort was typed.
    expect(await saveJson(h, { model: "claude-opus-5", role: "qa" })).toBe(replaced);
    const effortOnly = await saveJson(h, { model: "claude-opus-5", reasoningEffort: "low" });
    expect(effortOnly).toContain("saved effort `low` has no effect");
    expect(effortOnly).not.toContain("saved model");
    expect(await saveJson(h, { reasoningEffort: "high" })).toBe(replaced);
    h.store.close();
  });

  it("applies an explicit host binding through the same agent autocomplete value", async () => {
    const { orch, store, threadPresets } = makeHarness();
    const call = interaction({ agent: "codex@mac" });
    await acknowledgedHandler(call.i, () => (orch as any).cmdConfigSet(call.i));
    expect(call.edits.at(-1)).toMatch(/Updated `agent`/);
    expect(read(store).record.agentId).toBe("codex");
    expect(read(store).record.acpSessionId).toBe("");
    expect(threadPresets.get(THREAD)?.location).toBe("mac");
    expect(threadPresets.get(THREAD)?.agent?.value).toBe("codex");
    store.close();
  });

  it("rebuild:true after a model/repo patch invokes Rebuild once and does not Discord-rename from repo", async () => {
    const { orch, store } = makeHarness();
    const rebuild = vi.fn(async (args: { record: { repoPath: string | null; agentId: string } }) => {
      expect(args.record.repoPath).toBe(path.join(reposRoot, "alpha"));
      return {
        newSessionId: "acp-rebuilt",
        attachment: { attached: true, reason: "swapped" },
        seed: { text: "discord-history" },
        destination: { agentId: "claude", model: "gpt-5.4", contextWindow: 200_000 },
      };
    });
    (orch as any).reconstructSessionFromDiscord = rebuild;
    const flushIdentity = (orch as any).identityEffects.flush as ReturnType<typeof vi.fn>;

    const call = interaction({ model: "gpt-5.4", repo: "alpha" }, { rebuild: true });
    await acknowledgedHandler(call.i, () => (orch as any).cmdConfigSet(call.i));

    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(call.edits.at(-1)).toMatch(/Updated `model`, `repo`/);
    expect(call.edits.at(-1)).toMatch(/Rebuilt from Discord/);
    expect(call.edits.at(-1)).toMatch(/gpt-5\.4/);
    expect(call.edits.at(-1)).toMatch(/window 200000/);
    expect(read(store).cfg.model).toBe("gpt-5.4");
    expect(read(store).record.repoPath).toBe(path.join(reposRoot, "alpha"));
    expect(flushIdentity).toHaveBeenCalled();
    store.close();
  });

  it("rebuild:true with no other fields still Rebuilds when the command succeeds", async () => {
    const { orch, store } = makeHarness();
    const rebuild = vi.fn(async () => ({
      newSessionId: "acp-rebuilt",
      attachment: { attached: true, reason: "swapped" },
      seed: { text: "discord-history" },
      destination: { agentId: "claude", model: "claude-opus-5", contextWindow: 1_000_000 },
    }));
    (orch as any).reconstructSessionFromDiscord = rebuild;

    const empty = interaction({});
    await acknowledgedHandler(empty.i, () => (orch as any).cmdConfigSet(empty.i));
    expect(empty.replies[0]).toMatch(/at least one named field/);
    expect(rebuild).not.toHaveBeenCalled();

    const call = interaction({}, { rebuild: true });
    await acknowledgedHandler(call.i, () => (orch as any).cmdConfigSet(call.i));
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(call.order[0]).toBe("defer");
    expect(call.edits.at(-1)).toMatch(/Rebuilt from Discord/);
    expect(call.edits.at(-1)).toMatch(/claude-opus-5/);
    expect(read(store).record.agentId).toBe("claude");
    store.close();
  });

  it("does not Rebuild when the set is refused", async () => {
    const { orch, store } = makeHarness();
    const rebuild = vi.fn();
    (orch as any).reconstructSessionFromDiscord = rebuild;
    const call = interaction({ agent: "nope" }, { rebuild: true });
    await acknowledgedHandler(call.i, () => (orch as any).cmdConfigSet(call.i));
    expect(call.edits.at(-1)).toMatch(/Unknown agent/);
    expect(rebuild).not.toHaveBeenCalled();
    expect(read(store).record.agentId).toBe("claude");
    store.close();
  });
});

describe("configured /seam new (#294)", () => {
  it.each([
    { effort: "default" }, { card: "default" }, { gif: "default" }, { role: "auto" }, { effort: "low" },
  ])("validates and binds the requested host's repo with $effort $card $gif $role", async clearing => {
    const remoteRoot = "/Users/jessebulpitt/Projects";
    const h = makeHarness({ remote: { root: remoteRoot } });
    try {
      const call = interaction({ name: "barclays", agent: "codex@macbook-air", model: "gpt-5.4",
        repo: `${remoteRoot}/barclays`, ...clearing });
      await acknowledgedHandler(call.i, () => (h.orch as any).cmdNew(call.i));
      expect(call.edits.at(-1)).toMatch(/Created and configured thread/);
      expect(h.created).toHaveLength(1);
      const record = h.store.get(`discord:${NEW_THREAD}`)!;
      expect(h.router.describeConfig(record)).toMatchObject({ agent: { value: "codex" },
        location: { value: "macbook-air" }, cwd: { value: `${remoteRoot}/barclays` } });
      expect(record.acpSessionId).toBe("");
    } finally { h.store.close(); }
  });

  it("reports the requested remote host's missing hello root before creating a thread", async () => {
    const h = makeHarness({ remote: {} });
    try {
      const call = interaction({ name: "barclays", agent: "codex@macbook-air", model: "gpt-5.4",
        effort: "default", repo: "/Users/jessebulpitt/Projects/barclays" });
      await acknowledgedHandler(call.i, () => (h.orch as any).cmdNew(call.i));
      expect(call.edits.at(-1)).toContain("Host `macbook-air` did not report a workspace root.");
      expect(h.created).toHaveLength(0);
      expect(h.store.get(`discord:${NEW_THREAD}`)).toBeNull();
    } finally { h.store.close(); }
  });

  it("reaches the same durable end state as create followed by config set", async () => {
    const fields = {
      agent: "codex@local",
      model: "gpt-5.4",
      effort: "high",
      repo: "alpha",
      role: "qa",
      permissions: "always",
      card: "simple",
      gif: "on",
    };
    const oneCall = makeHarness();
    await acknowledgedHandler(interaction({ name: "one-call", ...fields }).i, () => (oneCall.orch as any).cmdNew(interaction({ name: "one-call", ...fields }).i));
    const oneRecord = oneCall.store.get(`discord:${NEW_THREAD}`)!;
    const oneOverlay = oneCall.threadPresets.get(NEW_THREAD);

    const twoCalls = makeHarness();
    (twoCalls.orch as any).openConfigEditorCard = vi.fn(async () => true);
    await acknowledgedHandler(interaction({ name: "two-calls" }).i, () => (twoCalls.orch as any).cmdNew(interaction({ name: "two-calls" }).i));
    await acknowledgedHandler(interaction(fields, {}, { channelId: NEW_THREAD }).i, () => (twoCalls.orch as any).cmdConfigSet(
      interaction(fields, {}, { channelId: NEW_THREAD }).i
    ));
    const twoRecord = twoCalls.store.get(`discord:${NEW_THREAD}`)!;
    const twoOverlay = twoCalls.threadPresets.get(NEW_THREAD);

    expect({
      agentId: oneRecord.agentId,
      acpSessionId: oneRecord.acpSessionId,
      repoPath: oneRecord.repoPath,
      cfg: oneCall.store.readConfig(oneRecord),
      overlay: oneOverlay,
    }).toEqual({
      agentId: twoRecord.agentId,
      acpSessionId: twoRecord.acpSessionId,
      repoPath: twoRecord.repoPath,
      cfg: twoCalls.store.readConfig(twoRecord),
      overlay: twoOverlay,
    });
    oneCall.store.close();
    twoCalls.store.close();
  });

  it("applies every named field before one final naming pass without starting or invalidating a runtime", async () => {
    const { orch, router, store, created, addedMembers, flushIdentity } = makeHarness();
    const invalidate = vi.spyOn(router, "invalidate");
    const getOrStart = vi.spyOn(router, "getOrStartRuntime");
    const realFlush = flushIdentity.getMockImplementation()!;
    flushIdentity.mockImplementationOnce(async (sessionId: string) => {
      const effective = router.describeConfig(store.get(sessionId)!);
      expect(effective.agent.value).toBe("codex");
      expect(effective.model.value).toBe("gpt-5.4");
      expect(effective.effort.value).toBe("high");
      expect(effective.role.value).toBe("qa");
      await realFlush(sessionId);
    });
    const call = interaction({
      name: "investigation",
      agent: "codex@local",
      model: "gpt-5.4",
      effort: "high",
      repo: "alpha",
      role: "qa",
      permissions: "always",
      card: "simple",
      gif: "on",
    });

    await acknowledgedHandler(call.i, () => (orch as any).cmdNew(call.i));

    expect(created).toEqual([
      { parent: { platform: "discord", id: THREAD }, name: "investigation" },
    ]);
    expect(addedMembers).toEqual([
      { channel: { platform: "discord", id: NEW_THREAD, parentId: PARENT }, userId: USER },
    ]);
    const record = store.get(`discord:${NEW_THREAD}`)!;
    const cfg = store.readConfig(record);
    expect(record.agentId).toBe("codex");
    expect(record.acpSessionId).toBe("");
    expect(record.repoPath).toBe(path.join(reposRoot, "alpha"));
    expect(cfg).toMatchObject({
      model: "gpt-5.4",
      reasoningEffort: "high",
      role: "qa",
      permissionPolicy: "always",
      statusCardStyle: "simple",
      simpleCardGif: true,
      sessionCwdExplicit: true,
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(getOrStart).not.toHaveBeenCalled();
    expect(flushIdentity).toHaveBeenCalledTimes(1);
    expect(call.edits.at(-1)).toContain(`Created and configured thread <#${NEW_THREAD}>`);
    expect(call.edits.at(-1)).toContain("agent `codex`, model `gpt-5.4`, effort `high`");
    store.close();
  });

  it("uses the destination parent defaults rather than the invoking thread session", async () => {
    const { orch, router, store } = makeHarness({
      channelPreset: {
        agent: { value: "codex" },
        model: { value: "gpt-5.6-sol" },
        effort: { value: "high" },
      },
    });
    const call = interaction({ role: "worker" });

    await acknowledgedHandler(call.i, () => (orch as any).cmdNew(call.i));

    const record = store.get(`discord:${NEW_THREAD}`)!;
    const effective = router.describeConfig(record);
    expect(effective.agent.value).toBe("codex");
    expect(effective.model.value).toBe("gpt-5.6-sol");
    expect(effective.effort.value).toBe("high");
    expect(effective.role.value).toBe("worker");
    store.close();
  });

  it("refuses the same invalid request as config set before creating anything", async () => {
    const { orch, store, created } = makeHarness();
    const newCall = interaction({ agent: "codex@mac", effort: "ultra" });
    const setCall = interaction({ agent: "codex@mac", effort: "ultra" });

    await acknowledgedHandler(newCall.i, () => (orch as any).cmdNew(newCall.i));
    await acknowledgedHandler(setCall.i, () => (orch as any).cmdConfigSet(setCall.i));

    expect(newCall.edits.at(-1)).toBe(setCall.edits.at(-1));
    expect(created).toEqual([]);
    expect(store.get(`discord:${NEW_THREAD}`)).toBeNull();
    store.close();
  });

  it("rejects JSON/named mixing and invalid JSON shape before thread creation", async () => {
    const { orch, store, created } = makeHarness();
    const mixed = interaction({ json: '{"model":"gpt-5.4"}', role: "qa" });
    await acknowledgedHandler(mixed.i, () => (orch as any).cmdNew(mixed.i));
    expect(mixed.edits.at(-1)).toBe("Use either `json:` or named fields, not both.");

    const invalid = interaction({ json: '{"permissionPolicy":"sometimes"}' });
    await acknowledgedHandler(invalid.i, () => (orch as any).cmdNew(invalid.i));
    expect(invalid.edits.at(-1)).toMatch(/Invalid JSON.*permissionPolicy/);
    const invalidSet = interaction({ json: '{"permissionPolicy":"sometimes"}' });
    await acknowledgedHandler(invalidSet.i, () => (orch as any).cmdConfigSet(invalidSet.i));
    expect(invalid.edits.at(-1)).toBe(invalidSet.edits.at(-1));
    expect(created).toEqual([]);
    expect(store.get(`discord:${NEW_THREAD}`)).toBeNull();
    store.close();
  });

  it("says tool lists are gone when config JSON still sends one (#1498)", async () => {
    const { orch, store, created } = makeHarness();
    const call = interaction({ json: '{"availableTools":["Read"]}' });
    await acknowledgedHandler(call.i, () => (orch as any).cmdConfigSet(call.i));
    expect(call.edits.at(-1)).toContain("`availableTools` is no longer supported");
    expect(created).toEqual([]);
    store.close();
  });

  it("supports JSON replacement and named clearing semantics", async () => {
    const jsonHarness = makeHarness();
    const jsonCall = interaction({
      json: '{"model":"claude-opus-5","reasoningEffort":"high","role":"planner","permissionPolicy":"deny"}',
    });
    await acknowledgedHandler(jsonCall.i, () => (jsonHarness.orch as any).cmdNew(jsonCall.i));
    const jsonRecord = jsonHarness.store.get(`discord:${NEW_THREAD}`)!;
    expect(jsonHarness.store.readConfig(jsonRecord)).toMatchObject({
      model: "claude-opus-5",
      reasoningEffort: "high",
      role: "planner",
      permissionPolicy: "deny",
    });
    jsonHarness.store.close();

    const clearHarness = makeHarness({
      channelPreset: {
        role: { value: "inherited-role" },
        statusCardStyle: { value: "simple" },
        simpleCardGif: { value: true },
      },
    });
    const clearCall = interaction({ role: "auto", card: "default", gif: "default" });
    await acknowledgedHandler(clearCall.i, () => (clearHarness.orch as any).cmdNew(clearCall.i));
    const clearRecord = clearHarness.store.get(`discord:${NEW_THREAD}`)!;
    const clearCfg = clearHarness.store.readConfig(clearRecord);
    expect(clearCfg.role).toBeUndefined();
    expect(clearCfg.statusCardStyle).toBeUndefined();
    expect(clearCfg.simpleCardGif).toBeUndefined();
    const effective = clearHarness.router.describeConfig(clearRecord);
    expect(effective.role.value).toBe("inherited-role");
    expect(effective.statusCardStyle.value).toBe("simple");
    expect(effective.simpleCardGif.value).toBe(true);
    clearHarness.store.close();
  });

  it("tells /seam new when the channel preset hides the JSON model (#1285)", async () => {
    const h = makeHarness({ channelPreset: { model: { value: "claude-opus-5" } } });
    const call = interaction({ json: '{"model":"gpt-5.4"}' });
    await acknowledgedHandler(call.i, () => (h.orch as any).cmdNew(call.i));
    expect(call.edits.at(-1)).toMatch(/^Created and configured thread .* Effective: .*model `claude-opus-5`/);
    expect(call.edits.at(-1)).toContain(
      "\n⚠️ The saved model `gpt-5.4` has no effect right now. The channel preset sets model `claude-opus-5`, " +
        "which overrides it."
    );
    h.store.close();
  });

  it("retains a created thread but rolls back and reports actual state on a mid-apply failure", async () => {
    const { orch, router, store, created, addedMembers, flushIdentity } = makeHarness();
    (orch as any).configMutation.applyThreadOverlay = () => ({
      ok: false,
      error: "injected overlay failure",
    });
    const call = interaction({ agent: "codex@local", model: "gpt-5.4", permissions: "always", "queue-mode": "on" });

    await acknowledgedHandler(call.i, () => (orch as any).cmdNew(call.i));

    expect(created).toHaveLength(1);
    expect(addedMembers).toEqual([{ channel: { platform: "discord", id: NEW_THREAD, parentId: PARENT }, userId: USER }]);
    const record = store.get(`discord:${NEW_THREAD}`)!;
    const effective = router.describeConfig(record);
    expect(record.agentId).toBe("claude");
    expect(effective.model.value).toBe("claude-opus-5");
    expect(effective.permission.value).toBe("ask");
    expect(store.readConfig(record).messagesWhileBusy).toBeUndefined();
    expect(call.edits.at(-1)).toMatch(
      /Created thread <#444444444444444444>, but configuration was not applied: injected overlay failure.*Actual: agent `claude`/
    );
    expect(flushIdentity).not.toHaveBeenCalled();
    store.close();
  });

  it("rejects rebuild:true before creation while rebuild:false remains inert", async () => {
    const rejected = makeHarness();
    const rebuild = interaction({ name: "no-clone" }, { rebuild: true });
    await acknowledgedHandler(rebuild.i, () => (rejected.orch as any).cmdNew(rebuild.i));
    expect(rebuild.replies.at(-1)).toMatch(/requires an existing thread with Discord history/);
    expect(rejected.created).toEqual([]);
    rejected.store.close();

    const inert = makeHarness();
    const ordinary = interaction({ name: "ordinary" }, { rebuild: false });
    (inert.orch as any).openConfigEditorCard = vi.fn(async () => true);
    await acknowledgedHandler(ordinary.i, () => (inert.orch as any).cmdNew(ordinary.i));
    expect(inert.created).toHaveLength(1);
    expect((inert.orch as any).openConfigEditorCard).toHaveBeenCalledTimes(1);
    inert.store.close();
  });

  it("keeps config authorization on the production slash path", async () => {
    const { orch, store, created } = makeHarness();
    (orch as any).config.SEAM_PARTICIPANT_USER_IDS = new Set([USER]);
    const call = interaction({ agent: "codex@local" });

    await orch.handleSlashInteraction(call.i as any);

    expect(call.replies.at(-1)).toContain("admin setting");
    expect(created).toEqual([]);
    expect(store.get(`discord:${NEW_THREAD}`)).toBeNull();
    store.close();
  });

  it("reports a Discord creation failure without claiming a thread exists", async () => {
    const { orch, store, created } = makeHarness();
    (orch as any).adapter.createThread = vi.fn(async () => {
      throw new Error("Discord unavailable");
    });
    const call = interaction({ agent: "codex@local" });

    await acknowledgedHandler(call.i, () => (orch as any).cmdNew(call.i));

    expect(call.edits.at(-1)).toBe("Could not create thread: Discord unavailable");
    expect(created).toEqual([]);
    expect(store.get(`discord:${NEW_THREAD}`)).toBeNull();
    store.close();
  });
});

describe("a saved effort the model in use cannot run (#1456)", () => {
  const set = async (h: ReturnType<typeof makeHarness>, values: Record<string, string>, method = "cmdConfigSet") => {
    const call = interaction(values);
    await acknowledgedHandler(call.i, () => (h.orch as any)[method](call.i));
    return call.replies.at(-1) ?? "";
  };
  const maxOnGpt = { json: JSON.stringify({ model: "gpt-5.4", reasoningEffort: "max" }) };
  const refusal = (source: string) => "Effort `max` is not supported by `claude/claude-opus-5`. " +
    "Choose `default`, `low`, `high`. `claude-opus-5` is the model that would be in use, " +
    `from the ${source}. Nothing was saved.`;
  const saved = (h: ReturnType<typeof makeHarness>) =>
    ({ record: read(h.store).record, thread: h.threadPresets.get(THREAD), file: fs.readFileSync(h.presetsFile, "utf8") });
  const starts = (h: ReturnType<typeof makeHarness>) => h.router.planRuntimeSpawn(read(h.store).record);

  it.each(["thread pin", "thread preset", "channel preset"] as const)(
    "refuses JSON when the %s keeps a model without that effort", async kind => {
      const h = makeHarness({ catalog: await maxEffortCatalog(),
        ...(kind === "channel preset" ? { channelPreset: { model: { value: "claude-opus-5" } } } : {}) });
      if (kind === "thread pin") await set(h, { model: "claude-opus-5" });
      if (kind === "thread preset") h.threadPresets.set(THREAD, { model: { value: "claude-opus-5" } });
      const before = saved(h);
      expect(await set(h, maxOnGpt)).toBe(refusal(kind === "channel preset" ? "channel preset" : "thread preset"));
      expect(saved(h)).toEqual(before);
      expect(() => starts(h)).not.toThrow();
      h.store.close();
    });

  it("refuses /seam new JSON before creating the thread", async () => {
    const h = makeHarness({ catalog: await maxEffortCatalog(), channelPreset: { model: { value: "claude-opus-5" } } });
    expect(await set(h, maxOnGpt, "cmdNew")).toBe(refusal("channel preset"));
    expect(h.created).toHaveLength(0);
    h.store.close();
  });

  it("saves JSON when a preset effort the model can run is the one in use", async () => {
    const h = makeHarness({ catalog: await maxEffortCatalog() });
    h.threadPresets.set(THREAD, { model: { value: "claude-opus-5" }, effort: { value: "high" } });
    expect(await set(h, maxOnGpt)).toContain("Config replaced");
    expect(read(h.store).cfg.reasoningEffort).toBe("max");
    expect(starts(h).model).toBe("claude-opus-5");
    h.store.close();
  });

  it("lets through a pinned model the catalog does not know", async () => {
    const h = makeHarness({ catalog: await maxEffortCatalog() });
    h.threadPresets.set(THREAD, { model: { value: "claude-unlisted" } });
    expect(await set(h, maxOnGpt)).toContain("Config replaced");
    expect(starts(h)).toMatchObject({ model: "claude-unlisted", effort: "max" });
    h.store.close();
  });

  it.each([
    [{ model: "inherit" }], [{ model: "inherit", effort: "max" }],
  ])("refuses %j, keeping the pin and effort", async values => {
    const h = makeHarness({ catalog: await maxEffortCatalog() });
    await set(h, { model: "gpt-5.4", effort: "max" });
    const before = saved(h);
    expect(await set(h, values)).toBe(`Could not update config: ${refusal("default")}`);
    expect(saved(h)).toEqual(before);
    expect(starts(h).model).toBe("gpt-5.4");
    h.store.close();
  });

  it.each([
    ["inherit", undefined], ["auto", "auto"], ["High", "high"],
  ])("accepts model:inherit with effort:%s over a saved max", async (effort, stored) => {
    const h = makeHarness({ catalog: await maxEffortCatalog() });
    await set(h, { model: "gpt-5.4", effort: "max" });
    expect(await set(h, { model: "inherit", effort })).toContain("Updated");
    expect(h.threadPresets.get(THREAD)?.effort?.value).toBe(stored);
    expect(() => starts(h)).not.toThrow();
    h.store.close();
  });

  it("does not block other settings on a thread that already cannot start", async () => {
    const h = makeHarness({ catalog: await maxEffortCatalog() });
    const { record, cfg } = read(h.store);
    h.store.upsert({ ...record, configJson: h.store.writeConfig({ ...cfg, reasoningEffort: "max" }) });
    expect(await set(h, { "queue-mode": "on" })).toContain("Updated");
    expect(await set(h, { effort: "inherit" })).toContain("Updated");
    expect(() => starts(h)).not.toThrow();
    h.store.close();
  });
});

describe("a saved effort the model in use lacks, at start (#1465)", () => {
  const set = async (h: ReturnType<typeof makeHarness>, values: Record<string, string>) => {
    const call = interaction(values);
    await acknowledgedHandler(call.i, () => (h.orch as any).cmdConfigSet(call.i));
    return call.replies.at(-1) ?? "";
  };
  const record = (h: ReturnType<typeof makeHarness>) => read(h.store).record;
  const describe_ = (h: ReturnType<typeof makeHarness>) => h.router.describeConfig(record(h));
  const saveEffort = (h: ReturnType<typeof makeHarness>, reasoningEffort: string) =>
    h.store.upsert({ ...record(h), configJson: h.store.writeConfig({ ...read(h.store).cfg, reasoningEffort }) });
  /** A thread following its channel's `gpt-5.4`, with its own effort `max`. */
  const following = async () => {
    const h = makeHarness({ catalog: await maxEffortCatalog(), channelPreset: { model: { value: "gpt-5.4" } } });
    await set(h, { effort: "max" });
    return h;
  };

  it("starts on the default after a channel model change and returns to the saved level", async () => {
    const h = await following();
    expect(await set(h, { scope: "channel", model: "claude-opus-5" })).toContain("Channel default updated");
    expect(describe_(h).effort).toMatchObject({ value: "max", source: "session config" });
    expect(h.router.planRuntimeSpawn(record(h))).toMatchObject({ model: "claude-opus-5", effort: undefined,
      effortFallback: { model: "claude-opus-5", saved: "max", used: "default" } });
    expect(read(h.store).cfg.reasoningEffort).toBe("max");

    await set(h, { scope: "channel", model: "gpt-5.4" });
    expect(h.router.planRuntimeSpawn(record(h))).toMatchObject({ effort: "max" });
    expect(h.router.planRuntimeSpawn(record(h)).effortFallback).toBeUndefined();
    h.store.close();
  });

  it("sends the saved level through while the catalog is stale", async () => {
    let online = true;
    const h = makeHarness({ catalog: await maxEffortCatalog({ isOnline: () => online }) });
    await set(h, { model: "claude-opus-5" });
    saveEffort(h, "max");
    online = false;
    const plan = h.router.planRuntimeSpawn(record(h));
    expect(plan).toMatchObject({ model: "claude-opus-5", effort: "max" });
    expect(plan.effortFallback).toBeUndefined();
    online = true;
    expect(h.router.planRuntimeSpawn(record(h)).effortFallback).toMatchObject({ saved: "max" });
    h.store.close();
  });

  it("counts choosing default over the unusable saved level as a change", async () => {
    const h = await following();
    await set(h, { scope: "channel", model: "claude-opus-5" });
    const planned = await (h.orch as any).getRuntimeTransition().prepareSelection(record(h), { effort: "default" });
    expect(planned.plannedChanges.effort.changed).toBe(true);
    await set(h, { effort: "default" });
    await set(h, { scope: "channel", model: "gpt-5.4" });
    // Choosing default clears the pin, so `max` does not come back with the old model.
    expect(read(h.store).cfg.reasoningEffort).toBeUndefined();
    expect(describe_(h).effort.value).not.toBe("max");
    h.store.close();
  });

  it("moves the same agent to a host that has the saved level", async () => {
    const h = makeHarness({ catalog: await maxEffortCatalog({ fullHost: "macbook-air" }), remote: {} });
    saveEffort(h, "max");
    const channel = { platform: "discord", id: THREAD, parentId: PARENT };
    const move = (id: string) => (h.orch as any).getRuntimeTransition()
      .applyAgentChange(channel, record(h), id, { id: USER, name: "fixture" }, async () => {});

    expect(await move("claude@macbook-air")).toMatchObject({ ok: true });
    expect(describe_(h)).toMatchObject({ location: { value: "macbook-air" }, effort: { value: "max" } });
    expect(h.router.planRuntimeSpawn(record(h)).effort).toBe("max");
    // Moving to a host without the level is refused, as before.
    expect(await move("claude@local")).toMatchObject({ ok: false, error: expect.stringContaining('effort "max"') });
    h.store.close();
  });

  it("restarts the agent for a live model switch to a model without the level", async () => {
    const h = makeHarness({ catalog: await maxEffortCatalog({ liveSwitch: true }),
      channelPreset: { model: { value: "gpt-5.4" } } });
    await set(h, { effort: "max" });
    const before = describe_(h);
    await set(h, { scope: "channel", model: "claude-opus-5" });
    expect(describe_(h)).toMatchObject({ model: { value: "claude-opus-5" }, effort: { value: "max" } });
    const invalidate = vi.spyOn(h.router, "invalidate").mockResolvedValue(undefined as never);
    await h.router.applySavedRuntimeSelection(record(h), before);
    expect(invalidate).toHaveBeenCalledWith(record(h).id, { clearAcpSession: false });
    h.store.close();
  });

  it("saves a live Fast toggle without resolving the level the model lacks", async () => {
    const h = makeHarness({ catalog: await maxEffortCatalog() });
    await set(h, { model: "claude-opus-5" });
    saveEffort(h, "max");
    vi.spyOn(h.router, "getProfile").mockReturnValue({ ...profiles[0], fastMode: { applicationMode: "live" } } as never);
    vi.spyOn(h.router, "getRuntime").mockReturnValue({} as never);
    const now = describe_(h);
    const before = { ...now, fastMode: { ...now.fastMode, value: !now.fastMode.value } };
    await expect(h.router.applySavedRuntimeSelection(record(h), before)).resolves.toBeUndefined();
    h.store.close();
  });

  it("re-attaches a process running a level the catalog no longer lists", async () => {
    const h = makeHarness({ catalog: await maxEffortCatalog() });
    const started = { version: 2 as const, agent: "claude", location: "local", session: "live",
      model: "claude-opus-5", effort: "max", cwd: reposRoot, config: "" };
    expect(h.router.planRuntimeSpawn(record(h), true, started).effort).toBeUndefined();
    h.store.close();
  });
});
