import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { BridgeHub } from "../packages/core/src/core/bridge-hub.js";
import { planIsolatedBridgeSpawn } from "../packages/core/src/core/location-bind.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { pino } from "pino";
import type { AgentAdapter } from "@seam/adapters";
import { PresetsFileSchema, type ChannelPreset, type Config, type ThreadPreset } from "../packages/core/src/config.js";
import { CONFIG_SET_FIELD_NAMES, createConfigFacades, type ConfigSetRequest } from "../packages/core/src/core/config-apply-plan.js";
import { ConfigMutationService } from "../packages/core/src/core/config-mutation.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { snapshotFromDescribe, type DraftOverlay, type ThreadConfigDraft } from "../packages/core/src/platforms/discord/config-editor.js";
import { saveConfigEditorCard } from "../packages/core/src/plugins/config-ui/view.js";
import { attachCompactedSession } from "../packages/core/src/core/session-actions.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { localBridgeHub, localBridgeWiring } from "./local-bridge-fixture.js";

// Only the provider boundary is synthetic; Save, overlays, audits and runtime
// acquisition use their production implementations.
vi.mock("../packages/core/src/agents/agent-runtime.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../packages/core/src/agents/agent-runtime.js")>();
  return { ...actual, AgentRuntime: class {
    modelOverride?: string;
    effortOverride?: string;
    disposed = false;
    disposeCalls = 0;
    busy = false;
    lastActivityAtMs = Date.now();
    sessionId = "";
    sessionCwd = "";
    finishPrompt?: () => void;
    rejectPrompt?: (err: Error) => void;
    constructor(readonly options: { profile: AgentAdapter }) {}
    async start() {}
    async detach() {}
    releaseRecovery() {}
    attachRecovery(_child: unknown, sessionId: string) { this.sessionId = sessionId; }
    getSlot() { return undefined; }
    sendBeforeNextPrompt() {}
    getPromptCapabilities() { return undefined; }
    markActivity() { this.lastActivityAtMs = Date.now(); }
    async loadSession(input: { sessionId: string; cwd: string }) { this.sessionId = input.sessionId; this.sessionCwd = input.cwd; }
    async newSession(input: { cwd: string }) { this.sessionCwd = input.cwd; this.sessionId = `fresh-${this.options.profile.id}`; return { sessionId: this.sessionId }; }
    getSessionInfo() { return { sessionId: this.sessionId, currentModelId: this.modelOverride }; }
    async dispose() {
      this.disposeCalls++;
      this.disposed = true;
      this.rejectPrompt?.(new Error("provider disposed during prompt"));
    }
    async prompt() {
      this.busy = true;
      try {
        await new Promise<void>((resolve, reject) => {
          this.finishPrompt = resolve;
          this.rejectPrompt = reject;
        });
        return {
          stopReason: "end_turn", cancelled: false,
          agent: this.options.profile.id, model: this.modelOverride, effort: this.effortOverride,
        };
      } finally {
        this.busy = false;
        this.finishPrompt = this.rejectPrompt = undefined;
      }
    }
    async setModel(model: string) { this.modelOverride = model; }
    async setConfigOption(_id: string, value: string) { this.effortOverride = value; }
    // These rejections carry no agent error code, so they propagate.
    async applyEffort(id: string, value: string) { await this.setConfigOption(id, value); }
    fast = false;
    getFastModeOutcome() { return { requested: this.fast, applied: this.fast }; }
    getConfigSelectValues(id: string) { return id === "fast-mode" ? ["off", "on"] : []; }
    async setFastMode(value: boolean) { this.fast = value; }
    async applyPermissionMode() {}
  } };
});

const logger = pino({ level: "silent" });
const actor = { id: "operator", name: "Operator" };
const threadId = "111111111111111111";
const parentRef = "222222222222222222";
const profiles = ["claude", "codex", "ollama-cloud", "copilot", "agy", "native-agy"].map(id => ({
  id, defaultModel: "old", staticModels: ["old", "new"].map(modelId => ({ modelId, name: modelId })),
  effort: id === "copilot" || id === "codex"
    ? { mechanism: "configOption", configId: "effort", levels: ["low", "high"] }
    : { mechanism: "meta", levels: ["low", "high"] },
  ...(id === "agy" || id === "native-agy" ? { harness: "agy" } : {}),
  ...(id === "codex" ? { fastMode: { configId: "fast-mode", onValue: "on", offValue: "off", applicationMode: "live" } } : {}),
  ...(id === "claude" ? { fastMode: { configId: "fast", onValue: "on", offValue: "off" } } : {}),
})) as unknown as AgentAdapter[];
let dir: string;
let store: SessionStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-editor-runtime-"));
  store = new SessionStore(path.join(dir, "seam.db"));
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function fixture(agent = "claude", realHosts = false, initialCwd?: string) {
  const modelCatalog = fixtureModelCatalog(profiles);
  const channelPresets = new Map<string, ChannelPreset>();
  const initialPresets = { channels: {}, threads: initialCwd ? { [threadId]: { cwd: { value: initialCwd } } } : {} };
  const threadPresets = new Map<string, ThreadPreset>(Object.entries(PresetsFileSchema.parse(initialPresets).threads ?? {}));
  const presetsFile = path.join(dir, "presets.json");
  fs.writeFileSync(presetsFile, JSON.stringify(initialPresets));
  const wiring = localBridgeWiring(profiles);
  const http = realHosts ? createServer() : undefined;
  const hub = http ? new BridgeHub({ logger, config: { REPOS_ROOT: dir, bridgePresets: new Map() } as Config,
    mutation: {} as ConfigMutationService, httpServer: http, healthPort: 0, dataDir: dir, localBridgeTokenHash: "fixture" }) : undefined;
  if (hub) {
    for (const host of ["local", "other"]) {
      const mux = { ...wiring.muxForSession!("fixture"), rpc: vi.fn(async (method: string) => {
        if (method === "readAttachment") return { bytesBase64: Buffer.from(`attachment from ${host}`).toString("base64"), filename: "proof.txt" };
        return { ok: true };
      }) };
      (hub as any).connections.set(host, { bridgeId: host, host: { workspaceRoot: dir },
        agents: new Map(profiles.map(profile => [profile.id, { installed: true, ready: true }])), mux });
    }
    wiring.bindSessionLocation = (id, host) => hub.markSessionBridge(id, host);
    wiring.muxForSession = id => hub.get(hub.sessionBridgeId(id)!)?.mux;
    wiring.muxForLocation = location => hub.get(location)?.mux;
  }
  const router = new SessionRouter({
    store, logger, profiles, modelCatalog, channelPresets, threadPresets, defaultAgentId: agent,
    defaultModel: "old", defaultPermissionMode: "ask", seamMcp: wiring,
  });
  const row = router.ensureSessionRecord({ platform: "discord", channelRef: threadId, parentRef, cwd: dir });
  store.upsert({ ...row, acpSessionId: "existing-context", configJson: JSON.stringify({ model: "old", reasoningEffort: "low" }) }, { source: "fixture", cause: "set provider binding for test" });
  const record = store.get(row.id)!;
  const warm = await router.getOrStartRuntime(record);
  const mutation = new ConfigMutationService({
    store, logger, modelCatalog, describeConfig: row => router.describeConfig(row), presetsFile, tierCEnabled: true,
    isAgentAvailable: id => Boolean(router.getProfile(id)), ollamaCloudEnabled: true,
    reloadPresets: () => {
      const doc = PresetsFileSchema.parse(JSON.parse(fs.readFileSync(presetsFile, "utf8")));
      channelPresets.clear();
      for (const [id, preset] of Object.entries(doc.channels ?? {})) channelPresets.set(id, preset);
      threadPresets.clear();
      for (const [id, preset] of Object.entries(doc.threads ?? {})) threadPresets.set(id, preset);
      return { ok: true };
    },
  });
  const { plan, runtime } = createConfigFacades({
    store, router, mutation, modelCatalog, logger, bridgeHub: hub ?? localBridgeHub(profiles, dir, wiring),
    config: { REPOS_ROOT: dir, channelPresets, threadPresets } as Config,
    resolveRequestedRepoPath: async (_channel, requested) => requested,
    identityCommitted: async () => {}, persistConfig: (record, cfg) => { record.configJson = store.writeConfig(cfg); store.upsert(record); }, repoDisplay: repo => repo ?? "",
    unregisteredAgentMessage: (_id, fallback) => fallback, parkedSelectMessage: () => null,
  });
  const d = router.describeConfig(record);
  const draft: ThreadConfigDraft = {
    id: "draft", threadId, parentRef, userId: actor.id,
    createdAt: Date.now(), updatedAt: Date.now(), warnings: [], overlay: {},
    snapshot: snapshotFromDescribe(d, {
      location: d.location.value, agent: d.agent.value, model: d.model.value, effort: d.effort.value,
      cwd: d.cwd.value, permission: d.permission.value, detached: d.detached.value,
      fastMode: false, statusCardStyle: "full", simpleCardGif: false, role: null, disableThreadPrefix: false,
    }),
  };
  return {
    router, record, warm, plan, runtime, hub, modelCatalog, mutation, presetsFile, channelPresets, threadPresets, draft,
    close: async () => { await router.disposeAll(); hub?.close(); http?.close(); },
    save: (overlay: DraftOverlay) => plan.saveEditor({ ...draft, overlay }, actor, () => true),
    next: () => router.getOrStartRuntime(store.get(record.id)!),
  };
}

