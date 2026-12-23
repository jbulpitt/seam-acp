import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { manifestCatalogSource, readErrorClassification, type AgentAdapter } from "@seam/adapters";
import { BridgeHub } from "../packages/core/src/core/bridge-hub.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { GROK_DISABLED_MESSAGE, isGrokDisabled } from "../packages/core/src/core/parked-agents.js";
import { ModelCatalogService } from "../packages/core/src/core/model-catalog/service.js";
import { ModelCatalogStore } from "../packages/core/src/core/model-catalog/store.js";
import { controllerQuotaProfiles } from "../packages/core/src/core/quota/controller-profiles.js";
import { installAgentLocationDeny } from "../packages/core/src/core/location.js";
import { SeamTokenRegistry } from "../packages/core/src/core/mcp/token-registry.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { agentLocationPickerChoices } from "../packages/core/src/platforms/discord/location.js";
import { bridgeHello } from "../packages/bridge/src/hello.js";
import { PROTOCOL_VERSION } from "@seam/adapters";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { scheduledOccurrenceKey } from "../packages/core/src/core/scheduled-prompts/occurrence-store.js";
import type { Preset } from "../packages/core/src/core/types.js";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";
import { newSubmissionEvidence } from "../packages/core/src/agents/submission-evidence.js";
import { executeGoogleChatCommand } from "../packages/core/src/platforms/google-chat/command-actions.js";
import { queuedBatchActions } from "../packages/core/src/core/parked-prompts/controls.js";
import type { ParkedPrompt } from "../packages/core/src/core/parked-prompts/types.js";
import { DispatchSuspendedError } from "../packages/core/src/core/dispatch/attempt-store.js";

const logger = pino({ level: "silent" }) as any;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture(enabled = false, location = "local", online = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-grok-disabled-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(path.join(dir, "sessions.db"));
  cleanups.push(() => store.close());
  const spawn = vi.fn(() => { throw new Error("disabled agent must not spawn"); });
  const profiles = ["grok", "copilot"].map(id => ({ id, displayName: id, defaultModel: "default", spawn }) as unknown as AgentAdapter);
  const catalog = fixtureModelCatalog(profiles);
  const mux = { spawn, rpc: vi.fn(), releaseStdin: vi.fn() };
  const threadPresets = new Map([["worker", { location }]]);
  const makeRouter = (grokEnabled = enabled) => new SessionRouter({ logger, store, profiles, modelCatalog: catalog, grokEnabled,
    defaultAgentId: "copilot", defaultModel: "default", threadPresets,
    seamMcp: { registry: new SeamTokenRegistry(), getPort: () => undefined,
      isBridgeSession: () => true, muxForLocation: () => mux, bindSessionLocation: () => {} } });
  const router = makeRouter();
  const now = new Date().toISOString();
  const record = { id: "discord:worker", platform: "discord", channelRef: "worker", parentRef: "parent",
    agentId: "grok", acpSessionId: "saved-grok-session", repoPath: dir, configJson: "{}", createdUtc: now, updatedUtc: now };
  const savedRecord = { ...record, namePrefix: null };
  store.upsert(savedRecord);
  const preset: Preset = { id: "grok-preset", name: "saved-grok", projectRef: null, description: null,
    agentId: "grok", model: "default", effort: null, repoPath: dir, role: null, disableThreadPrefix: null,
    permission: null, toolsAllow: null, toolsExclude: null, instructions: null, statusCardStyle: null,
    createdBy: "fixture", createdUtc: now, updatedUtc: now };
  store.upsertPreset(preset);
  const row: ScheduledPrompt = { id: "grok-schedule", platform: "discord", channelRef: "worker", parentRef: "parent",
    name: "Saved Grok schedule", promptText: "synthetic input", cron: "* * * * *", timezone: "UTC", model: null,
    cwd: null, targetChannel: null, outputType: "card", sessionMode: "isolated", catchupSeconds: 0, enabled: true,
    legacyAttachmentCount: 0, createdBy: "fixture", createdUtc: now, updatedUtc: now, lastRunUtc: null,
    lastStatus: null, nextRunUtc: null, pinnedSessionId: null };
  store.upsertScheduled(row);
  const adapter = { sendPanel: vi.fn(async (channel: any, _panel: unknown) => ({ channel, id: "panel" })),
    sendMessage: vi.fn(async (channel: any, _text: string) => ({ channel, id: "message" })),
    editPanel: vi.fn(async () => {}), editMessage: vi.fn(async () => {}),
    findMessageByNonce: vi.fn(async () => ({ status: "absent" })),
    getThreadLiveState: vi.fn(async () => ({ archived: false, locked: false })) };
  const orch = new Orchestrator({ logger, store, router, adapter: adapter as any, renderer: discordRenderer,
    modelCatalog: catalog, config: { DATA_DIR: dir, REPOS_ROOT: dir, TURN_TIMEOUT_SECONDS: 30,
      GROK_ENABLED: enabled, REPO_EMOJIS: new Map(), SEAM_TURN_RESUME_ENABLED: true, channelPresets: new Map(), threadPresets,
      bridgePresets: new Map([[location, { id: location }]]) } as any });
  const onBridgeReady = vi.fn(() => () => {});
  orch.setBridgeHub({ isBridgeReady: () => online, get: () => online ? { mux } : undefined, markSessionBridge() {},
    installedAgentsByHost: () => new Map(),
    onBridgeReady, defaultCwdForLocation: () => dir, mcpServersForBridgeSpawn: () => undefined } as any);
  cleanups.push(() => orch.suspendForRestart());
  return { dir, store, router, makeRouter, record: savedRecord, preset, row, spawn, mux, adapter, orch, profiles, catalog, onBridgeReady };
}

