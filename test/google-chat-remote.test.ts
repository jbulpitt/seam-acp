import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { BridgeUnreachableError, type AgentAdapter } from "@seam/adapters";
import { pino } from "pino";
import { buildChannelPresetMaps, type Config } from "../packages/core/src/config.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { ParkedPromptManager } from "../packages/core/src/core/parked-prompts/manager.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { GoogleDriveUploader } from "../packages/core/src/core/files/google-drive-upload.js";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import { bindGoogleChatSession, bindGoogleChatSessionSpace, prepareGoogleChatSpaceSelection } from "../packages/core/src/platforms/google-chat/command-actions.js";
import { multiplexChatAdapters } from "../packages/core/src/platforms/google-chat/multiplex.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import type { ChannelRef } from "../packages/core/src/platforms/chat-adapter.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { localBridgeHub, localBridgeWiring } from "./local-bridge-fixture.js";

const remote = "remote-949", remoteCwd = "/remote/projects/chat-repo", model = "synthetic-model";
const channel = { platform: "google-chat", id: "dm.thread", parentId: "dm" };
const logger = pino({ level: "silent" }) as any;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function event(text = "Tiny task", commandId?: number, thread = "thread") {
  return { type: "MESSAGE", space: { name: "spaces/dm", spaceType: "DIRECT_MESSAGE" },
    user: { name: "users/42", displayName: "Tester" }, message: {
      name: `spaces/dm/messages/${thread}-${commandId ?? "message"}`, text, argumentText: text, threadReply: true,
      thread: { name: `spaces/dm/threads/${thread}` }, ...(commandId ? { slashCommand: { commandId } } : {}),
    } };
}