function setRequest(values: Partial<ConfigSetRequest["values"]> = {}, json: string | null = null): ConfigSetRequest {
  return { json, rebuild: false,
    values: { ...Object.fromEntries(CONFIG_SET_FIELD_NAMES.map(key => [key, null])), ...values } as ConfigSetRequest["values"],
    supplied: CONFIG_SET_FIELD_NAMES.filter(key => values[key] != null) };
}

async function applySet(h: Awaited<ReturnType<typeof fixture>>, request: ConfigSetRequest) {
  const channel = { platform: "discord", id: threadId, parentId: parentRef };
  const record = store.get(h.record.id)!;
  const prepared = await h.plan.prepareConfigSet(record, channel, request);
  if (!prepared.ok) throw new Error(prepared.message);
  return h.plan.applyPreparedConfigSet(record, channel, request, prepared.prepared, actor,
    { retireRuntime: true, applyName: true });
}

async function saveCard(h: Awaited<ReturnType<typeof fixture>>, overlay: DraftOverlay) {
  const channel = { platform: "discord", id: threadId, parentId: parentRef };
  const snapshot = h.plan.snapshot(channel);
  const draft = { ...h.draft, messageId: "settings-card", overlay, snapshot: {
    ...snapshotFromDescribe(snapshot.desc, snapshot.withoutThread),
    channelPins: snapshot.channelPins, threadOverrides: snapshot.threadOverrides,
  } };
  const results: Array<Awaited<ReturnType<typeof h.plan.saveEditor>>> = [];
  const followUp = vi.fn(async (_text: string) => {});
  const edit = vi.fn(async (_channel: unknown, _message: string, _panel: any) => {});
  const remove = vi.fn();
  await saveConfigEditorCard(draft, { channel, userId: actor.id, userName: actor.name,
    followUpEphemeral: followUp } as any, {
    saveEditor: async (value, who) => {
      const result = await h.plan.saveEditor(value, who, () => true);
      results.push(result);
      return result;
    }, deleteDraft: remove, editCard: edit,
  });
  return { result: results[0]!, followUp, edit, remove };
}

it("commits both confirmed reset checkpoints with their session bindings", async () => {
  const h = await fixture("copilot");
  const channel = { platform: "google-chat", id: "fixture-space" };
  const record = h.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id, cwd: dir });
  const target = { ...record, acpSessionId: "confirmed-session" };
  store.upsert(target);
  const messageId = "fixture-reset", now = new Date().toISOString();
  store.admitInbound({ messageId, platform: channel.platform, channelRef: channel.id, sessionRecordId: target.id,
    authorId: "operator", text: "/reset", createdUtc: now, preemptive: false,
    commandResult: { replies: [], spaceMaintenance: { action: "reset", replyChannel: channel } } });
  store.claimInbound(messageId, 0, now);
  const checkpoints: Array<[string, string | undefined]> = [];
  const stop = store.onSessionWrite(live => {
    if (live.id === target.id) checkpoints.push([live.acpSessionId, store.getInbound(messageId)?.commandResult?.spaceMaintenance?.phase]);
  });
  try {
    expect(await h.runtime.reset(target, { messageId, originalAcpSessionId: target.acpSessionId })).toMatchObject({
      ok: true, newSessionId: "fresh-copilot",
    });
    expect(checkpoints).toContainEqual(["", "reset-cleared"]);
    expect(checkpoints.filter(([binding]) => binding === "fresh-copilot")).toEqual([
      ["fresh-copilot", "applied"],
    ]);
  } finally {
    stop();
    await h.close();
  }
});

describe("repo commands after a typed repo pin", () => {
  it.each(["save", "reset", "attach"] as const)("keeps a newer %s when a transition already being awaited fails", async kind => {
    const h = await fixture("copilot");
    const a = path.join(dir, "repo-a"), b = path.join(dir, "repo-b"), c = path.join(dir, "repo-c");
    for (const repo of [a, b, c]) fs.mkdirSync(repo);
    const failure = new Error("fixture provider effort setter rejected");
    let entered!: () => void, committedB!: () => void, committedC!: () => void;
    const entering = new Promise<void>(resolve => { entered = resolve; });
    const savedB = new Promise<void>(resolve => { committedB = resolve; });
    const savedC = new Promise<void>(resolve => { committedC = resolve; });
    let rejectSetter: ((error: Error) => void) | undefined;
    let earlier: Promise<unknown> | undefined, command: Promise<unknown> | undefined, newer: Promise<unknown> | undefined;
    let restoreSetter = () => {};
    const stop = store.onSessionWrite(record => {
      if (record.id !== h.record.id) return;
      const cwd = h.router.describeConfig(record).cwd.value;
      if (cwd === b) committedB();
      if (cwd === c) committedC();
    });
    try {
      expect((await applySet(h, setRequest({ repo: a }))).ok).toBe(true);
      const current = await h.next();
      const setter = vi.spyOn(current, "setConfigOption").mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
        rejectSetter = reject; entered();
      }));
      restoreSetter = () => { setter.mockRestore(); };
      earlier = h.save({ effort: "high" }); void earlier.catch(() => {});
      await entering;
      const result = h.plan.applyRepoChange({ platform: "discord", id: threadId, parentId: parentRef },
        store.get(h.record.id)!, b, actor);
      command = result; void command.catch(() => {});
      await savedB;
      expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(true);

      if (kind === "save") {
        newer = h.save({ cwd: c, role: "qa" }); void newer.catch(() => {});
        await savedC;
      } else if (kind === "reset") {
        await h.router.invalidate(h.record.id, { clearAcpSession: true, operatorIntent: "replace-session",
          bindingChange: { source: "test", cause: "newer reset" } });
        expect(store.get(h.record.id)!.acpSessionId).toBe("");
      } else {
        const record = store.get(h.record.id)!;
        const attached = await attachCompactedSession({ store, router: h.router, logger }, {
          record, sourceId: record.acpSessionId, observedAtStart: record.acpSessionId,
          newId: "newer-session", intent: "attach",
        });
        expect(attached.attached).toBe(true);
        expect(store.get(h.record.id)!.acpSessionId).toBe("newer-session");
      }
      const survivor = store.get(h.record.id)!;
      const overlay = h.mutation.readThreadPresetEntry(threadId);
      rejectSetter!(failure);
      expect(await result).toEqual({ ok: false, error: failure.message });
      await Promise.allSettled([earlier, ...(newer ? [newer] : [])]);
      expect(store.get(h.record.id)).toEqual(survivor);
      expect(h.mutation.readThreadPresetEntry(threadId)).toEqual(overlay);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(kind === "save" ? c : b);
      if (kind === "save") expect(h.router.describeConfig(store.get(h.record.id)!).role.value).toBe("qa");
    } finally {
      rejectSetter?.(failure);
      await Promise.allSettled([earlier, command, newer].filter((work): work is Promise<unknown> => work !== undefined));
      stop(); restoreSetter(); await h.close();
    }
  });

  it.each([false, true])("uses the requested repo and keeps the command's fresh-conversation policy, busy=%s", async busy => {
    const h = await fixture();
    const a = path.join(dir, "repo-a"), b = path.join(dir, "repo-b");
    fs.mkdirSync(a); fs.mkdirSync(b);
    let current = h.warm, running: Promise<unknown> | undefined;
    try {
      expect((await applySet(h, setRequest({ repo: a }))).ok).toBe(true);
      current = await h.next();
      const originalSession = store.get(h.record.id)!.acpSessionId;
      if (busy) { running = current.prompt("still working"); void running.catch(() => {}); }
      const result = await h.plan.applyRepoChange({ platform: "discord", id: threadId, parentId: parentRef },
        store.get(h.record.id)!, b, actor);
      expect(result).toMatchObject({ ok: true, sessionReset: !busy, resetPending: busy });
      if (!result.ok) throw new Error(result.error);
      expect(result.message).toContain(`Repo set to \`${b}\``);
      expect(result.message).toContain(busy ? "current turn finishes unchanged" : "Session reset;");
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(b);
      expect(store.get(h.record.id)!.repoPath).toBeNull();
      expect(store.readConfig(store.get(h.record.id)!).sessionCwdExplicit).toBeUndefined();
      if (busy) {
        expect((current as any).disposed).toBe(false);
        expect((current as any).sessionCwd).toBe(a);
        expect(store.get(h.record.id)!.acpSessionId).toBe(originalSession);
        (current as any).finishPrompt(); await running;
      }
      const next = await h.next();
      expect((next as any).sessionCwd).toBe(b);
      expect(next.getSessionInfo()?.sessionId).not.toBe(originalSession);
    } finally { (current as any).finishPrompt?.(); await running?.catch(() => {}); await h.close(); }
  });

  it.each([false, true])("restores both repo stores after a failed command session write, busy=%s", async busy => {
    const h = await fixture();
    const a = path.join(dir, "repo-a"), b = path.join(dir, "repo-b");
    fs.mkdirSync(a); fs.mkdirSync(b);
    let current = h.warm, running: Promise<unknown> | undefined;
    const upsert = vi.spyOn(store, "upsert");
    try {
      expect((await applySet(h, setRequest({ repo: a }))).ok).toBe(true);
      current = await h.next();
      if (busy) { running = current.prompt("still working"); void running.catch(() => {}); }
      const before = store.get(h.record.id)!;
      const overlay = h.mutation.readThreadPresetEntry(threadId);
      upsert.mockImplementationOnce(() => { throw new Error("fixture repo-command session write failed"); });
      const failed = await h.plan.applyRepoChange({ platform: "discord", id: threadId, parentId: parentRef }, before, b, actor);
      expect(failed).toMatchObject({ ok: false, error: expect.stringContaining("fixture repo-command session write failed") });
      expect(store.get(h.record.id)).toEqual(before);
      expect(h.mutation.readThreadPresetEntry(threadId)).toEqual(overlay);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(a);
      expect((current as any).disposed).toBe(false);
      expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(false);
    } finally { upsert.mockRestore(); (current as any).finishPrompt?.(); await running?.catch(() => {}); await h.close(); }
  });

  it.each([false, true])("a mixed typed repo and role:auto save uses the already-fixed overlay route, busy=%s", async busy => {
    const h = await fixture();
    const a = path.join(dir, "repo-a"), b = path.join(dir, "repo-b");
    fs.mkdirSync(a); fs.mkdirSync(b);
    let current = h.warm, running: Promise<unknown> | undefined;
    try {
      expect((await applySet(h, setRequest({ repo: a, role: "worker" }))).ok).toBe(true);
      current = await h.next();
      const record = store.get(h.record.id)!;
      const originalSession = record.acpSessionId;
      if (busy) { running = current.prompt("still working"); void running.catch(() => {}); }
      const channel = { platform: "discord", id: threadId, parentId: parentRef };
      const request = setRequest({ repo: b, role: "auto" });
      const prepared = await h.plan.prepareConfigSet(record, channel, request);
      expect(prepared.ok && prepared.prepared.kind).toBe("overlay");
      if (!prepared.ok) throw new Error(prepared.message);
      const saved = await h.plan.applyPreparedConfigSet(record, channel, request, prepared.prepared, actor,
        { retireRuntime: true, applyName: true });
      expect(saved.ok).toBe(true);
      if (!saved.ok) throw new Error(saved.message);
      expect(saved.effective.cwd.value).toBe(b);
      expect(saved.effective.role.value).toBeNull();
      expect(store.get(record.id)!.repoPath).toBeNull();
      expect(store.readConfig(store.get(record.id)!).sessionCwdExplicit).toBeUndefined();
      expect(store.get(record.id)!.acpSessionId).toBe(originalSession);
      if (busy) {
        expect((current as any).disposed).toBe(false);
        expect((current as any).sessionCwd).toBe(a);
        (current as any).finishPrompt(); await running;
      }
      const next = await h.next();
      expect((next as any).sessionCwd).toBe(b);
      expect(next.getSessionInfo()?.sessionId).toBe(originalSession);
    } finally { (current as any).finishPrompt?.(); await running?.catch(() => {}); await h.close(); }
  });
});