function visible(h: ReturnType<typeof fixture>): string {
  return JSON.stringify([h.adapter.sendPanel.mock.calls, h.adapter.editPanel.mock.calls,
    h.adapter.sendMessage.mock.calls, h.adapter.editMessage.mock.calls]);
}

function waitingBatch(h: ReturnType<typeof fixture>, platform: "discord" | "google-chat") {
  const record = { ...h.record, id: `${platform}:worker`, platform };
  h.store.upsert(record);
  const channel = { platform, id: record.channelRef, parentId: record.parentRef };
  const batch: ParkedPrompt = { id: "waiting-grok", platform, channelRef: record.channelRef,
    parentRef: record.parentRef, location: "local", kind: "user_queue", prompt: "KEEP THIS BATCH",
    authorId: "fixture", authorName: "Fixture", noticeMessageId: "notice", revision: 1,
    deliveryChannel: platform === "google-chat" ? { platform, id: "worker.topic", parentId: "worker" } : channel,
    attachments: [{ filename: "keep.bin", mime: "application/octet-stream", size: 4, storageId: "contribution" }],
    createdUtc: new Date().toISOString() };
  h.store.upsertParked(batch);
  return { record, channel, batch: h.store.getParked(batch.id)! };
}

describe("controller Grok off switch", () => {
  it.each([true, false])("keeps the real disabled cause on an unsent suspended handoff (host online=%s)", async online => {
    const h = fixture(false, "remote-a", online);
    const spec = { id: "retained-unsent-grok", target: "worker", prompt: "synthetic unsent brief",
      kind: "handoff" as const, session: "isolated" as const, agentId: "grok", reportBack: false };
    h.store.turnAttempts.registerOwner("prior-controller");
    const old = h.store.turnAttempts.claim(spec, "recorded-identity", "prior-controller");
    h.store.turnAttempts.suspend(old.id, old.ownerBoot);
    const before = h.store.turnAttempts.get(spec.id);
    const refusal = await h.orch.dispatchInjectTurn(spec).catch(error => error);
    expect(refusal).toBeInstanceOf(DispatchSuspendedError);
    expect(refusal).toMatchObject({ suspension: "defect", reason: expect.stringContaining(GROK_DISABLED_MESSAGE),
      cause: expect.objectContaining({ message: GROK_DISABLED_MESSAGE }) });
    expect(h.store.turnAttempts.get(spec.id)).toEqual(before);
    expect(before).toMatchObject({ state: "suspended", generation: 1, promptStarted: false,
      acpSessionId: null, outcome: null });
    expect(before?.submissions ?? []).toEqual([]);
    expect(h.spawn).not.toHaveBeenCalled(); expect(h.mux.rpc).not.toHaveBeenCalled();
    expect(h.onBridgeReady).not.toHaveBeenCalled();
  });

  it("keeps an ordinary setup exception as the cause of the same pre-admission suspension", async () => {
    const h = fixture();
    const spec = { id: "retained-unsent-setup", target: "worker", preset: "saved-worker",
      prompt: "synthetic unsent brief", kind: "handoff" as const, session: "isolated" as const };
    h.store.turnAttempts.registerOwner("prior-controller");
    const old = h.store.turnAttempts.claim(spec, "recorded-identity", "prior-controller");
    h.store.turnAttempts.suspend(old.id, old.ownerBoot);
    const before = h.store.turnAttempts.get(spec.id);
    const cause = new Error("synthetic preset lookup failed: database is busy");
    vi.spyOn(h.store, "getPresetByNameScoped").mockImplementation(() => { throw cause; });
    const refusal = await h.orch.dispatchInjectTurn(spec).catch(error => error);
    expect(refusal).toBeInstanceOf(DispatchSuspendedError);
    expect(refusal).toMatchObject({ suspension: "defect", reason: expect.stringContaining(cause.message), cause });
    expect(h.store.turnAttempts.get(spec.id)).toEqual(before);
    expect(h.spawn).not.toHaveBeenCalled(); expect(h.mux.rpc).not.toHaveBeenCalled();
  });

  it.each(["discord", "google-chat"] as const)("refuses a disabled %s batch Interrupt before admission, including repeat clicks, and keeps Cancel usable", async platform => {
    const h = fixture();
    const { record, channel, batch } = waitingBatch(h, platform);
    const submit = vi.spyOn(h.orch, "submitUserMessage").mockResolvedValue(undefined);
    const abort = vi.spyOn(h.router, "abortTurn");
    const cleanup = vi.spyOn(h.orch as any, "cleanupParkedAttachments").mockResolvedValue(undefined);
    const warm = { busy: true, kill: vi.fn() };
    (h.router as any).runtimes.set(record.id, warm);
    const replyEphemeral = vi.fn(async (_text: string) => {});
    const controls = queuedBatchActions(batch)[0]!;
    const event = { channel, interactionId: "blocked-interrupt", messageId: batch.noticeMessageId,
      customId: controls.find(button => button.label === "Interrupt")!.customId, userId: "fixture", replyEphemeral };
    await (h.orch as any).handleQueuedBatchComponent(event);
    await (h.orch as any).handleQueuedBatchComponent(event);
    expect(replyEphemeral.mock.calls.map(call => call[0])).toEqual([GROK_DISABLED_MESSAGE, GROK_DISABLED_MESSAGE]);
    expect(h.store.getParked(batch.id)).toEqual(batch);
    expect(h.store.getInbound(`batch_${createHash("sha256").update(`${platform}:${event.interactionId}`).digest("base64url")}`)).toBeNull();
    expect(submit).not.toHaveBeenCalled(); expect(abort).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled(); expect(warm.kill).not.toHaveBeenCalled();
    expect(h.router.getRuntime(record.id)).toBe(warm);
    await (h.orch as any).handleQueuedBatchComponent({ ...event, interactionId: "still-can-cancel",
      customId: controls.find(button => button.label === "Cancel")!.customId });
    expect(h.store.getParked(batch.id)).toBeNull();
    expect(replyEphemeral).toHaveBeenLastCalledWith(expect.stringContaining("Cancelled the waiting messages"));
    expect(abort).not.toHaveBeenCalled(); expect(warm.kill).not.toHaveBeenCalled();
  });

  it.each(["queue", "interrupt"] as const)("Discord /%s refuses disabled Grok before a success acknowledgement and leaves the batch intact", async action => {
    const h = fixture(); const { channel, batch } = waitingBatch(h, "discord");
    const submit = vi.spyOn(h.orch, "submitUserMessage").mockResolvedValue(undefined);
    const reply = vi.fn(async () => {});
    await (h.orch as any).cmdUserMessage({ id: "disabled-command", channelId: channel.id,
      channel: { id: channel.id, parentId: channel.parentId, isThread: () => true },
      user: { id: "fixture", username: "Fixture" }, options: { getString: () => "REPLACEMENT" },
      replied: false, deferred: false, reply }, action);
    expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: GROK_DISABLED_MESSAGE }));
    expect(submit).not.toHaveBeenCalled(); expect(h.store.getParked(batch.id)).toEqual(batch);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it.each(["queue", "interrupt"] as const)("Chat /%s refuses disabled Grok before admission and leaves the batch intact", async action => {
    const h = fixture(); const { channel, batch } = waitingBatch(h, "google-chat");
    const submitUserMessage = vi.fn(async () => {}), respond = vi.fn(async (_channel: unknown, _text: string) => {});
    const result = await executeGoogleChatCommand({ command: action, args: "REPLACEMENT", space: "spaces/worker",
      thread: "spaces/worker/threads/topic", messageId: "disabled-command", user: { id: "fixture", name: "Fixture" } }, {
      channelFor: () => channel, router: h.router, store: h.store, submitUserMessage, respond,
    } as any);
    expect(result).toMatchObject({ command: "usage", requestedCommand: action, message: GROK_DISABLED_MESSAGE });
    expect(respond).toHaveBeenCalledExactlyOnceWith(channel, GROK_DISABLED_MESSAGE);
    expect(submitUserMessage).not.toHaveBeenCalled(); expect(h.store.getParked(batch.id)).toEqual(batch);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it.each([false, true])("accepts host inventory with GROK_ENABLED=%s without changing the bridge advertisement", async enabled => {
    const hub = Object.assign(Object.create(BridgeHub.prototype), { config: { GROK_ENABLED: enabled },
      connections: new Map(), readyEvents: new EventEmitter(), logger });
    for (const location of ["local", "remote-a"]) {
      const mux = { helloAck: vi.fn(), rpc: vi.fn(async () => ({})) };
      const hello = bridgeHello({ bridgeId: location, instanceId: location, protocolVersion: PROTOCOL_VERSION,
        host: { os: "linux", arch: "x64" }, agents: ["grok", "copilot"].map(agentId => ({ agentId, version: 1, installed: true })) });
      const before = JSON.stringify(hello);
      await hub.onHello(location, mux, hello);
      expect(mux.helloAck).toHaveBeenCalledWith(true);
      expect(hub.installedAgentsByHost().get(location)).toEqual(new Set(enabled ? ["grok", "copilot"] : ["copilot"]));
      expect(mux.rpc.mock.calls.map((call: any[]) => call[2].agentId)).toEqual(enabled ? ["grok", "copilot"] : ["copilot"]);
      expect(JSON.stringify(hello)).toBe(before);
      expect(hub.isBridgeReady(location)).toBe(true);
    }
    expect(hub.listConnected().flatMap((bridge: any) => [...bridge.agents.keys()]).includes("grok")).toBe(enabled);
  });

  it.each(["local", "remote-a"])("refuses a saved warm %s selection despite cached metadata, without killing its runtime", async location => {
    const h = fixture(false, location);
    const warm = { markActivity: vi.fn(), kill: vi.fn(), prompt: vi.fn() };
    (h.router as any).runtimes.set(h.record.id, warm);
    expect(h.router.getProfile("grok", location)).toBeUndefined();
    expect(h.router.listProfiles(location).map(profile => profile.id)).toEqual(["copilot"]);
    let cause: unknown;
    try { await h.router.getOrStartRuntime(h.record); } catch (error) { cause = error; }
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toBe(GROK_DISABLED_MESSAGE);
    expect(readErrorClassification(cause)?.errorKind).toBe("invalid_request");
    expect(h.router.getRuntime(h.record.id)).toBe(warm);
    expect(warm.kill).not.toHaveBeenCalled();
    expect(warm.prompt).not.toHaveBeenCalled();
    expect(warm.markActivity).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.store.get(h.record.id)).toEqual(h.record);
    expect(h.store.getPreset(h.preset.id)).toEqual(h.preset);
  });

  it("reattaches already-running work while disabled and observes its completion without another request", async () => {
    const h = fixture();
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      stderr: new PassThrough(), killed: false, kill: vi.fn() });
    const writes = vi.fn(); child.stdin.on("data", writes);
    const runtime = h.router.adoptRecoveryRuntime(h.record, child as any, h.record.acpSessionId, { busy: true });
    cleanups.push(() => runtime.detach());
    expect(runtime.busy).toBe(true);
    child.emit("remoteSession", { acpSessionId: h.record.acpSessionId, busy: false });
    await runtime.idle();
    expect(runtime.getSessionInfo()?.sessionId).toBe(h.record.acpSessionId);
    expect(runtime.busy).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    await expect(h.router.getOrStartRuntime(h.record)).rejects.toThrow(GROK_DISABLED_MESSAGE);
  });

  it.each([true, false])("retains host identity for cold adoption without a registry/cache (advertised metadata=%s)", async hasMetadata => {
    const h = fixture(false, "remote-a");
    const store = new ModelCatalogStore(path.join(h.dir, "cold-catalog.db"));
    cleanups.push(() => store.close());
    const fetch = vi.fn(async () => { throw new Error("adoption must not fetch a catalog"); });
    const catalog = new ModelCatalogService({ store, logger, bindings: () => [], fetch });
    cleanups.push(() => catalog.stop());
    const metadata = { displayName: "Retained synthetic Grok", defaultModel: "default",
      catalogScope: { fingerprint: "f".repeat(64), provider: "synthetic" } };
    const hub = Object.assign(Object.create(BridgeHub.prototype), { config: { GROK_ENABLED: false },
      connections: new Map(), readyEvents: new EventEmitter(), logger });
    const mux = { helloAck: vi.fn(), rpc: vi.fn() };
    await hub.onHello("remote-a", mux, bridgeHello({ bridgeId: "remote-a", instanceId: "cold-controller",
      protocolVersion: PROTOCOL_VERSION, host: { os: "linux", arch: "x64" },
      agents: [{ agentId: "grok", version: 1, installed: true, ...(hasMetadata ? { metadata } : {}) }] }));
    const cold = new SessionRouter({ logger, store: h.store, profiles: [], modelCatalog: catalog,
      grokEnabled: false, defaultAgentId: "copilot", defaultModel: "default",
      threadPresets: new Map([["worker", { location: "remote-a" }]]),
      profileIds: location => hub.installedAgentsByHost(true).get(location) ?? [],
      profileMetadata: (id, location, retained) => hub.agentMetadata(location, id, retained),
      profileCatalog: () => ({ scope: () => metadata.catalogScope, fetch }),
      executionBridge: { isBridgeSession: () => true, muxForLocation: () => h.mux } });
    expect(catalog.knownBindings()).toEqual([]);
    expect(cold.listProfiles("remote-a")).toEqual([]);
    expect(cold.getProfile("grok", "remote-a")).toBeUndefined();
    expect(hub.agentMetadata("remote-a", "grok")).toBeUndefined();
    expect(hub.installedAgentsByHost().get("remote-a")).toEqual(new Set());
    expect(hub.installedAgentsByHost(true).get("remote-a")).toEqual(new Set(["grok"]));
    expect(cold.getProfile("grok", "remote-a", true)?.displayName).toBe(hasMetadata ? metadata.displayName : "grok");
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      stderr: new PassThrough(), killed: false, kill: vi.fn() });
    const writes = vi.fn(); child.stdin.on("data", writes);
    const runtime = cold.adoptRecoveryRuntime(h.record, child as any, h.record.acpSessionId, { busy: true });
    cleanups.push(() => runtime.detach());
    child.emit("remoteSession", { acpSessionId: h.record.acpSessionId, busy: false });
    await runtime.idle();
    expect(runtime.getSessionInfo()?.sessionId).toBe(h.record.acpSessionId);
    expect(runtime.busy).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(mux.rpc).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["abort", "inbox"].flatMap(mode => [true, false].map(online => ({ mode, online }))))
  ("refuses raw Discord input before $mode preemption or parking (online=$online), preserving the executing receipt", async ({ mode, online }) => {
    const h = fixture(false, "remote-a", online);
    (h.orch as any).config.SEAM_MIDTURN_REPLY_MODE = mode;
    const now = new Date().toISOString();
    h.store.admitInbound({ messageId: "old-message", platform: "discord", channelRef: "worker", parentRef: "parent",
      sessionRecordId: h.record.id, authorId: "fixture", authorName: null, text: "already executing", attachments: [],
      preemptive: false, createdUtc: now });
    h.store.claimInbound("old-message", 0, now);
    h.store.turnAttempts.registerOwner("executing-owner");
    const old = h.store.turnAttempts.claim({ id: "inbound-old-message", target: "worker", session: "live",
      prompt: "already executing", createdUtc: now }, "existing-identity", "executing-owner", "inbound");
    h.store.turnAttempts.bind(old, h.record.acpSessionId);
    h.store.turnAttempts.startPrompt(old);
    h.store.turnAttempts.recordSubmission(old, { ...newSubmissionEvidence(h.record.acpSessionId),
      phase: "local_write_completed", localWriteCompletedUtc: now });
    const oldAttempt = h.store.turnAttempts.get(old.id);
    const oldInbound = h.store.getInbound("old-message");
    const warm = { busy: true, lastActivityAtMs: Date.now(), cancel: vi.fn(), kill: vi.fn(), prompt: vi.fn() };
    (h.router as any).runtimes.set(h.record.id, warm);
    let release!: () => void;
    const oldQueue = new Promise<void>(resolve => { release = resolve; });
    (h.orch as any).channelQueues.set("worker", oldQueue);
    const abort = vi.spyOn(h.router, "abortTurn").mockImplementation(async () => { release(); return "idle" as any; });
    const cancelElicitation = vi.spyOn((h.orch as any).elicitations, "cancelForSession").mockResolvedValue(0);
    const cancelAction = vi.spyOn((h.orch as any).actionCards, "cancelForSession").mockResolvedValue(0);
    const inbox = vi.spyOn(h.orch as any, "routeMidTurnReplyToInbox").mockResolvedValue(undefined);
    const park = vi.spyOn(h.orch as any, "tryParkForOfflineBridge");
    const onAdmitted = vi.fn();
    const msg = { messageId: "new-message", channel: { platform: "discord", id: "worker", parentId: "parent" },
      authorId: "fixture", authorIsBot: false, text: "new synthetic input", raw: { id: "new-message" }, onAdmitted };
    try {
      await (h.orch as any).handleIncomingMessage(msg);
      expect(abort).not.toHaveBeenCalled();
      expect(cancelElicitation).not.toHaveBeenCalled();
      expect(cancelAction).not.toHaveBeenCalled();
      expect(inbox).not.toHaveBeenCalled();
      expect(park).not.toHaveBeenCalled();
      expect(h.store.getParkedByChannel("discord", "worker")).toBeNull();
      expect(h.store.getInbound(msg.messageId)).toMatchObject({ state: "completed", preemptive: false });
      expect(h.store.turnAttempts.get("inbound-new-message")).toMatchObject({ source: "inbound", state: "completed",
        promptStarted: false, acpSessionId: null, deliveryDone: true,
        outcome: { status: "failed", error: GROK_DISABLED_MESSAGE } });
      expect(h.store.turnAttempts.get("inbound-new-message")?.submissions ?? []).toEqual([]);
      expect(h.store.turnAttempts.get(old.id)).toEqual(oldAttempt);
      expect(h.store.getInbound("old-message")).toEqual(oldInbound);
      expect(h.router.getRuntime(h.record.id)).toBe(warm);
      expect((h.orch as any).channelQueues.get("worker")).toBe(oldQueue);
      expect(h.adapter.sendMessage).toHaveBeenCalledExactlyOnceWith(msg.channel, GROK_DISABLED_MESSAGE,
        expect.objectContaining({ enforceNonce: true }));
      expect(h.adapter.sendPanel).not.toHaveBeenCalled();
      await (h.orch as any).handleIncomingMessage(msg);
      expect(h.adapter.sendMessage).toHaveBeenCalledTimes(1);
      expect(h.spawn).not.toHaveBeenCalled();
      expect(h.mux.rpc).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it("keeps ordinary offline parking for another agent when Grok is disabled", async () => {
    const h = fixture(false, "remote-a", false);
    h.store.upsert({ ...h.record, agentId: "copilot" });
    await (h.orch as any).handleIncomingMessage({ messageId: "copilot-message", raw: { id: "copilot-message" },
      channel: { platform: "discord", id: "worker", parentId: "parent" }, authorId: "fixture", authorIsBot: false,
      text: "ordinary synthetic input" });
    expect(h.store.getParkedByChannel("discord", "worker")).toMatchObject({ location: "remote-a" });
    expect(visible(h)).not.toContain(GROK_DISABLED_MESSAGE);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("re-enables the saved configuration without a migration or replacement choice", () => {
    const h = fixture(false, "remote-a");
    expect(h.router.getProfile("grok", "remote-a")).toBeUndefined();
    const enabled = h.makeRouter(true);
    expect(enabled.listProfiles("remote-a").map(profile => profile.id)).toContain("grok");
    expect(enabled.planRuntimeSpawn(h.record)).toMatchObject({ agentId: "grok", location: "remote-a", model: "default" });
    expect(h.store.get(h.record.id)).toEqual(h.record);
    expect(h.store.getPreset(h.preset.id)).toEqual(h.preset);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("keeps existing host restrictions on retained metadata", () => {
    const h = fixture();
    installAgentLocationDeny(h.router, [{ agentId: "grok", location: "local" }]);
    expect(h.router.getProfile("grok", "local", true)).toBeUndefined();
    expect(() => h.router.planRuntimeSpawn(h.record, true)).toThrow();
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("keeps cached offline catalog metadata for adoption and re-enabling, without refreshing disabled Grok", async () => {
    const h = fixture(false, "offline-host", false);
    const store = new ModelCatalogStore(path.join(h.dir, "catalog.db"));
    cleanups.push(() => store.close());
    const source = manifestCatalogSource({ provider: "synthetic", backend: "fixture", credentialProfile: "test",
      defaultModel: "default", source: "fixture", adapterVersion: 1, applicationMode: "freshSession",
      models: () => [{ modelId: "default", name: "Synthetic model" }] });
    const fetch = vi.fn(() => source.fetch());
    const all = ["grok", "copilot"].map(agentId => ({ agentId, location: "offline-host" }));
    let enabled = true;
    let online = true;
    const catalog = new ModelCatalogService({ store, logger,
      bindings: () => all.filter(({ agentId }) => !isGrokDisabled(agentId, enabled)),
      withheld: ({ agentId }) => isGrokDisabled(agentId, enabled) ? GROK_DISABLED_MESSAGE : null,
      fetch, isOnline: () => online });
    cleanups.push(() => catalog.stop());
    await catalog.refreshAll();
    const saved = catalog.lookup(all[0]!).snapshot;
    expect(saved).not.toBeNull();
    enabled = false; fetch.mockClear();
    await catalog.refreshAll();
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockClear();
    expect(await catalog.refresh(all[0]!)).toMatchObject({ result: "unavailable", error: expect.stringContaining(GROK_DISABLED_MESSAGE) });
    expect(fetch).not.toHaveBeenCalled();
    expect(catalog.lookup(all[0]!).snapshot).toEqual(saved);
    online = false;
    const cold = new SessionRouter({ logger, store: h.store, profiles: [], modelCatalog: catalog,
      profileIds: () => catalog.knownBindings().map(binding => binding.agentId), grokEnabled: false,
      defaultAgentId: "copilot", defaultModel: "default" });
    expect(cold.listProfiles("offline-host").map(profile => profile.id)).toEqual(["copilot"]);
    expect(cold.getProfile("grok", "offline-host")).toBeUndefined();
    expect(cold.getProfile("grok", "offline-host", true)?.id).toBe("grok");
    Object.assign(h.orch, { modelCatalog: catalog });
    const choices = agentLocationPickerChoices(cold.listProfiles("offline-host"), {
      bridges: [{ id: "offline-host", shortName: "offline", emoji: "🌐" }] as any,
      connected: new Set(), agentsByHost: (h.orch as any).catalogAgentsByHost() });
    expect(choices.map(choice => choice.value)).toEqual(["copilot@offline-host"]);
    enabled = true; online = true;
    expect((await catalog.refresh(all[0]!)).ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each((["live", "isolated"] as const).flatMap(mode => [true, false].map(online => ({ mode, online }))))
  ("settles a disabled $mode schedule with host online=$online without submission or changing its saved selection", async ({ mode, online }) => {
    const h = fixture(false, "remote-a", online);
    h.store.upsertScheduled({ ...h.row, sessionMode: mode });
    const key = scheduledOccurrenceKey(h.row.id);
    await h.orch.runScheduledPrompt(h.row.id, key);
    const occurrence = h.store.scheduledOccurrences.get(key.id);
    expect(occurrence).toMatchObject({ settled: true });
    const attempt = h.store.turnAttempts.get(key.id);
    expect(attempt?.outcome).toMatchObject({ status: "failed", error: GROK_DISABLED_MESSAGE });
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toContain(GROK_DISABLED_MESSAGE);
    expect(attempt?.submissions ?? []).toEqual([]);
    expect(attempt?.remoteRecovery).toBeFalsy();
    expect(visible(h)).toContain(GROK_DISABLED_MESSAGE);
    expect(h.adapter.sendPanel).toHaveBeenCalledTimes(1);
    await h.orch.runScheduledPrompt(h.row.id, key);
    expect(h.adapter.sendPanel).toHaveBeenCalledTimes(1);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.mux.rpc).not.toHaveBeenCalled();
    expect(h.onBridgeReady).not.toHaveBeenCalled();
    expect(h.store.get(h.record.id)?.agentId).toBe("grok");
    expect(h.store.getScheduled(h.row.id)?.enabled).toBe(true);
  });

  it.each((["thread", "agent", "bare agent", "preset"] as const)
    .flatMap(selection => [true, false].map(online => ({ selection, online }))))
  ("settles a saved $selection handoff with host online=$online before waiting or submitting", async ({ selection, online }) => {
    const h = fixture(false, "remote-a", online);
    const id = `disabled-${selection}`;
    const spec = { id, target: "worker", prompt: "synthetic input", kind: "handoff" as const,
      session: selection === "thread" ? "live" as const : "isolated" as const, reportBack: false,
      ...(selection === "agent" ? { agentId: "grok" } : {}),
      ...(selection === "bare agent" ? { preset: "grok" } : {}),
      ...(selection === "preset" ? { preset: h.preset.name } : {}), createdUtc: new Date().toISOString() };
    h.store.turnAttempts.admit(spec);
    await h.orch.observeQueuedDispatch(spec);
    await expect(h.orch.dispatchInjectTurn(spec))
      .rejects.toThrow(GROK_DISABLED_MESSAGE);
    expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "completed", deliveryDone: false,
      outcome: { status: "failed", error: GROK_DISABLED_MESSAGE } });
    expect(h.store.turnAttempts.get(id)?.submissions ?? []).toEqual([]);
    expect(h.store.turnAttempts.isDeliveryProven(id)).toBe(false);
    expect(visible(h)).toContain(GROK_DISABLED_MESSAGE);
    expect(h.adapter.sendPanel).toHaveBeenCalledTimes(1);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.mux.rpc).not.toHaveBeenCalled();
    expect(h.store.getPreset(h.preset.id)).toEqual(h.preset);
    expect(h.onBridgeReady).not.toHaveBeenCalled();
  });

  it.each([false, true])("matches quota registration to GROK_ENABLED=%s without touching other sources", enabled => {
    const { profiles } = controllerQuotaProfiles({ GROK_ENABLED: enabled, COPILOT_PROFILES: [], CLAUDE_PROFILES: [],
      CODEX_ENABLED: false, AGY_ENABLED: false, AGY_OLD_ROLLBACK_ENABLED: false,
      OLLAMA_CLOUD_ENABLED: false, ZAI_ENABLED: false } as any, logger);
    expect(profiles.map(profile => profile.id)).toEqual(enabled ? ["copilot", "claude", "grok"] : ["copilot", "claude"]);
  });
});