/** Real Chat admission, SQL, presets, router and ACP; only Google/bridge transport is synthetic. */
function setup(presets: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-chat-remote-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "presets.json");
  writeFileSync(file, JSON.stringify({ ...presets, bridges: { [remote]: { tokenHash: "a".repeat(64) } } }));
  const maps = buildChannelPresetMaps(file);
  const store = new SessionStore(path.join(dir, "test.db"));
  cleanups.push(() => store.close());
  const prompts: string[] = [], launches: any[] = [], sessions: any[] = [];
  const bindings = new Map<string, string>();
  let sequence = 0, final = "CHAT949_FINAL";
  const spawn = (launch: any) => {
    launches.push(launch);
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, { stdin, stdout, stderr, pid: undefined, killed: false, exitCode: null,
      kill() { this.killed = true; emitter.emit("exit", null, "SIGTERM"); return true; } });
    const configOptions = [{ id: "model", name: "Model", type: "select" as const, currentValue: model,
      options: [{ value: model, name: model }] }];
    agent({ name: "chat-remote-fixture" })
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }))
      .onRequest(methods.agent.session.new, ({ params }) => { sessions.push(params); return { sessionId: `chat-acp-${++sequence}`, configOptions }; })
      .onRequest(methods.agent.session.load, ({ params }) => ({ sessionId: params.sessionId, configOptions }))
      .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions }))
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        prompts.push(params.prompt.map(part => part.type === "text" ? part.text : "").join("\n"));
        await client.notify(methods.client.session.update, { sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: final } } });
        return { stopReason: "end_turn" };
      })
      .onNotification(methods.agent.session.cancel, () => {})
      .connect(ndJsonStream(Writable.toWeb(stdout), Readable.toWeb(stdin)));
    return child as any;
  };
  const profile = { id: "codex", displayName: "Codex fixture", defaultModel: model,
    spawn: vi.fn(() => { throw new Error("must use the bound bridge"); }),
    sessionManager: { deleteSession: async () => {}, getTranscript: async () => "" } } as unknown as AgentAdapter;
  const modelCatalog = fixtureModelCatalog([profile]);
  const wiring = localBridgeWiring(spawn);
  wiring.bindSessionLocation = (id, location) => { bindings.set(id, location); };
  const router = new SessionRouter({ logger, store, profiles: [profile], modelCatalog, ...maps,
    defaultAgentId: profile.id, defaultModel: model, defaultCwd: dir,
    executionBridge: wiring as any, seamMcp: wiring });
  cleanups.push(() => router.disposeAll());
  const request = vi.fn(async (_scope: string, req: any): Promise<any> => {
    if (req.method === "GET" && req.url.endsWith("/members")) return { memberships: [
      { state: "JOINED", member: { type: "HUMAN", email: "viewer@example.org" } },
    ] };
    if (req.params?.fields === "membershipCount") return { membershipCount: { joinedDirectHumanUserCount: 1 } };
    if (req.responseType === "arraybuffer") return Buffer.from("CHAT949_INCOMING_BYTES");
    if (req.method === "POST" && req.url.endsWith("/spaces")) return { name: "spaces/session-new", displayName: req.data.displayName,
      spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES", spaceUri: "https://chat.google.com/room/session-new" };
    if (req.method === "POST" && req.url.endsWith("/members")) return { name: "spaces/session-new/members/42" };
    if (req.method === "PATCH") return {};
    const space = req.url.replace("https://chat.googleapis.com/v1/", "").replace(/\/messages$/, "");
    return { name: `${space}/messages/app-${++sequence}`, thread: req.data?.thread ?? { name: `${space}/threads/new` } };
  });
  const driveRequest = vi.fn(async (req: any): Promise<any> => req.method === "POST"
    ? { data: {}, headers: new Headers({ location: "https://drive.example/upload" }) }
    : { data: { id: "remote-file", webViewLink: "https://drive.example/remote-file" }, headers: new Headers() });
  const drive = new GoogleDriveUploader({ credentialsFile: "/not-read.json", folderId: "shared-drive",
    sharing: { kind: "members-only" } }, { request: driveRequest });
  const chat = new GoogleChatAdapter({ api: { request }, subscription: "projects/test/subscriptions/events",
    allowedUserIds: new Set(["users/42"]), defaultCwd: remoteCwd, defaultLocation: remote,
    logger, writeIntervalMs: 0, driveUploader: drive, nativeImages: true, mediaUser: "users/42", spaceEvents: { start: vi.fn(), stop: vi.fn(), handle: vi.fn(),
      space: () => undefined, appUser: () => "users/seam", recordAppUser: vi.fn(), register: vi.fn() } } as any);
  const discord = { platform: "discord", onMessage() {}, sendMessage: vi.fn() } as any;
  const adapter = multiplexChatAdapters([discord, chat]);
  const config = { ...maps, DATA_DIR: dir, REPOS_ROOT: dir, CHANNEL_PRESETS_FILE: file,
    DEFAULT_AGENT: profile.id, DEFAULT_MODEL: model, GOOGLE_CHAT_DEFAULT_AGENT: profile.id,
    GOOGLE_CHAT_DEFAULT_MODEL: model, GOOGLE_CHAT_DEFAULT_CWD: remoteCwd, GOOGLE_CHAT_DEFAULT_LOCATION: remote,
    TURN_TIMEOUT_SECONDS: 15, SEAM_TURN_RESUME_ENABLED: true,
    SEAM_CONFIG_ADMIN_USER_IDS: new Set(), SEAM_PARTICIPANT_USER_IDS: new Set(),
    REPO_EMOJIS: new Map(), ATTACH_ALLOW_ANY_PATH: false } as unknown as Config;
  const orch = new Orchestrator({ logger, store, router, adapter, config, modelCatalog, renderer: discordRenderer });
  const hub = localBridgeHub([profile], dir, wiring) as any;
  let ready = true;
  const readyListeners = new Set<(location: string) => void>();
  hub.isBridgeReady = (location: string) => ready && ["local", remote].includes(location);
  hub.onBridgeReady = vi.fn((callback: (location: string) => void) => { readyListeners.add(callback); return () => readyListeners.delete(callback); });
  hub.writeAttachment = vi.fn(async (_location: string, _cwd: string, filename: string, _bytes: Uint8Array) => ({ path: `${remoteCwd}/.attachments/${filename}` }));
  hub.sessionBridgeId = (id: string) => bindings.get(id);
  hub.readAttachmentForSession = vi.fn(async () => ({ bytes: Buffer.from("CHAT949_REMOTE_OUTPUT"), filename: "out.bin", size: 21 }));
  orch.setBridgeHub(hub);
  chat.setCommandDeps({ store, router, mutation: orch.getConfigMutation(), runtimeTransition: orch.getRuntimeTransition(),
    cancelChannel: (ch: ChannelRef) => orch.cancelChannel(ch), deliveryForChannel: (ch: ChannelRef, id?: string) => orch.deliveryForChannel(ch, id) } as any);
  chat.installSessionSpaces({ config, prepare: selection => prepareGoogleChatSpaceSelection(selection, {
    router, modelCatalog, configPlan: { prepareRepoChange: async () => ({ ok: true, cwd: remoteCwd }) } as any, defaultCwd: remoteCwd }),
    bind: (ch, snapshot, actor) => bindGoogleChatSessionSpace(ch, snapshot, { store, router,
      mutation: orch.getConfigMutation() }, actor) });
  if ((presets.threads as any)?.["google-chat:dm.thread"]) router.ensureSessionRecord({ platform: channel.platform,
    channelRef: channel.id, parentRef: "dm", cwd: dir });
  else bindGoogleChatSession(channel, { store, router, mutation: orch.getConfigMutation(), cwd: remoteCwd, location: remote }, { id: "42", name: "Tester" });
  let work: Promise<void> = Promise.resolve();
  chat.onMessage(msg => { work = (orch as any).handleIncomingMessage(msg); return work; });
  const deliver = async (raw = event()) => { await chat.receiveEvent(raw); await work; };
  const setReady = (value: boolean) => { ready = value; if (value) for (const callback of readyListeners) callback(remote); };
  return { dir, file, maps, store, router, orch, chat, request, driveRequest, hub, prompts, launches, sessions, bindings,
    deliver, settled: () => work, setReady, output: (text: string) => { final = text; },
    record: () => store.getByChannel(channel.platform, channel.id)! };
}