describe("repo picks across typed settings and the settings card", () => {
  it.each([
    { busy: false, order: "typed-card" }, { busy: true, order: "typed-card" },
    { busy: false, order: "typed-default" }, { busy: true, order: "typed-default" },
    { busy: false, order: "card-typed" }, { busy: true, order: "card-typed" },
  ])("keeps the last repo selection effective: $order, busy=$busy", async ({ busy, order }) => {
    const h = await fixture();
    const a = path.join(dir, "repo-a"), b = path.join(dir, "repo-b"), inherited = path.join(dir, "channel-repo");
    for (const repo of [a, b, inherited]) fs.mkdirSync(repo);
    let running: Promise<unknown> | undefined;
    let current = h.warm;
    try {
      expect(h.mutation.applyChannelOverlay({ channelId: parentRef, changes: { cwd: inherited }, actor }).ok).toBe(true);
      if (order === "card-typed") expect((await saveCard(h, { cwd: b })).result.ok).toBe(true);
      else expect((await applySet(h, setRequest({ repo: a }))).ok).toBe(true);
      current = await h.next();
      const originalCwd = (current as any).sessionCwd;
      if (busy) { running = current.prompt("still working"); void running.catch(() => {}); }

      const expected = order === "typed-card" ? b : order === "typed-default" ? inherited : a;
      if (order === "card-typed") {
        const saved = await applySet(h, setRequest({ repo: a }));
        expect(saved.ok).toBe(true);
        if (saved.ok) expect(saved.effective.cwd.value).toBe(a);
      } else {
        const card = await saveCard(h, { cwd: order === "typed-default" ? null : b });
        expect(card.result.ok).toBe(true);
        expect(card.followUp).not.toHaveBeenCalled();
        const panel = card.edit.mock.calls[0]![2];
        expect(panel.fields.find((field: any) => field.name === "Repo")?.value).toContain(expected);
        expect(panel.footer).toContain("Saved");
        expect(store.get(h.record.id)!.repoPath).toBeNull();
        expect(store.readConfig(store.get(h.record.id)!).sessionCwdExplicit).toBeUndefined();
      }
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(expected);
      if (busy) {
        expect((current as any).disposed).toBe(false);
        expect((current as any).sessionCwd).toBe(originalCwd);
        (current as any).finishPrompt(); await running;
      }
      const next = await h.next();
      expect((next as any).sessionCwd).toBe(expected);
      expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(false);
    } finally {
      (current as any).finishPrompt?.(); await running?.catch(() => {}); await h.close();
    }
  });

  it("lets a busy card revert to the typed repo without stopping the reply", async () => {
    const h = await fixture();
    const a = path.join(dir, "repo-a"), b = path.join(dir, "repo-b");
    fs.mkdirSync(a); fs.mkdirSync(b);
    let current = h.warm, running: Promise<unknown> | undefined;
    try {
      expect((await applySet(h, setRequest({ repo: a }))).ok).toBe(true);
      current = await h.next(); running = current.prompt("still working"); void running.catch(() => {});
      expect((await saveCard(h, { cwd: b })).result.ok).toBe(true);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(b);
      expect((await saveCard(h, { cwd: a })).result.ok).toBe(true);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(a);
      expect((current as any).disposed).toBe(false);
      (current as any).finishPrompt(); await running;
      expect((await h.next() as any).sessionCwd).toBe(a);
    } finally { (current as any).finishPrompt?.(); await running?.catch(() => {}); await h.close(); }
  });

  it.each([false, true])("rolls the repo pin and overlay back together if the session write fails, busy=%s", async busy => {
    const h = await fixture();
    const a = path.join(dir, "repo-a"), b = path.join(dir, "repo-b");
    fs.mkdirSync(a); fs.mkdirSync(b);
    let current = h.warm, running: Promise<unknown> | undefined;
    const upsert = vi.spyOn(store, "upsert");
    try {
      expect((await applySet(h, setRequest({ repo: a }))).ok).toBe(true);
      current = await h.next();
      if (busy) { running = current.prompt("still working"); void running.catch(() => {}); }
      const before = store.get(h.record.id)!;
      const overlayBefore = h.mutation.readThreadPresetEntry(threadId);
      upsert.mockImplementationOnce(() => { throw new Error("fixture session write failed"); });
      const failed = await saveCard(h, { cwd: b });
      expect(failed.result).toMatchObject({ ok: false, error: expect.stringContaining("fixture session write failed") });
      expect(failed.edit).not.toHaveBeenCalled(); expect(failed.remove).not.toHaveBeenCalled();
      expect(failed.followUp).toHaveBeenCalledWith(expect.stringContaining("fixture session write failed"));
      expect(store.get(h.record.id)).toEqual(before);
      expect(h.mutation.readThreadPresetEntry(threadId)).toEqual(overlayBefore);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(a);
      expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(false);
      expect((current as any).disposed).toBe(false);
      if (busy) { (current as any).finishPrompt(); await running; }
      expect((await saveCard(h, { cwd: b })).result.ok).toBe(true);
      expect((await h.next() as any).sessionCwd).toBe(b);
    } finally {
      upsert.mockRestore(); (current as any).finishPrompt?.(); await running?.catch(() => {}); await h.close();
    }
  });

  it("reports a masked effective repo instead of publishing Saved, restoring the prior overlay", async () => {
    const h = await fixture();
    const a = path.join(dir, "repo-a"), b = path.join(dir, "repo-b");
    fs.mkdirSync(a); fs.mkdirSync(b);
    const clear = vi.spyOn(h.plan, "clearLegacyOverrides");
    try {
      expect((await applySet(h, setRequest({ repo: a }))).ok).toBe(true);
      const overlayBefore = h.mutation.readThreadPresetEntry(threadId);
      clear.mockImplementationOnce(record => record);
      const failed = await saveCard(h, { cwd: b });
      expect(failed.result).toMatchObject({ ok: false, error: expect.stringContaining("effective") });
      expect(failed.followUp).toHaveBeenCalledWith(expect.stringContaining(a));
      expect(failed.edit).not.toHaveBeenCalled(); expect(failed.remove).not.toHaveBeenCalled();
      expect(h.mutation.readThreadPresetEntry(threadId)).toEqual(overlayBefore);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(a);
    } finally { clear.mockRestore(); await h.close(); }
  });

  it.each(["qa", "auto"])("replaces a typed role with card role %s instead of keeping the session pin", async role => {
    const h = await fixture();
    try {
      expect((await applySet(h, setRequest({ role: "worker" }))).ok).toBe(true);
      const card = await saveCard(h, { role });
      expect(card.result.ok).toBe(true);
      expect(card.followUp).not.toHaveBeenCalled();
      expect(h.router.describeConfig(store.get(h.record.id)!).role.value).toBe(role === "auto" ? null : role);
      expect(store.readConfig(store.get(h.record.id)!).role).toBeUndefined();
    } finally { await h.close(); }
  });

  it("saves a drafted model id that the catalog now treats as an alias", async () => {
    const h = await fixture();
    const binding = { agentId: "claude", location: "local" };
    const canonical = h.modelCatalog.model(binding, "new")!;
    const lookup = h.modelCatalog.model.bind(h.modelCatalog);
    const model = vi.spyOn(h.modelCatalog, "model");
    try {
      expect((await applySet(h, setRequest({ agent: "claude" }))).ok).toBe(true);
      model.mockImplementation((scope, id) => id === "formerly-offered-id"
        ? { ...canonical, aliases: [...canonical.aliases, "formerly-offered-id"] } : lookup(scope, id));
      const card = await saveCard(h, { model: "formerly-offered-id" });
      expect(card.result.ok).toBe(true);
      expect(card.followUp).not.toHaveBeenCalled();
      expect(h.threadPresets.get(threadId)?.model?.value).toBe("new");
      expect(h.router.describeConfig(store.get(h.record.id)!).model.value).toBe("new");
      expect(card.edit.mock.calls[0]![2].footer).toContain("Saved");
    } finally { model.mockRestore(); await h.close(); }
  });

  it("acknowledges the current effective repo when another selection follows the save", async () => {
    const h = await fixture();
    const a = path.join(dir, "repo-a"), b = path.join(dir, "repo-b");
    fs.mkdirSync(a); fs.mkdirSync(b);
    const apply = h.runtime.applySavedSelection.bind(h.runtime);
    const transition = vi.spyOn(h.runtime, "applySavedSelection");
    try {
      expect((await applySet(h, setRequest({ repo: a }))).ok).toBe(true);
      transition.mockImplementationOnce(async (...args) => {
        await apply(...args);
        const current = store.get(h.record.id)!;
        store.upsert({ ...current, repoPath: a,
          configJson: store.writeConfig({ ...store.readConfig(current), sessionCwdExplicit: true }) });
      });
      const saved = await saveCard(h, { cwd: b });
      expect(saved.result.ok).toBe(true);
      expect(saved.followUp).not.toHaveBeenCalled();
      const panel = saved.edit.mock.calls[0]![2];
      expect(panel.footer).toContain("Saved");
      expect(panel.fields.find((field: any) => field.name === "Repo")?.value).toContain(a);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(a);
    } finally { transition.mockRestore(); await h.close(); }
  });

  it.each([false, true])("clears a legacy prefix pin when the card selects the inherited prefix, channel pin=%s", async inherited => {
    const h = await fixture();
    try {
      expect(h.mutation.applyChannelOverlay({ channelId: parentRef, changes: { disableThreadPrefix: inherited }, actor }).ok).toBe(true);
      const record = store.get(h.record.id)!;
      store.upsert({ ...record, configJson: store.writeConfig({ ...store.readConfig(record), disableThreadPrefix: true }) });
      const card = await saveCard(h, { disableThreadPrefix: false });
      expect(card.result.ok).toBe(true);
      expect(h.router.describeConfig(store.get(h.record.id)!).disableThreadPrefix.value).toBe(inherited);
      expect(store.readConfig(store.get(h.record.id)!).disableThreadPrefix).toBeUndefined();
    } finally { await h.close(); }
  });
});