/** A message with a file, parked while the thread's remote host is offline. */
async function parkedWithFile() {
  const h = setup({ threads: { "google-chat:dm.thread": { location: remote, cwd: { value: remoteCwd } } } });
  const oldHost = { up: false };
  h.hub.isBridgeReady = (location: string) => location === "local" || (oldHost.up && location === remote);
  const manager = new ParkedPromptManager({ store: h.store, hub: h.hub, logger,
    isChannelBusy: (id, platform) => h.orch.isChannelBusy({ platform, id }),
    hostOf: parked => h.orch.parkedHost(parked),
    onFire: (batch, consume) => h.orch.fireParked(batch, consume) });
  h.orch.setParkedManager(manager);
  const watcher = createRuntimeDispatchWatcher({ runtime: h.orch, attempts: h.store.turnAttempts,
    dataDir: h.dir, logger, pollMs: 1_000_000 });
  h.orch.setDispatchWatcher(watcher); await watcher.start(); manager.start();
  cleanups.push(async () => { manager.stop(); await manager.drain(); watcher.stop(); await watcher.drain(); });
  const withFile = { ...event(), message: { ...event().message, attachment: [{ contentName: "in.bin",
    contentType: "application/octet-stream", attachmentDataRef: { resourceName: "spaces/dm/messages/M/attachments/A" } }] } };
  await h.deliver(withFile);
  expect(h.store.listParked()).toHaveLength(1);
  expect(h.hub.writeAttachment).not.toHaveBeenCalled();
  const fired = async () => { await manager.drain(); await watcher.tick(); };
  const reconnect = () => { oldHost.up = true; h.setReady(true); };
  const stored = () => readdirSync(path.join(h.dir, "parked-attachments"));
  return { ...h, oldHost, reconnect, fired, manager, watcher, stored };
}