describe("saved settings during an active reply", () => {
  it.each(["fields", "agent", "configure", "card"])("keeps real host routing on the running runtime after a %s host save", async entry => {
    const h = await fixture("claude", true), running = h.warm.prompt("original request");
    void running.catch(() => {});
    try {
      expect(h.hub!.sessionBridgeId(h.record.id)).toBe("local");
      if (entry === "fields") expect((await applySet(h, setRequest({ agent: "claude@other" }))).ok).toBe(true);
      if (entry === "agent") expect((await h.runtime.applyAgentChange(
        { platform: "discord", id: threadId, parentId: parentRef }, store.get(h.record.id)!, "claude@other", actor, async () => {})).ok).toBe(true);
      if (entry === "configure") expect((await h.runtime.configure(h.record, store.get(h.record.id)!, { agent: "claude@other" }, actor)).ok).toBe(true);
      if (entry === "card") expect((await h.save({ location: "other" })).ok).toBe(true);
      expect(h.router.describeConfig(store.get(h.record.id)!).location.value).toBe("other");
      // A direct isolated writer can overwrite the map; planning repairs it from the cached owner.
      h.hub!.markSessionBridge(h.record.id, "other");
      h.router.planRuntimeSpawn(store.get(h.record.id)!);
      expect(h.hub!.sessionBridgeId(h.record.id)).toBe("local");
      expect((await h.hub!.readAttachmentForSession(h.record.id, dir, "proof.txt"))?.bytes.toString()).toBe("attachment from local");
      const isolated = planIsolatedBridgeSpawn({ hub: h.hub!, sessionId: "dispatch:isolated", location: "other", agentId: "claude", cwd: dir });
      expect(isolated.location).toBe("other");
      expect(h.hub!.sessionBridgeId("dispatch:isolated")).toBe("other");
      expect(h.hub!.sessionBridgeId(h.record.id)).toBe("local");
      (h.warm as any).finishPrompt(); await running;
      const next = await h.next();
      expect(next).not.toBe(h.warm);
      expect(h.hub!.sessionBridgeId(h.record.id)).toBe("other");
      expect((await h.hub!.readAttachmentForSession(h.record.id, dir, "proof.txt"))?.bytes.toString()).toBe("attachment from other");
      const nextTurn = next.prompt("next request"); (next as any).finishPrompt();
      expect(await nextTurn).toMatchObject({ stopReason: "end_turn" });
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it("gives a running reply and an isolated job on the saved host their own attachments (#1278)", async () => {
    const h = await fixture("claude", true), running = h.warm.prompt("original request");
    void running.catch(() => {});
    try {
      expect((await applySet(h, setRequest({ agent: "claude@other" }))).ok).toBe(true);
      const channel = { platform: "discord", id: threadId }, sent: string[] = [];
      const orch = Object.assign(Object.create(Orchestrator.prototype), {
        bridgeHub: h.hub, router: h.router, store, logger, config: { ATTACH_ALLOW_ANY_PATH: false },
        effectiveCwd: () => dir, deliveryForChannel: () => ({ channel }),
        adapter: { sendMessage: async () => {},
          sendFile: async (_channel: unknown, file: { data: Buffer }) => { sent.push(file.data.toString()); } },
      });
      orch.launchForLocation({ profile: profiles[0], location: "other", cwd: dir, sessionId: h.record.id });
      expect(h.hub!.sessionBridgeId(h.record.id)).toBe("local");
      await orch.emitAttachFence(channel, { content: "proof.txt" }, {});
      await orch.postScheduledResult(channel, "job", "```seam-attach\nproof.txt\n```", "messages", [], undefined,
        { location: "other", cwd: dir });
      expect(sent).toEqual(["attachment from local", "attachment from other"]);
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it("keeps the actual host through retained hand-back after saving a future host", async () => {
    const h = await fixture("claude", true), running = h.warm.prompt("original request");
    void running.catch(() => {});
    let replacement: typeof h.warm | undefined, continued: Promise<unknown> | undefined;
    try {
      expect((await applySet(h, setRequest({ agent: "claude@other" }))).ok).toBe(true);
      await h.warm.detach();
      h.router.releaseRecoveryRuntime(h.record.id, h.warm);
      replacement = h.router.adoptRecoveryRuntime(store.get(h.record.id)!, {} as never, "existing-context",
        undefined, "owned-submission", "local");
      continued = replacement.prompt("retained original reply"); void continued.catch(() => {});
      expect((h.router as any).runtimeLocations.get(replacement)).toBe("local");
      expect(h.hub!.sessionBridgeId(h.record.id)).toBe("local");
      h.router.planRuntimeSpawn(store.get(h.record.id)!);
      expect(h.hub!.sessionBridgeId(h.record.id)).toBe("local");
      expect((await h.hub!.readAttachmentForSession(h.record.id, dir, "proof.txt"))?.bytes.toString()).toBe("attachment from local");
      (replacement as any).finishPrompt(); await continued;
      (h.warm as any).finishPrompt(); await running;
      const next = await h.next();
      expect(next).not.toBe(replacement);
      expect(h.hub!.sessionBridgeId(h.record.id)).toBe("other");
      expect((h.router as any).runtimeLocations.get(next)).toBe("other");
    } finally {
      (h.warm as any).finishPrompt?.(); (replacement as any)?.finishPrompt?.();
      await Promise.allSettled([running, continued]); await h.close();
    }
  });

  it("keeps cached host routing after a failed configure save rolls back", async () => {
    const h = await fixture("claude", true), running = h.warm.prompt("original request");
    void running.catch(() => {});
    const plan = h.router.planRuntimeSpawn.bind(h.router);
    vi.spyOn(h.router, "planRuntimeSpawn").mockImplementation(record => {
      const result = plan(record);
      throw new Error(`fixture rejects ${result.location}`);
    });
    try {
      expect(await h.runtime.configure(h.record, store.get(h.record.id)!, { agent: "claude@other" }, actor))
        .toMatchObject({ ok: false, error: expect.stringContaining("fixture rejects other") });
      expect(h.router.describeConfig(store.get(h.record.id)!).location.value).toBe("local");
      expect(h.hub!.sessionBridgeId(h.record.id)).toBe("local");
      expect((await h.hub!.readAttachmentForSession(h.record.id, dir, "proof.txt"))?.bytes.toString()).toBe("attachment from local");
      expect((h.warm as any).disposed).toBe(false);
    } finally { vi.restoreAllMocks(); (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it.each(["keep-keep", "keep-fresh", "fresh-keep", "keep-agent"])("coalesces repo policies with fresh winning: %s", async order => {
    const h = await fixture(), running = h.warm.prompt("original request");
    void running.catch(() => {});
    const first = path.join(dir, "first-repo"), second = path.join(dir, "second-repo");
    fs.mkdirSync(first); fs.mkdirSync(second);
    const keep = async (repo: string) => expect((await applySet(h, setRequest({ repo }))).ok).toBe(true);
    const fresh = async (cwd: string) => expect((await h.runtime.configure(h.record, store.get(h.record.id)!, { cwd }, actor)).ok).toBe(true);
    try {
      if (order === "fresh-keep") { await fresh(first); await keep(second); }
      else {
        await keep(first);
        if (order === "keep-fresh") await fresh(second);
        else if (order === "keep-agent") expect((await applySet(h, setRequest({ agent: "codex" }))).ok).toBe(true);
        else await keep(second);
      }
      expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
      expect((h.warm as any).disposed).toBe(false);
      (h.warm as any).finishPrompt(); await running;
      expect((await h.next()).getSessionInfo()?.sessionId).toBe(order === "keep-keep" ? "existing-context"
        : order === "keep-agent" ? "fresh-codex" : "fresh-claude");
      expect((h.warm as any).disposeCalls).toBe(1);
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it.each(["model", "effort"] as const)("retires a failed deferred %s setter instead of reusing the old selection", async field => {
    const h = await fixture("copilot"), running = h.warm.prompt("original request");
    void running.catch(() => {});
    const cause = new Error(`provider rejected ${field} once`);
    const setter = vi.spyOn(h.warm, field === "model" ? "setModel" : "setConfigOption").mockRejectedValueOnce(cause);
    try {
      expect((await applySet(h, setRequest({ [field]: field === "model" ? "new" : "high", ...(field === "model" ? { effort: "low" } : {}) }))).ok).toBe(true);
      (h.warm as any).finishPrompt(); await running;
      await expect(h.next()).rejects.toBe(cause);
      expect(h.router.getRuntime(h.record.id)).toBeUndefined();
      expect((h.warm as any).disposeCalls).toBe(1);
      expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
      const next = await h.next();
      expect(next).not.toBe(h.warm);
      const following = next.prompt("next request"); (next as any).finishPrompt();
      expect(await following).toMatchObject({ model: field === "model" ? "new" : "old", effort: field === "effort" ? "high" : "low" });
    } finally { setter.mockRestore(); (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it.each(["model", "effort"] as const)("an always-rejecting %s selection reports its cause without requeueing forever", async field => {
    const h = await fixture("copilot"), running = h.warm.prompt("original request");
    void running.catch(() => {});
    const cause = new Error(`provider always rejects ${field}`);
    const rejectSelection = vi.fn(async () => { throw cause; });
    const setter = vi.spyOn(h.warm, field === "model" ? "setModel" : "setConfigOption").mockImplementation(rejectSelection);
    try {
      expect((await applySet(h, setRequest(field === "model" ? { model: "new", effort: "low" } : { effort: "high" }))).ok).toBe(true);
      (h.warm as any).finishPrompt(); await running;
      await expect(h.next()).rejects.toBe(cause);
      expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(false);
      const load = vi.spyOn((h.warm as any).constructor.prototype, "loadSession").mockImplementation(rejectSelection);
      try {
        await expect(h.next()).rejects.toBe(cause);
        await expect(h.next()).rejects.toThrow(cause.message);
        expect(rejectSelection).toHaveBeenCalledTimes(2);
        expect(h.router.getRuntime(h.record.id)).toBeUndefined();
        expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(false);
        expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
      } finally { load.mockRestore(); }
    } finally { setter.mockRestore(); (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it("keeps a re-adopted runtime and its pending selection after the old setter rejects", async () => {
    const h = await fixture("copilot"), running = h.warm.prompt("original request");
    void running.catch(() => {});
    let reject!: (cause: Error) => void, entered!: () => void;
    const held = new Promise<void>((_resolve, fail) => { reject = fail; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(h.warm, "setModel").mockImplementation(async () => { entered(); await held; });
    let applying: Promise<unknown> | undefined, replacementTurn: Promise<unknown> | undefined;
    let replacement: typeof h.warm | undefined;
    try {
      expect(await applySet(h, setRequest({ model: "new", effort: "low" }))).toMatchObject({ ok: true });
      (h.warm as any).finishPrompt(); await running;
      applying = h.next(); void applying.catch(() => {}); await reached;
      await h.warm.detach();
      expect(h.router.releaseRecoveryRuntime(h.record.id, h.warm)).toBe(false);
      expect(h.router.getRuntime(h.record.id)).toBeUndefined();
      replacement = h.router.adoptRecoveryRuntime(store.get(h.record.id)!, {} as never, "existing-context");
      replacementTurn = replacement.prompt("re-adopted reply"); void replacementTurn.catch(() => {});
      const setter = vi.spyOn(replacement, "setModel");
      const cause = new Error("old transport closed during setter"); reject(cause);
      await expect(applying).rejects.toBe(cause);
      expect(h.router.getRuntime(h.record.id)).toBe(replacement);
      expect((replacement as any).disposeCalls).toBe(0);
      expect(replacement.busy).toBe(true);
      expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(true);
      expect(setter).not.toHaveBeenCalled();
      (replacement as any).finishPrompt(); await replacementTurn;
      expect(await h.next()).toBe(replacement);
      expect(setter).toHaveBeenCalledExactlyOnceWith("new", { effort: "low" });
      expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(false);
    } finally {
      reject(new Error("fixture cleanup"));
      (h.warm as any).finishPrompt?.(); (replacement as any)?.finishPrompt?.();
      await Promise.allSettled([running, applying, replacementTurn]); await h.close(); vi.restoreAllMocks();
    }
  });

  it.each(["agy", "native-agy"].flatMap(agent => ["fields", "preset"].map(entry => ({ agent, entry }))))(
    "clears a foreign ACP for Codex to $agent plus repo through $entry", async ({ agent, entry }) => {
    const h = await fixture("codex"), running = h.warm.prompt("original request");
    void running.catch(() => {});
    const repo = path.join(dir, "new-repo"); fs.mkdirSync(repo);
    try {
      if (entry === "fields") expect((await applySet(h, setRequest({ agent, repo }))).ok).toBe(true);
      else await h.plan.applyPresetToSession({ platform: "discord", id: threadId, parentId: parentRef }, store.get(h.record.id)!, {
        id: "agy-preset", name: "AGY", description: null, agentId: agent, model: "old", effort: "low", repoPath: repo,
        role: null, disableThreadPrefix: null, permission: null, instructions: null,
        statusCardStyle: null, createdBy: actor.id, createdUtc: new Date().toISOString(), updatedUtc: new Date().toISOString(),
      });
      expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
      (h.warm as any).finishPrompt(); await running;
      const load = vi.spyOn((h.warm as any).constructor.prototype, "loadSession");
      try {
        const next = await h.next();
        expect(load).not.toHaveBeenCalled();
        expect(next.getSessionInfo()?.sessionId).toBe(`fresh-${agent}`);
        expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(repo);
      } finally { load.mockRestore(); }
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it.each(["agy", "native-agy"])("keeps a %s conversation id for a repo-only change", async agent => {
    const h = await fixture(agent), running = h.warm.prompt("original request");
    void running.catch(() => {});
    const repo = path.join(dir, "new-repo"); fs.mkdirSync(repo);
    try {
      expect((await applySet(h, setRequest({ repo }))).ok).toBe(true);
      (h.warm as any).finishPrompt(); await running;
      expect((await h.next()).getSessionInfo()?.sessionId).toBe("existing-context");
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it.each(["fields-model", "fields-effort", "fields-agent", "fields-host", "json", "model", "effort", "agent", "host", "preset",
    "configure", "configure-agent", "configure-effort", "configure-host"] as const)(
    "%s saves immediately and leaves the original prompt and binding intact", async entry => {
      const h = await fixture();
      const current = store.get(h.record.id)!;
      const mode = "bypassPermissions";
      const modeCarried = { sessionId: current.acpSessionId, modeId: mode };
      store.upsert({ ...current, configJson: store.writeConfig({ ...store.readConfig(current), mode, modeCarried }) });
      const running = h.warm.prompt("original request");
      void running.catch(() => {});
      try {
        if (entry === "fields-model") expect((await applySet(h, setRequest({ model: "new" }))).ok).toBe(true);
        if (entry === "fields-effort") expect((await applySet(h, setRequest({ effort: "high" }))).ok).toBe(true);
        if (entry === "fields-agent") expect((await applySet(h, setRequest({ agent: "codex" }))).ok).toBe(true);
        if (entry === "fields-host") expect((await applySet(h, setRequest({ agent: "claude@other" }))).ok).toBe(true);
        if (entry === "json") expect((await applySet(h, setRequest({}, '{"model":"new","reasoningEffort":"low"}'))).ok).toBe(true);
        if (entry === "model") expect((await h.runtime.applyModelChange(
          { platform: "discord", id: threadId, parentId: parentRef }, store.get(h.record.id)!, "new", actor, async () => {})).ok).toBe(true);
        if (entry === "effort") await h.runtime.applyEffortChange(store.get(h.record.id)!, "high");
        if (entry === "agent") expect((await h.runtime.applyAgentChange(
          { platform: "discord", id: threadId, parentId: parentRef }, store.get(h.record.id)!, "codex", actor, async () => {})).ok).toBe(true);
        if (entry === "host") expect((await h.runtime.applyAgentChange(
          { platform: "discord", id: threadId, parentId: parentRef }, store.get(h.record.id)!, "claude@other", actor, async () => {})).ok).toBe(true);
        if (entry === "preset") await h.plan.applyPresetToSession(
          { platform: "discord", id: threadId, parentId: parentRef }, store.get(h.record.id)!, {
            id: "fixture-preset", name: "Fixture", description: null, agentId: "codex", model: "new", effort: "high",
            repoPath: null, role: null, disableThreadPrefix: null, permission: null,
            instructions: null, statusCardStyle: null, createdBy: actor.id,
            createdUtc: new Date().toISOString(), updatedUtc: new Date().toISOString(),
          });
        if (entry === "configure") expect(await h.runtime.configure(h.record, store.get(h.record.id)!, { model: "new" }, actor))
          .toMatchObject({ ok: true, resetPending: true, sessionReset: false, runtimeReloaded: false });
        if (entry === "configure-agent") expect(await h.runtime.configure(h.record, store.get(h.record.id)!, { agent: "codex" }, actor))
          .toMatchObject({ ok: true, resetPending: true, sessionReset: false, runtimeReloaded: false });
        if (entry === "configure-effort") expect(await h.runtime.configure(h.record, store.get(h.record.id)!, { effort: "high" }, actor))
          .toMatchObject({ ok: true, resetPending: true, sessionReset: false, runtimeReloaded: false });
        if (entry === "configure-host") expect(await h.runtime.configure(h.record, store.get(h.record.id)!, { agent: "claude@other" }, actor))
          .toMatchObject({ ok: true, resetPending: true, sessionReset: false, runtimeReloaded: false });
        expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(true);
        expect(h.warm.busy).toBe(true);
        expect((h.warm as any).disposed).toBe(false);
        expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
        const cfg = store.readConfig(store.get(h.record.id)!);
        if (entry.includes("agent") || entry === "preset") {
          expect(cfg.mode).toBeUndefined();
          expect(cfg.modeCarried).toBeUndefined();
        } else if (entry !== "json") {
          expect(cfg).toMatchObject({ mode, modeCarried });
        }
        const saved = h.router.describeConfig(store.get(h.record.id)!);
        if (entry.includes("host")) expect(saved.location.value).toBe("other");
        else if (entry.includes("agent")) expect(saved.agent.value).toBe("codex");
        else if (entry.includes("effort")) expect(saved.effort.value).toBe("high");
        else expect(saved.model.value).toBe("new");
        (h.warm as any).finishPrompt();
        expect(await running).toMatchObject({ stopReason: "end_turn", cancelled: false, agent: "claude", model: "old", effort: "low" });
        const next = await h.next();
        expect(next).not.toBe(h.warm);
        expect((h.warm as any).disposeCalls).toBe(1);
        expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(false);
        expect(await h.next()).toBe(next);
      } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.router.disposeAll(); }
    });

  it("coalesces a typed change followed by an editor change once, using the last selection", async () => {
    const h = await fixture(), running = h.warm.prompt("original request");
    void running.catch(() => {});
    try {
      expect((await applySet(h, setRequest({ model: "new" }))).ok).toBe(true);
      expect((await h.save({ model: "old", effort: "high" })).ok).toBe(true);
      expect((h.warm as any).disposed).toBe(false);
      (h.warm as any).finishPrompt(); await running;
      const next = await h.next();
      expect(next.modelOverride).toBe("old");
      expect(next.effortOverride).toBe("high");
      expect((h.warm as any).disposeCalls).toBe(1);
      expect(await h.next()).toBe(next);
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.router.disposeAll(); }
  });

  it.each(["card-first", "json-first"])("retains a JSON-only reload across coalesced saves in %s order", async order => {
    const h = await fixture(), running = h.warm.prompt("original request");
    void running.catch(() => {});
    try {
      const card = async () => expect((await h.save({ role: "worker" })).ok).toBe(true);
      const json = async () => expect((await applySet(h, setRequest({}, '{"model":"old","reasoningEffort":"low","mode":"plan"}'))).ok).toBe(true);
      if (order === "card-first") { await card(); await json(); }
      else { await json(); await card(); }
      expect((h.warm as any).disposed).toBe(false);
      (h.warm as any).finishPrompt(); await running;
      const next = await h.next();
      expect(next).not.toBe(h.warm);
      expect((h.warm as any).disposeCalls).toBe(1);
      expect(store.readConfig(store.get(h.record.id)!).mode).toBe("plan");
      expect(await h.next()).toBe(next);
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.router.disposeAll(); }
  });

  it("reports the real unavailable-agent error on the next acquisition", async () => {
    const h = await fixture(), running = h.warm.prompt("original request");
    void running.catch(() => {});
    const offered = h.router.getProfile.bind(h.router);
    try {
      expect((await applySet(h, setRequest({ agent: "codex" }))).ok).toBe(true);
      (h.warm as any).finishPrompt(); await running;
      const profile = vi.spyOn(h.router, "getProfile").mockImplementation((id, location) =>
        id === "codex" ? undefined : offered(id, location));
      try {
        await expect(h.next()).rejects.toThrow('Unknown agent profile "codex"');
        expect(store.get(h.record.id)?.acpSessionId).toBe("");
        expect((h.warm as any).disposed).toBe(true);
      } finally { profile.mockRestore(); }
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.router.disposeAll(); }
  });

  it("defers the config card's fresh Fast session without starting a provider during the current reply", async () => {
    const h = await fixture(), running = h.warm.prompt("original request");
    void running.catch(() => {});
    const acquire = vi.spyOn(h.router, "getOrStartRuntime");
    try {
      expect(await h.save({ fastMode: true })).toMatchObject({ ok: true, selectionPending: true });
      expect(acquire).not.toHaveBeenCalled();
      expect((h.warm as any).disposed).toBe(false);
      expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
      (h.warm as any).finishPrompt(); await running;
      await h.router.applyPendingRuntimeTransition(h.record.id);
      expect(acquire).not.toHaveBeenCalled();
      expect((h.warm as any).disposeCalls).toBe(1);
      expect(store.get(h.record.id)?.acpSessionId).toBe("");
    } finally { acquire.mockRestore(); (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.router.disposeAll(); }
  });

  it("keeps the conversation when the card's fresh Fast session cannot start", async () => {
    const h = await fixture();
    const acquire = vi.spyOn(h.router, "getOrStartRuntime").mockRejectedValue(new Error("Remote bridge is offline."));
    try {
      const saved = await h.save({ fastMode: true });
      expect(saved).toMatchObject({ ok: true, fastRefusal: expect.stringContaining("Remote bridge is offline.") });
      expect(store.get(h.record.id)!.acpSessionId).toBe("existing-context");
      expect(h.router.describeConfig(store.get(h.record.id)!).fastMode.value).toBe(false);
    } finally { acquire.mockRestore(); await h.router.disposeAll(); }
  });

  // The card as opened now, after any earlier save.
  const saveFresh = (h: Awaited<ReturnType<typeof fixture>>, overlay: DraftOverlay) => {
    const d = h.router.describeConfig(store.get(h.record.id)!);
    return h.plan.saveEditor({ ...h.draft, overlay, snapshot: snapshotFromDescribe(d, h.draft.snapshot.withoutThread) },
      actor, () => true);
  };

  it.each(["card", "configure"].flatMap(entry => ["agent", "host"].flatMap(waiting =>
    ["cannot start", "unverified"].map(failure => ({ entry, waiting, failure })))))(
    "$entry: a Fast session that is $failure does not restore the conversation a waiting $waiting switch left",
    async ({ entry, waiting, failure }) => {
      const h = await fixture(waiting === "host" ? "claude" : "codex", waiting === "host");
      const running = h.warm.prompt("original request");
      void running.catch(() => {});
      try {
        const agent = waiting === "host" ? "claude@other" : "claude";
        expect((await h.runtime.configure(h.record, store.get(h.record.id)!, { agent }, actor)).ok).toBe(true);
        expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(true);
        (h.warm as any).finishPrompt(); await running;
        if (failure === "cannot start") {
          vi.spyOn(AgentRuntime.prototype, "newSession").mockRejectedValue(new Error("fixture start failure"));
        } else {
          vi.spyOn(AgentRuntime.prototype as any, "getFastModeOutcome")
            .mockReturnValue({ requested: true, applied: null });
        }
        if (entry === "card") await saveFresh(h, { fastMode: true });
        // configure_thread reports a failed start by throwing.
        else await h.runtime.configure(h.record, store.get(h.record.id)!, { fastMode: true }, actor).catch(() => {});
        const after = store.get(h.record.id)!;
        expect(h.router.describeConfig(after)).toMatchObject({
          agent: { value: "claude" }, location: { value: waiting === "host" ? "other" : "local" } });
        expect(after.acpSessionId).not.toBe("existing-context");
        expect(h.router.describeConfig(after).fastMode.value).toBe(false);
      } finally { vi.restoreAllMocks(); (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
    });

  it.each([{ role: "qa" }, { model: "new" }])("configure_thread %o leaves a refused waiting change alone", async request => {
    const h = await fixture("copilot"), running = h.warm.prompt("original request");
    void running.catch(() => {});
    try {
      expect(await h.save({ effort: "high" })).toMatchObject({ ok: true, selectionPending: true });
      (h.warm as any).finishPrompt(); await running;
      vi.spyOn(h.warm, "setConfigOption").mockRejectedValue(new Error("effort refused"));
      expect(await h.runtime.configure(h.record, store.get(h.record.id)!, request, actor)).toMatchObject({ ok: true });
      expect(h.router.describeConfig(store.get(h.record.id)!)).toMatchObject(
        Object.fromEntries(Object.entries(request).map(([field, value]) => [field, { value }])));
    } finally { vi.restoreAllMocks(); (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it("configure_thread role-only keeps a reply that is parked behind a waiting switch", async () => {
    const h = await fixture("codex"), running = h.warm.prompt("original request");
    void running.catch(() => {});
    try {
      expect((await h.runtime.configure(h.record, store.get(h.record.id)!, { agent: "claude" }, actor)).ok).toBe(true);
      (h.warm as any).finishPrompt(); await running;
      const parked = store.turnAttempts.claim({ id: "parked-reply", target: threadId, targetPlatform: "discord",
        prompt: "synthetic", session: "live", kind: "parked" }, "identity", "controller");
      store.turnAttempts.bind(parked, "existing-context");
      store.turnAttempts.suspend(parked.id, "controller");
      expect(await h.runtime.configure(h.record, store.get(h.record.id)!, { role: "qa" }, actor)).toMatchObject({ ok: true });
      expect(store.turnAttempts.get(parked.id)?.state).toBe("suspended");
      expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(true);
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it("configure_thread leaves Fast off when a thread's first Fast session cannot start", async () => {
    const h = await fixture();
    try {
      await h.router.invalidate(h.record.id, { clearAcpSession: true, operatorIntent: "replace-session",
        bindingChange: { source: "test", cause: "no conversation yet" } });
      vi.spyOn(AgentRuntime.prototype, "newSession").mockRejectedValue(new Error("fixture start failure"));
      await expect(h.runtime.configure(h.record, store.get(h.record.id)!, { fastMode: true }, actor))
        .rejects.toThrow("fixture start failure");
      expect(h.router.describeConfig(store.get(h.record.id)!).fastMode.value).toBe(false);
    } finally { vi.restoreAllMocks(); await h.close(); }
  });

  it.each(["card", "configure"])("%s: an effort saved with a refused Fast is kept", async entry => {
    const h = await fixture();
    try {
      if (entry === "card") await h.save({ effort: "high", fastMode: true });
      else await h.runtime.configure(h.record, store.get(h.record.id)!, { effort: "high", fastMode: true }, actor);
      const now = h.router.describeConfig(store.get(h.record.id)!);
      expect(now.fastMode.value).toBe(false);
      expect(now.effort.value).toBe("high");
      expect(store.get(h.record.id)!.acpSessionId).toBe("fresh-claude");
    } finally { await h.close(); }
  });

  it("keeps strict original-session recovery separate from applying a saved selection", async () => {
    const h = await fixture(), running = h.warm.prompt("original request");
    void running.catch(() => {});
    try {
      expect((await applySet(h, setRequest({ model: "new" }))).ok).toBe(true);
      (h.warm as any).finishPrompt(); await running;
      expect(await h.router.getOrStartRuntime(store.get(h.record.id)!, { resumeSessionId: "existing-context" })).toBe(h.warm);
      expect(h.router.hasPendingRuntimeTransition(h.record.id)).toBe(true);
      expect((h.warm as any).disposed).toBe(false);
      store.upsert({ ...store.get(h.record.id)!, acpSessionId: "newer-conversation" },
        { source: "fixture", cause: "explicit later attachment" });
      await expect(h.router.getOrStartRuntime(store.get(h.record.id)!, { resumeSessionId: "existing-context" }))
        .rejects.toThrow("Strict resume refused");
      expect(store.get(h.record.id)?.acpSessionId).toBe("newer-conversation");
      expect((h.warm as any).disposed).toBe(false);
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.router.disposeAll(); }
  });

  it("keeps queue-mode-only saves immediate rather than reporting a pending runtime change", async () => {
    const h = await fixture(), running = h.warm.prompt("original request");
    void running.catch(() => {});
    try {
      expect(await applySet(h, setRequest({ "queue-mode": "on" }))).toMatchObject({ ok: true, pending: false, restartRequested: false });
      expect(store.readConfig(store.get(h.record.id)!).messagesWhileBusy).toBe("queue");
      expect((h.warm as any).disposed).toBe(false);
      (h.warm as any).finishPrompt(); await running;
      expect(await h.next()).toBe(h.warm);
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.router.disposeAll(); }
  });
});

describe("typed repo overlay conversation policy", () => {
  async function change(h: Awaited<ReturnType<typeof fixture>>, request: ConfigSetRequest, cwd: string,
    busy: boolean, expectedSession = "existing-context") {
    const running = busy ? h.warm.prompt("original request") : undefined;
    void running?.catch(() => {});
    try {
      const result = await applySet(h, request);
      expect(result.ok, result.ok ? undefined : result.message).toBe(true);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(cwd);
      if (busy) {
        expect((h.warm as any).disposed).toBe(false);
        expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
        (h.warm as any).finishPrompt();
        expect(await running).toMatchObject({ stopReason: "end_turn", cancelled: false });
      }
      const next = await h.next();
      expect(next.getSessionInfo()?.sessionId).toBe(expectedSession);
      const following = next.prompt("following request"); (next as any).finishPrompt();
      expect(await following).toMatchObject({ stopReason: "end_turn", cancelled: false });
      expect(store.get(h.record.id)?.acpSessionId).toBe(expectedSession);
    } finally { (h.warm as any).finishPrompt?.(); await running?.catch(() => {}); await h.close(); }
  }

  it.each([false, true])("repo plus role:auto keeps the conversation (busy=%s)", async busy => {
    const repo = path.join(dir, "overlay-repo"); fs.mkdirSync(repo);
    const h = await fixture();
    expect(h.record.repoPath).toBeNull();
    expect(store.readConfig(h.record).sessionCwdExplicit).toBeUndefined();
    await change(h, setRequest({ repo, role: "auto" }), repo, busy);
  });

  it.each([false, true])("repo:inherit keeps the conversation (busy=%s)", async busy => {
    const repo = path.join(dir, "preset-repo"); fs.mkdirSync(repo);
    const h = await fixture("claude", false, repo);
    expect(h.record.repoPath).toBeNull();
    expect(h.router.describeConfig(h.record).cwd.value).toBe(repo);
    await change(h, setRequest({ repo: "inherit" }), process.cwd(), busy);
  });

  it("plain repo then repo:inherit role:auto coalesces without asking for a fresh conversation", async () => {
    const repo = path.join(dir, "typed-repo"); fs.mkdirSync(repo);
    const originalRepo = path.join(dir, "preset-repo"); fs.mkdirSync(originalRepo);
    const h = await fixture("claude", false, originalRepo), running = h.warm.prompt("original request");
    void running.catch(() => {});
    try {
      expect(h.record.repoPath).toBeNull();
      expect(h.router.describeConfig(h.record).cwd.value).toBe(originalRepo);
      expect((await applySet(h, setRequest({ repo }))).ok).toBe(true);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(repo);
      expect((await applySet(h, setRequest({ repo: "inherit", role: "auto" }))).ok).toBe(true);
      expect(h.router.describeConfig(store.get(h.record.id)!).cwd.value).toBe(process.cwd());
      expect((h.warm as any).disposed).toBe(false);
      (h.warm as any).finishPrompt();
      expect(await running).toMatchObject({ stopReason: "end_turn", cancelled: false });
      const next = await h.next();
      expect(next.getSessionInfo()?.sessionId).toBe("existing-context");
      const following = next.prompt("following request"); (next as any).finishPrompt();
      expect(await following).toMatchObject({ stopReason: "end_turn", cancelled: false });
    } finally { (h.warm as any).finishPrompt?.(); await running.catch(() => {}); await h.close(); }
  });

  it.each([false, true])("repo plus role:auto and an agent change still starts fresh (busy=%s)", async busy => {
    const repo = path.join(dir, "agent-repo"); fs.mkdirSync(repo);
    const h = await fixture();
    expect(h.record.repoPath).toBeNull();
    await change(h, setRequest({ repo, role: "auto", agent: "codex" }), repo, busy, "fresh-codex");
  });
});

describe("warm config editor Save", () => {
  it("applies Codex Fast on/off to the same warm runtime and ACP, with a no-op untouched", async () => {
    const h = await fixture("codex");
    expect((await h.save({ fastMode: true })).ok).toBe(true);
    expect(await h.next()).toBe(h.warm);
    expect((h.warm as any).fast).toBe(true);
    expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
    expect((h.warm as any).disposed).toBe(false);
    expect((await h.save({ fastMode: false })).ok).toBe(true);
    expect(await h.next()).toBe(h.warm);
    expect((h.warm as any).fast).toBe(false);
    expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
    expect((await h.save({ fastMode: false })).ok).toBe(true);
    expect(await h.next()).toBe(h.warm);
  });
  it.each([
    ["claude", { agent: "codex", model: "new", effort: "high" }, "codex", "new", "high", "fresh-codex"],
    ["codex", { model: "new" }, "codex", "new", "low", "fresh-codex"],
    ["claude", { model: "new" }, "claude", "new", "low", "existing-context"],
    ["copilot", { model: "new" }, "copilot", "new", "low", "existing-context"],
    ["claude", { effort: "high" }, "claude", "old", "high", "existing-context"],
    ["codex", { effort: "high" }, "codex", "old", "high", "existing-context"],
  ] as const)("keeps an in-flight %s turn alive when saving %j, then applies the next selection", async (agent, overlay, nextAgent, model, effort, sessionId) => {
    const h = await fixture(agent);
    const running = h.warm.prompt("old turn");
    expect(h.warm.busy).toBe(true);
    expect((await h.save(overlay)).ok).toBe(true);
    expect((h.warm as any).disposed).toBe(false);
    expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
    expect(await h.next()).toBe(h.warm);

    (h.warm as any).finishPrompt();
    expect(await running).toMatchObject({ stopReason: "end_turn", cancelled: false, agent, model: "old", effort: "low" });
    const acquiredRecord = store.get(h.record.id)!;
    const next = await h.router.getOrStartRuntime(acquiredRecord);
    expect(next.getSessionInfo()?.sessionId).toBe(sessionId);
    expect(acquiredRecord.acpSessionId).toBe(sessionId);
    const following = next.prompt("next turn");
    (next as any).finishPrompt();
    expect(await following).toMatchObject({ stopReason: "end_turn", cancelled: false, agent: nextAgent, model, effort });
    expect(store.listConfigMutations()).toHaveLength(1);
  });

  it("coalesces in-flight saves against the original runtime and uses the latest selection", async () => {
    const h = await fixture();
    const running = h.warm.prompt("old turn");
    expect((await h.save({ agent: "codex", model: "old" })).ok).toBe(true);
    expect((await h.save({ agent: "codex", model: "new", effort: "high" })).ok).toBe(true);
    (h.warm as any).finishPrompt();
    expect(await running).toMatchObject({ agent: "claude", model: "old" });
    const next = await h.next();
    expect(next.getSessionInfo()).toMatchObject({ sessionId: "fresh-codex", currentModelId: "new" });
    expect(next.effortOverride).toBe("high");
    expect(store.listConfigMutations()).toHaveLength(2);
  });

  it("keeps the original runtime when in-flight saves return to its selection", async () => {
    const h = await fixture();
    const running = h.warm.prompt("old turn");
    expect((await h.save({ agent: "codex", model: "new" })).ok).toBe(true);
    expect((await h.save({ agent: "claude", model: "old", effort: "low" })).ok).toBe(true);
    (h.warm as any).finishPrompt();
    expect(await running).toMatchObject({ agent: "claude", model: "old" });
    expect(await h.next()).toBe(h.warm);
    expect((h.warm as any).disposed).toBe(false);
  });

  it.each(["claude", "agy"])("switches a warm %s runtime to Codex on the next acquisition, with one audit row", async agent => {
    const h = await fixture(agent);
    expect((await h.save({ agent: "codex", model: "new", effort: "high" })).ok).toBe(true);
    const next = await h.next();
    expect(next).not.toBe(h.warm);
    expect((next as any).options.profile.id).toBe("codex");
    expect(next.getSessionInfo()).toMatchObject({ sessionId: "fresh-codex", currentModelId: "new" });
    expect(next.effortOverride).toBe("high");
    expect(store.listConfigMutations()).toEqual([expect.objectContaining({ actorId: actor.id, tier: "thread-preset" })]);
  });

  it.each(["codex", "ollama-cloud"])("starts a fresh %s session for a model change", async agent => {
    const h = await fixture(agent);
    expect((await h.save({ model: "new" })).ok).toBe(true);
    const next = await h.next();
    expect(next).not.toBe(h.warm);
    expect(next.getSessionInfo()).toMatchObject({ sessionId: `fresh-${agent}`, currentModelId: "new" });
  });

  it("reloads a catalog reload model with the existing context", async () => {
    const h = await fixture();
    expect((await h.save({ model: "new" })).ok).toBe(true);
    const next = await h.next();
    expect(next).not.toBe(h.warm);
    expect(next.getSessionInfo()).toMatchObject({ sessionId: "existing-context", currentModelId: "new" });
  });

  it("applies a catalog live model without replacing the runtime", async () => {
    const h = await fixture("copilot");
    expect((await h.save({ model: "new" })).ok).toBe(true);
    const next = await h.next();
    expect(next).toBe(h.warm);
    expect(next.getSessionInfo()).toMatchObject({ sessionId: "existing-context", currentModelId: "new" });
  });

  it.each(["claude", "codex"])("applies %s effort without clearing context", async agent => {
    const h = await fixture(agent);
    expect((await h.save({ effort: "high" })).ok).toBe(true);
    const next = await h.next();
    expect(next.getSessionInfo()?.sessionId).toBe("existing-context");
    expect(next.effortOverride).toBe("high");
    expect(store.listConfigMutations()).toHaveLength(1);
  });

  it("keeps the warm runtime for naming-only changes", async () => {
    const h = await fixture();
    expect((await h.save({ role: "worker" })).ok).toBe(true);
    expect(await h.next()).toBe(h.warm);
    expect(store.listConfigMutations()).toHaveLength(1);
  });
});


it("Messages while busy saves preserve active ACP work and a pending user batch", async () => {
  const h = await fixture("codex");
  const prompt = h.warm.prompt("synthetic active work");
  const parked = { id: "pending-user-batch", platform: "discord", channelRef: threadId, parentRef,
    location: "local", kind: "user_queue" as const, prompt: "WAITING", authorId: actor.id, authorName: null,
    noticeMessageId: null, attachments: [], createdUtc: new Date().toISOString() };
  store.upsertParked(parked);
  try {
    expect((await h.save({ messagesWhileBusy: "queue" })).ok).toBe(true);
    expect(store.readConfig(store.get(h.record.id)!).messagesWhileBusy).toBe("queue");
    expect((await h.save({ messagesWhileBusy: "interrupt" })).ok).toBe(true);
    expect(store.getParked(parked.id)).toEqual(parked);
    expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
    expect((h.warm as any).disposed).toBe(false);
    expect(h.warm.busy).toBe(true);
  } finally { (h.warm as any).finishPrompt(); await prompt; }
});

describe("a change still waiting on the agent when the controller shuts down", () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const channel = { platform: "discord", id: threadId, parentId: parentRef };
  const saved = (h: Fixture) => {
    const d = h.router.describeConfig(store.get(h.record.id)!);
    return { model: d.model.value, effort: d.effort.value, fast: d.fastMode.value };
  };
  const configure = (h: Fixture, change: { model?: string; effort?: string; fastMode?: boolean }) =>
    h.runtime.configure(store.get(h.record.id)!, store.get(h.record.id)!, change, actor);

  /** The write waits, as on an offline bridge, until shutdown's detach cuts it off. */
  function waitingWrite(h: Fixture, method: "setModel" | "setConfigOption" | "setFastMode" | "applyPermissionMode") {
    let reject!: (cause: Error) => void, entered!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const write = vi.spyOn(h.warm as any, method).mockImplementationOnce(() =>
      new Promise<void>((_resolve, fail) => { reject = fail; entered(); }));
    const cut = () => reject(new Error("ACP connection closed"));
    vi.spyOn(h.warm as any, "detach").mockImplementation(async () => { cut(); });
    return { write, reached, cut };
  }

  async function duringShutdown<T>(h: Fixture, method: Parameters<typeof waitingWrite>[1], change: () => Promise<T>) {
    const waiting = waitingWrite(h, method);
    const result = change();
    void result.catch(() => {});
    await waiting.reached;
    await h.router.disposeAll();
    return { result: await result, write: waiting.write };
  }

  it.each(["configure", "config set", "card"] as const)("keeps an effort changed by %s", async entry => {
    const h = await fixture("copilot");
    try {
      const { result } = await duringShutdown<unknown>(h, "setConfigOption", () => entry === "configure"
        ? configure(h, { effort: "high" })
        : entry === "config set" ? applySet(h, setRequest({ effort: "high" })) : saveCard(h, { effort: "high" }));
      expect(result).toMatchObject(entry === "card" ? { result: { ok: true } } : { ok: true });
      expect(saved(h).effort).toBe("high");
      expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
    } finally { await h.close(); vi.restoreAllMocks(); }
  });

  it.each(["configure", "model command", "config set"] as const)("keeps a model changed by %s", async entry => {
    const h = await fixture("copilot");
    try {
      const { result } = await duringShutdown<unknown>(h, "setModel", () => entry === "configure"
        ? configure(h, { model: "new" })
        : entry === "model command" ? h.runtime.applyModelChange(channel, store.get(h.record.id)!, "new", actor, async () => {})
        : applySet(h, setRequest({ model: "new", effort: "low" })));
      expect(result).toMatchObject({ ok: true });
      expect(saved(h).model).toBe("new");
      expect(store.get(h.record.id)?.acpSessionId).toBe("existing-context");
    } finally { await h.close(); vi.restoreAllMocks(); }
  });

  it.each(["configure", "card"] as const)("keeps Fast turned off by %s, and writes nothing back", async entry => {
    const h = await fixture("codex");
    try {
      await saveCard(h, { fastMode: true });
      expect(saved(h).fast).toBe(true);
      const { result, write } = await duringShutdown<any>(h, "setFastMode", () => entry === "configure"
        ? configure(h, { fastMode: false, effort: "high" }) : saveCard(h, { fastMode: false }));
      expect(write.mock.calls).toEqual([[false]]);
      expect(saved(h)).toMatchObject({ fast: false, ...(entry === "configure" ? { effort: "high" } : {}) });
      if (entry === "configure") {
        expect(result.ok && result.warnings.join(" ")).toContain("controller is restarting");
      } else {
        expect(result.result).toMatchObject({ ok: true, fastRefusal: undefined });
        expect(result.followUp).not.toHaveBeenCalled();
      }
    } finally { await h.close(); vi.restoreAllMocks(); }
  });

  it.each(["config set", "card"] as const)("keeps a permission changed by %s", async entry => {
    const h = await fixture("codex");
    try {
      const { result } = await duringShutdown<unknown>(h, "applyPermissionMode", () => entry === "config set"
        ? applySet(h, setRequest({ permissions: "always" })) : saveCard(h, { permission: "always" }));
      expect(result).toMatchObject(entry === "card" ? { result: { ok: true } } : { ok: true });
      expect(h.router.describeConfig(store.get(h.record.id)!).permission.value).toBe("always");
    } finally { await h.close(); vi.restoreAllMocks(); }
  });

  it("puts the change back when the bridge drops while the controller stays up", async () => {
    const h = await fixture("copilot");
    try {
      const waiting = waitingWrite(h, "setConfigOption");
      const result = configure(h, { effort: "high" });
      void result.catch(() => {});
      await waiting.reached;
      waiting.cut();
      await expect(result).rejects.toThrow("ACP connection closed");
      expect(saved(h).effort).toBe("low");
    } finally { await h.close(); vi.restoreAllMocks(); }
  });
});