describe("Google Chat sessions use the existing host binding", () => {
  it("keeps a legacy thread's location and repo binding before ACP acquisition", async () => {
    const h = setup();
    await h.deliver();
    expect(h.bindings.get(h.record().id)).toBe(remote);
    expect(h.router.describeConfig(h.record()).cwd.value).toBe(remoteCwd);
    expect(h.sessions).toEqual([expect.objectContaining({ cwd: remoteCwd })]);
    expect(h.prompts).toHaveLength(1);
    expect(h.record().repoPath).toBeNull();
    expect(JSON.parse(readFileSync(h.file, "utf8")).threads["google-chat:dm.thread"])
      .toMatchObject({ location: remote, cwd: { value: remoteCwd } });
  });

  it("/new applies the same defaults before its first model choice and leaves the old session alone", async () => {
    const h = setup();
    const old = h.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id, parentRef: "dm", cwd: h.dir });
    const before = h.store.get(old.id);
    await h.chat.receiveEvent(event("/new New task", 1));
    const created = h.store.getByChannel("google-chat", "session-new")!;
    expect(h.router.describeConfig(created)).toMatchObject({ location: { value: remote }, cwd: { value: remoteCwd } });
    expect(h.store.get(old.id)).toEqual(before);
    expect(h.launches).toEqual([]);
  });

  it("auto-launches an unbound DM and runs its first prompt on the new Space root and selected bridge", async () => {
    const h = setup();
    await h.deliver(event("New Space prompt", undefined, "unbound"));
    const record = h.store.getByChannel("google-chat", "session-new")!;
    expect(record).toMatchObject({ parentRef: null });
    expect(h.bindings.get(record.id)).toBe(remote);
    expect(h.store.getByChannel("google-chat", "dm.unbound")).toBeNull();
    expect(h.prompts).toHaveLength(1); expect(h.prompts[0]).toContain("New Space prompt");
    expect(h.sessions).toEqual([expect.objectContaining({ cwd: remoteCwd })]);
    expect(h.request.mock.calls.some(([, req]) => req.data?.text?.includes("CHAT949_FINAL")
      && req.url.includes("spaces/session-new/messages") && !req.data.thread)).toBe(true);
  });

  it("preserves an existing session's selection instead of reapplying deployment defaults", async () => {
    const h = setup({ threads: { "google-chat:dm.thread": { cwd: { value: "/chosen/repo" } } } });
    const existing = h.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id, parentRef: "dm", cwd: h.dir });
    const before = readFileSync(h.file, "utf8");
    await h.deliver();
    expect(h.router.describeConfig(h.store.get(existing.id)!)).toMatchObject({ location: { value: "local" }, cwd: { value: "/chosen/repo" } });
    expect(readFileSync(h.file, "utf8")).toBe(before);
  });

  it("does not overwrite a preconfigured new thread's location or cwd", async () => {
    const h = setup({ threads: { "google-chat:dm.thread": { location: remote, cwd: { value: "/chosen/repo" } } } });
    await h.deliver();
    expect(h.router.describeConfig(h.record())).toMatchObject({ location: { value: remote }, cwd: { value: "/chosen/repo" } });
  });

  it("/agent codex@remote uses the shared transition and persists a reloadable host binding", async () => {
    const h = setup();
    h.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id, parentRef: "dm", cwd: h.dir });
    await h.chat.receiveEvent(event(`/agent codex@${remote}`, 3));
    expect(h.router.describeConfig(h.record()).location.value).toBe(remote);
    expect(h.bindings.get(h.record().id)).toBe(remote);
    expect(JSON.parse(readFileSync(h.file, "utf8")).threads["google-chat:dm.thread"].location).toBe(remote);
    await h.chat.receiveEvent(event(`/model ${model}`, 4));
    expect(h.router.describeConfig(h.record())).toMatchObject({ agent: { value: "codex" }, model: { value: model }, location: { value: remote } });
  });

  it("durably parks an offline-host message and runs the batch once when the host returns", async () => {
    const h = setup({ threads: { "google-chat:dm.thread": { location: remote } } });
    const manager = new ParkedPromptManager({ store: h.store, hub: h.hub, logger,
      isChannelBusy: (id, platform) => h.orch.isChannelBusy({ platform, id }),
      onFire: (batch, consume) => h.orch.fireParked(batch, consume) });
    h.orch.setParkedManager(manager);
    const watcher = createRuntimeDispatchWatcher({ runtime: h.orch, attempts: h.store.turnAttempts,
      dataDir: h.dir, logger, pollMs: 1_000_000 });
    h.orch.setDispatchWatcher(watcher); await watcher.start();
    const logged = vi.spyOn(logger, "error");
    h.setReady(false); manager.start();
    try {
      await h.chat.receiveEvent(event()); await h.settled();
      expect(h.store.listInboundNonterminal()).toHaveLength(0);
      expect(h.store.getParkedByChannel(channel.platform, channel.id)?.location).toBe(remote);
      expect(h.prompts).toEqual([]);
      expect(h.launches).toEqual([]);
      expect(h.request.mock.calls.some(([, req]) => JSON.stringify(req.data).includes("will run when"))).toBe(true);
      h.setReady(true); await manager.drain();
      await watcher.tick();
      expect(h.prompts, JSON.stringify({ parked: h.store.listParked(), pending: h.store.turnAttempts.list("pending"),
        suspended: h.store.turnAttempts.list("suspended"), logs: logged.mock.calls.map((c: any) => [c[1], c[0]?.err?.message]) })).toHaveLength(1);
      expect(h.store.turnAttempts.list("completed")).toHaveLength(1);
      expect(h.store.getParkedByChannel(channel.platform, channel.id)).toBeNull();
    } finally {
      manager.stop(); await manager.drain(); watcher.stop(); await watcher.drain();
    }
  });

  it("writes a parked file on the thread's host, then drops the stored copy once the turn settles", async () => {
    const h = await parkedWithFile();
    expect(h.stored()).toHaveLength(1);
    h.reconnect(); await h.fired();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.hub.writeAttachment).toHaveBeenCalledExactlyOnceWith(remote, remoteCwd,
      expect.stringMatching(/in\.bin$/), Buffer.from("CHAT949_INCOMING_BYTES"));
    expect(h.prompts[0]).toContain(`${remoteCwd}/.attachments/${h.hub.writeAttachment.mock.calls[0][2]}`);
    expect(h.bindings.get(h.record().id)).toBe(remote);
    expect(h.store.listParked()).toEqual([]);
    await vi.waitFor(() => expect(h.stored()).toEqual([]));
  });

  it.each([false, true])("runs a waiting message, file included, on the thread's new host (old host back: %s)", async oldHostBack => {
    const h = await parkedWithFile();
    h.oldHost.up = oldHostBack;
    await h.chat.receiveEvent(event("/agent codex@local", 3));
    await h.fired();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.hub.writeAttachment).toHaveBeenCalledExactlyOnceWith("local", expect.any(String),
      expect.stringMatching(/in\.bin$/), Buffer.from("CHAT949_INCOMING_BYTES"));
    expect(h.prompts[0]).toContain(`${remoteCwd}/.attachments/${h.hub.writeAttachment.mock.calls[0][2]}`);
    expect(h.bindings.get(h.record().id)).toBe("local");
    expect(h.store.listParked()).toEqual([]);
  });

  it("keeps the turn unsent and shows the cause when a parked file cannot be written", async () => {
    const h = await parkedWithFile();
    h.hub.writeAttachment.mockRejectedValue(new Error("ENOSPC: no space left on device"));
    h.reconnect(); await h.fired();
    await vi.waitFor(() => expect(h.store.turnAttempts.list("suspended")).toHaveLength(1));
    await vi.waitFor(() => expect(h.request.mock.calls.some(([, req]) => String(JSON.stringify(req.data)).includes("ENOSPC"))).toBe(true));
    expect(h.prompts).toEqual([]);
    const [attempt] = h.store.turnAttempts.list("suspended");
    expect(attempt!.spec.files).toEqual([
      { filename: "in.bin", storageName: expect.stringMatching(/in\.bin$/), storageId: h.stored()[0] },
    ]);
    h.store.turnAttempts.cancel(attempt!.id);
    await vi.waitFor(() => expect(h.stored()).toEqual([]));
  });

  it("suspends with the cause when a parked file cannot be read back", async () => {
    const h = await parkedWithFile();
    rmSync(path.join(h.dir, "parked-attachments", h.stored()[0]!), { recursive: true });
    h.reconnect(); await h.fired();
    await vi.waitFor(() => expect(h.store.turnAttempts.list("suspended")).toHaveLength(1));
    expect(h.store.turnAttempts.list("suspended")[0]?.stalledReason).toContain("from parked storage: ENOENT");
    expect(h.hub.writeAttachment).not.toHaveBeenCalled();
    expect(h.prompts).toEqual([]);
  });

  it("waits for the host and writes again when the link drops during the write", async () => {
    const h = await parkedWithFile();
    h.hub.writeAttachment.mockImplementationOnce(async () => {
      h.oldHost.up = false;
      throw new BridgeUnreachableError("bridge went away", true);
    });
    h.reconnect();
    const running = h.fired();
    await vi.waitFor(() => expect(h.hub.writeAttachment).toHaveBeenCalledTimes(1));
    h.reconnect();
    await running;
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1), { timeout: 5_000 });
    expect(h.hub.writeAttachment).toHaveBeenCalledTimes(2);
    expect(h.store.turnAttempts.list("suspended")).toEqual([]);
  }, 15_000);

  it("keeps parked files through a restart between admission and the write", async () => {
    const h = await parkedWithFile();
    h.watcher.stop(); await h.watcher.drain();
    h.reconnect(); await h.manager.drain();
    expect(h.store.turnAttempts.list("pending")).toHaveLength(1);
    await h.orch.sweepParkedFiles();
    expect(h.stored()).toHaveLength(1);
    expect(h.hub.writeAttachment).not.toHaveBeenCalled();
    const restarted = createRuntimeDispatchWatcher({ runtime: h.orch, attempts: h.store.turnAttempts,
      dataDir: h.dir, logger, pollMs: 1_000_000 });
    cleanups.push(async () => { restarted.stop(); await restarted.drain(); });
    h.orch.setDispatchWatcher(restarted); await restarted.start(); await restarted.tick();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.hub.writeAttachment.mock.calls[0][3]).toEqual(Buffer.from("CHAT949_INCOMING_BYTES"));
  });

  it("keeps a suspended turn's parked files through the boot sweep", async () => {
    const h = await parkedWithFile();
    h.hub.writeAttachment.mockRejectedValue(new Error("ENOSPC: no space left on device"));
    h.reconnect(); await h.fired();
    await vi.waitFor(() => expect(h.store.turnAttempts.list("suspended")).toHaveLength(1));
    expect(h.store.listParked()).toEqual([]);
    await h.orch.sweepParkedFiles();
    expect(h.stored()).toHaveLength(1);
  });

  it("sweeps only the parked folders that no waiting row refers to", async () => {
    const h = await parkedWithFile();
    const waiting = h.stored();
    mkdirSync(path.join(h.dir, "parked-attachments", "left-over"));
    await h.orch.sweepParkedFiles();
    expect(h.stored()).toEqual(waiting);
  });

  it("reports an unknown location immediately with its real bridge cause", async () => {
    const h = setup({ threads: { "google-chat:dm.thread": { location: "missing-949" } } });
    await h.deliver();
    expect(h.prompts).toEqual([]);
    expect(h.hub.onBridgeReady).not.toHaveBeenCalled();
    expect(h.request.mock.calls.some(([, req]) => JSON.stringify(req.data).includes('Unknown bridge location'))).toBe(true);
    expect(h.store.turnAttempts.list("completed")[0]?.outcome?.error).toContain('Unknown bridge location "missing-949"');
  });

  it("downloads Chat attachment bytes on the controller and stages a binary on the bound remote host", async () => {
    const h = setup({ threads: { "google-chat:dm.thread": { location: remote, cwd: { value: remoteCwd } } } });
    const raw = { ...event(), message: { ...event().message, attachment: [{ contentName: "in.bin", contentType: "application/octet-stream",
      attachmentDataRef: { resourceName: "spaces/dm/messages/M/attachments/A" } }] } };
    await h.deliver(raw);
    expect(h.request).toHaveBeenCalledWith("chat", expect.objectContaining({ method: "GET", responseType: "arraybuffer" }));
    expect(h.hub.writeAttachment).toHaveBeenCalledExactlyOnceWith(remote, remoteCwd,
      expect.stringMatching(/^[0-9a-f]{8}-in\.bin$/), Buffer.from("CHAT949_INCOMING_BYTES"));
    expect(h.prompts[0]).toContain(`${remoteCwd}/.attachments/${h.hub.writeAttachment.mock.calls[0][2]}`);
  });

  it("ferries a remote seam-attach through the controller's Drive uploader to the same Chat thread", async () => {
    const h = setup({ threads: { "google-chat:dm.thread": { location: remote, cwd: { value: remoteCwd } } } });
    h.output("```seam-attach\nout.bin\n```");
    await h.deliver();
    expect(h.hub.readAttachmentForSession).toHaveBeenCalledExactlyOnceWith(h.record().id, remoteCwd, "out.bin");
    expect(h.driveRequest).toHaveBeenCalledWith(expect.objectContaining({ data: {
      type: "user", role: "reader", emailAddress: "viewer@example.org",
    } }));
    expect(h.driveRequest.mock.calls.find(([req]) => req.method === "PUT")?.[0].data).toEqual(Buffer.from("CHAT949_REMOTE_OUTPUT"));
    expect(h.request.mock.calls.some(([, req]) => req.data?.text?.includes("https://drive.example/remote-file")
      && req.data.thread?.name === "spaces/dm/threads/thread")).toBe(true);
  });
});
