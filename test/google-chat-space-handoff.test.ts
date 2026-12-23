import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import { multiplexChatAdapters } from "../packages/core/src/platforms/google-chat/multiplex.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { dispatchDirs, enqueueDispatchSpec, parseDispatchSpec, type DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { DispatchWatcher, createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { completionRoute } from "../packages/core/src/core/dispatch/done-reconcile.js";
import { testSessionRouter } from "./helpers/session-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { attachLocalBridge } from "./local-bridge-fixture.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";
import type { ChannelRef, IncomingMessage } from "../packages/core/src/platforms/chat-adapter.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });
const hold = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
const text = (result: any) => result.content?.map((part: any) => part.text ?? "").join("\n") ?? result.error?.message ?? "";

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-chat-handoff-"));
  let store = new SessionStore(path.join(dir, "seam.db"));
  const now = new Date().toISOString(), logger = pino({ level: "silent" });
  const metadata = new Map<string, any>();
  const failures = new Map<string, number>();
  function session(id: string, platform = "google-chat", name = id, acp = `acp-${id}`) {
    const row: SessionRecord = { id: `${platform}:${id}`, platform, channelRef: id, parentRef: platform === "discord" ? "discord-parent" : null,
      agentId: "codex", acpSessionId: acp, repoPath: dir, configJson: "{}", createdUtc: now, updatedUtc: now };
    store.upsert(row);
    if (platform === "google-chat") {
      const space = { name: `spaces/${id.split(".")[0]}`, displayName: name, spaceType: "SPACE",
        spaceThreadingState: "THREADED_MESSAGES", spaceUri: `https://chat.google.com/room/${id.split(".")[0]}` };
      metadata.set(space.name, space); store.googleChatSpaces.put({ space });
    }
    return row;
  }
  const a = session("AAQ_A", "google-chat", "Duplicate name"), b = session("AAQ_B", "google-chat", "Duplicate name"), c = session("AAQ_C");
  let messageCount = 0;
  const api = { request: vi.fn(async (_scope: string, request: any): Promise<any> => {
    const resource = request.url.split("/v1/")[1];
    if (request.method === "GET") {
      const status = failures.get(resource);
      if (status) throw Object.assign(new Error(`Chat API ${status}: ${status === 403 ? "app has no access" : "Space deleted"}`), { response: { status } });
      return metadata.get(resource);
    }
    return { name: request.method === "PATCH" ? resource : `${resource}/sent-${++messageCount}`,
      thread: request.data?.thread ?? { name: `${resource.split("/messages")[0]}/threads/output-${messageCount}` },
      sender: { name: "users/seam", type: "BOT" } };
  }) };
  const chat = new GoogleChatAdapter({ api, logger, subscription: "projects/test/subscriptions/test", writeIntervalMs: 0,
    allowedUserIds: new Set(["users/42"]), spaceEvents: { stop: async () => {}, space: (name: string) => metadata.get(name),
      appUser: () => "users/seam", recordAppUser: vi.fn() } as any });
  const discord = { platform: "discord", resolveChannel: vi.fn(async (channel: ChannelRef) => channel),
    sendPanel: vi.fn(async (channel: ChannelRef) => ({ channel, id: `discord-panel-${++messageCount}` })), editPanel: vi.fn(async () => {}),
    sendMessage: vi.fn(async (channel: ChannelRef) => ({ channel, id: `discord-message-${++messageCount}` })), editMessage: vi.fn(async () => {}),
    getThreadLiveState: vi.fn(async () => ({ archived: false, locked: false })), getThreadName: vi.fn(async () => "Discord worker") };
  const adapter = multiplexChatAdapters([discord as any, chat], id => store.getByChannelRef(id)?.platform ?? "discord");
  const busy = new Set<string>(), runtimes = new Map<string, any>(), gates = new Map<string, ReturnType<typeof hold>>();
  const prompts: Array<{ session: string; text: string }> = [];
  const errors = new Map<string, string>();
  function runtime(record: SessionRecord) {
    if (runtimes.has(record.id)) return runtimes.get(record.id);
    let handler: (event: any) => Promise<void> = async () => {};
    const rt = { onEvent: (fn: typeof handler) => { handler = fn; }, idle: async () => {},
      getSessionInfo: () => ({ sessionId: record.acpSessionId }), getProcessId: () => undefined,
      getProviderIdentity: () => "fixture", getFastModeOutcome: () => undefined, getPromptCapabilities: () => ({}),
      prompt: vi.fn(async (body: string) => {
        prompts.push({ session: record.id, text: body }); busy.add(record.id);
        try {
          const gate = [...gates.entries()].find(([needle]) => body.includes(needle));
          if (gate) await gate[1].promise;
          await handler({ kind: "agent-text", text: `ANSWER:${record.id}` });
          const error = [...errors.entries()].find(([needle]) => body.includes(needle));
          if (error) throw new Error(error[1]);
          return { stopReason: "end_turn" };
        } finally { busy.delete(record.id); }
      }),
    };
    runtimes.set(record.id, rt); return rt;
  }
  const router = testSessionRouter({ ensureSessionRecord: ({ platform, channelRef }: any) => {
    const row = store.getByChannel(platform, channelRef);
    if (!row) throw new Error(`No fixture binding ${platform}:${channelRef}`);
    return row;
  }, listProfiles: () => [], getProfile: () => undefined, isBusy: (id: string) => busy.has(id),
    describeConfig: (record: SessionRecord) => ({ agent: { value: record.agentId }, model: { value: "fixture-model" }, effort: { value: null },
      cwd: { value: record.repoPath }, location: { value: "local" }, fastMode: { value: false }, role: { value: null }, disableThreadPrefix: { value: false } }),
    getOrStartRuntime: vi.fn(async (record: SessionRecord) => runtime(record)),
    abortTurn: vi.fn(async () => "cancelled"), reuseMcpServers: () => [], mintMcpServersForSession: () => [], revokeMcpSession: () => {},
  });
  chat.setCommandDeps({ store, router, mutation: { readThreadPresetEntry: () => undefined }, runtimeTransition: {}, cancelChannel: vi.fn() } as any);
  const hosts: Orchestrator[] = [], jobs: Promise<unknown>[] = [];
  function makeHost() {
    const host = new Orchestrator({ store, router: router as any, adapter, logger: logger as any, renderer: discordRenderer,
      modelCatalog: fixtureModelCatalog([]), config: { DATA_DIR: dir, REPOS_ROOT: dir, DEFAULT_AGENT: "codex", DEFAULT_MODEL: "fixture-model",
        TURN_TIMEOUT_SECONDS: 60, SEAM_TURN_RESUME_ENABLED: true, SEAM_DISPATCH_OUTPUT_STYLE: "messages", SEAM_DISPATCH_STATUS_PANEL: true,
        REPO_EMOJIS: new Map(), channelPresets: new Map(), threadPresets: new Map() } as any });
    attachLocalBridge(host, [], dir); hosts.push(host); return host;
  }
  let host = makeHost();
  await host.loadPlugins();
  const specs: DispatchSpec[] = [];
  let mcp: SeamMcpServer;
  async function startMcp() {
    mcp = new SeamMcpServer({ logger: logger as any, resolveSession: token => token ? store.get(token) : undefined,
      resolveThread: (id: string, platform?: string) => platform ? store.getByChannel(platform, id) : store.getByChannelRef(id),
      getThreadLiveState: (id: string, platform?: string) => adapter.getThreadLiveState!({ platform: platform ?? store.getByChannelRef(id)?.platform ?? "discord", id }),
      enqueueDispatch: async (spec: DispatchSpec) => { specs.push(spec); await enqueueDispatchSpec(dir, spec, store.turnAttempts); },
      listSpaces: async (caller: SessionRecord) => {
        const inventoryUrl = new URL("../packages/core/src/core/mcp/space-inventory.js", import.meta.url).href;
        const { listSpaceEntries } = await import(inventoryUrl);
        return listSpaceEntries(caller, { listSessions: () => store.listSessionsUncapped(), storedSpace: (name: string) => store.googleChatSpaces.get(name)?.space,
          getSpace: (id: string) => chat.getSpaceInfo(id), describeConfig: (record: SessionRecord) => router.describeConfig(record),
          isRuntimeBusy: (id: string) => busy.has(id), inspectChannels: (refs: readonly string[]) => host.inspectChannelQueues(refs) });
      },
    } as any);
    await mcp.start();
  }
  await startMcp();
  const watchers: DispatchWatcher[] = [];
  async function watcher() {
    const result = createRuntimeDispatchWatcher({ dataDir: dir, logger: logger as any, attempts: store.turnAttempts, pollMs: 60_000, runtime: host });
    host.setDispatchWatcher(result); watchers.push(result);
    await result.start({ waitForInitialDispatches: false });
    await result.admissionReleased();
    return result;
  }
  async function rpc(method: string, params?: any, caller = a.id) {
    const response = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, { method: "POST", headers: { "content-type": "application/json", "x-seam-session": caller, connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const body: any = await response.json(); return body.result ?? body;
  }
  const call = (name: string, args: any = {}, caller?: string) => rpc("tools/call", { name, arguments: args }, caller);
  const readPending = () => fs.existsSync(dispatchDirs(dir).pending) ? fs.readdirSync(dispatchDirs(dir).pending).map(file =>
    parseDispatchSpec(file.replace(/\.json$/, ""), fs.readFileSync(path.join(dispatchDirs(dir).pending, file), "utf8"))) : [];
  const inbound = (body: string, topic = "topic") => {
    const message: IncomingMessage = { channel: { platform: "google-chat", id: b.channelRef },
      deliveryChannel: { platform: "google-chat", id: `${b.channelRef}.${topic}`, parentId: b.channelRef },
      messageId: `test_${jobs.length}`, authorId: "42", authorIsBot: false, text: body };
    const run = (host as any).handleIncomingMessage(message) as Promise<void>; jobs.push(run); return run;
  };
  async function restart() {
    for (const current of watchers) current.stop();
    await Promise.all(watchers.splice(0).map(current => current.drain()));
    await (host as any).settleTrackedContinuations();
    host.suspendForRestart(); host.stopSentinelWatcher(); hosts.splice(0);
    await mcp.stop(); store.close(); store = new SessionStore(path.join(dir, "seam.db"));
    chat.setCommandDeps({ store, router, mutation: { readThreadPresetEntry: () => undefined }, runtimeTransition: {}, cancelChannel: vi.fn() } as any);
    host = makeHost(); await host.loadPlugins(); await startMcp();
  }
  cleanups.push(async () => {
    for (const gate of gates.values()) gate.resolve();
    await Promise.allSettled(jobs);
    for (const current of watchers) { current.stop(); await current.drain(); }
    for (const current of hosts) { await (current as any).settleTrackedContinuations(); current.suspendForRestart(); current.stopSentinelWatcher(); }
    await mcp.stop(); await chat.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, get store() { return store; }, get host() { return host; }, a, b, c, session, metadata, failures,
    adapter, api, chat, discord, router, specs, prompts, gates, errors, busy, call, rpc, readPending, watcher, inbound, restart };
}

describe("Google Chat stateful Space dispatch", () => {
  it("advertises a root roster with canonical targets, distinct duplicate names and unavailable states", async () => {
    const h = await fixture();
    h.session("AAQ_GONE"); h.failures.set("spaces/AAQ_GONE", 404);
    h.session("AAQ_NOACCESS"); h.failures.set("spaces/AAQ_NOACCESS", 403);
    h.session("AAQ_DM"); h.metadata.get("spaces/AAQ_DM").spaceType = "DIRECT_MESSAGE";
    h.store.googleChatSpaces.put({ space: h.metadata.get("spaces/AAQ_DM") });
    h.session("AAQ_LEGACY.topic"); h.session("123456789012345678", "discord");
    h.busy.add(h.b.id);
    const tools = await h.rpc("tools/list");
    expect(tools.tools.map((tool: any) => tool.name)).toContain("spaces");
    const initialized = await h.rpc("initialize"); expect(initialized.instructions).toContain("spaces()");
    const result = text(await h.call("spaces"));
    expect(result).toContain("Duplicate name — spaces/AAQ_A [YOU, idle]");
    expect(result).toContain("Duplicate name — spaces/AAQ_B [busy]");
    expect(result).toContain("https://chat.google.com/room/AAQ_B");
    expect(result).toContain("session google-chat:AAQ_B");
    expect(result).toContain("spaces/AAQ_GONE [gone]");
    expect(result).toContain("spaces/AAQ_NOACCESS [unavailable]");
    expect(result).toContain("Chat API 403: app has no access");
    expect(result).not.toContain("spaces/AAQ_DM"); expect(result).not.toContain("LEGACY.topic");
    const discordTools = await h.rpc("tools/list", undefined, "discord:123456789012345678");
    expect(discordTools.tools.map((tool: any) => tool.name)).not.toContain("spaces");
  });

  it.each(["spaces/AAQ_B", "https://chat.google.com/room/AAQ_B", "https://chat.google.com/u/0/#chat/space/AAQ_B", "https://chat.google.com/u/0/app/chat/AAQ_B", "AAQ_B"])
    ("resolves %s into the bound live session and qualifies the durable return route", async address => {
      const h = await fixture();
      const result = await h.call("handoff", { worker: address, prompt: "STATEFUL_TASK" });
      expect(result.isError).not.toBe(true);
      const spec = h.readPending()[0]!;
      expect(spec).toMatchObject({ target: h.b.channelRef, targetPlatform: "google-chat", session: "live",
        originThreadRef: h.a.channelRef, originPlatform: "google-chat", returnTo: h.a.channelRef, returnToPlatform: "google-chat" });
      expect(spec.preset).toBeUndefined();
    });

  it.each(["handoff", "forward"])("resolves native app/chat links for %s target and returnTo", async tool => {
    const h = await fixture();
    const target = "https://chat.google.com/u/0/app/chat/AAQ_B";
    const args = tool === "handoff" ? { worker: target, prompt: "NATIVE_LINK" } : { to: target, content: "NATIVE_LINK" };
    const result = await h.call(tool, { ...args, returnTo: "https://chat.google.com/u/0/app/chat/AAQ_C" });
    expect(result.isError).not.toBe(true);
    expect(h.readPending()).toEqual([expect.objectContaining({ target: h.b.channelRef, targetPlatform: "google-chat", session: "live",
      returnTo: h.c.channelRef, returnToPlatform: "google-chat" })]);
  });

  it("reports missing, gone and inaccessible Spaces without enqueueing or replacing the cause", async () => {
    const h = await fixture();
    expect(text(await h.call("handoff", { worker: "spaces/AAQ_UNBOUND", prompt: "no" }))).toContain("no bound session");
    h.failures.set("spaces/AAQ_B", 404);
    expect(text(await h.call("forward", { to: "spaces/AAQ_B", content: "no" }))).toContain("no longer available");
    h.failures.set("spaces/AAQ_B", 403);
    expect(text(await h.call("forward", { to: "spaces/AAQ_B", content: "no" }))).toContain("Chat API 403: app has no access");
    expect(h.readPending()).toEqual([]);
  });

  it("keeps Discord bare snowflakes distinct from explicit Chat targets sharing that ID", async () => {
    const h = await fixture(), id = "123456789012345678";
    h.session(id, "discord"); h.session(id);
    await h.call("handoff", { worker: id, prompt: "DISCORD" });
    await h.call("forward", { to: `spaces/${id}`, content: "CHAT", returnTo: `spaces/${id}` });
    expect(h.specs[0]).toMatchObject({ target: id, session: "live" });
    expect(h.specs[0]!.targetPlatform).toBeUndefined();
    expect(h.specs[1]).toMatchObject({ target: id, targetPlatform: "google-chat", returnTo: id, returnToPlatform: "google-chat" });
    expect(h.discord.getThreadLiveState).toHaveBeenCalledWith({ platform: "discord", id });
  });

  it.each([["123456789012345678", "discord"], ["AAQ_LEGACY.topic", "google-chat"]])
    ("keeps the existing bare live forward path for %s with both adapters installed", async (id, platform) => {
      const h = await fixture(), destination = h.session(id!, platform!);
      await h.call("forward", { to: id, content: "LEGACY_FORWARD", reportBack: false });
      const watcher = await h.watcher(); await watcher.drain();
      expect(h.prompts.map(prompt => prompt.session)).toEqual([destination.id]);
      expect(h.store.get(destination.id)?.acpSessionId).toBe(destination.acpSessionId);
      if (platform === "discord") expect(h.discord.sendMessage.mock.calls.some(([channel]) => channel.platform === platform && channel.id === id)).toBe(true);
      else expect(h.api.request.mock.calls.some(([, request]) => request.method === "POST"
        && request.data.thread?.name === "spaces/AAQ_LEGACY/threads/topic")).toBe(true);
    });

  const running = async (spec: Partial<DispatchSpec>) => {
    const h = await fixture(), gate = hold(); h.gates.set("RUNNING_TASK", gate);
    await enqueueDispatchSpec(h.dir, { id: "running", target: h.b.channelRef, targetPlatform: "google-chat", prompt: "RUNNING_TASK",
      session: "live", kind: "handoff", createdUtc: new Date().toISOString(), ...spec }, h.store.turnAttempts);
    const watcher = await h.watcher();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    return { h, record: h.store.get(h.b.id)!, finish: async () => { gate.resolve(); await watcher.drain(); } };
  };

  it("keeps the responder of a running Chat dispatch", async () => {
    const { h, record, finish } = await running({ responderUserId: "42" });
    expect(h.host.dispatchResponderUserId(record)).toBe("42");
    await finish();
  });

  it("refuses a choice card to a running Chat handoff", async () => {
    const { h, record, finish } = await running({ originThreadRef: "AAQ_A", originPlatform: "google-chat" });
    expect(await h.host.createChoice(record, { title: "Next", options: [{ label: "Continue", kind: "prompt", payload: "continue" }] }))
      .toEqual({ ok: false, error: expect.stringContaining("Choice cards are unavailable") });
    await finish();
  });

  it("limits a participant's own running turn with speaker identity off", async () => {
    const h = await fixture(), gate = hold(); h.gates.set("PARTICIPANT_TASK", gate);
    (h.host as any).config.SEAM_PARTICIPANT_USER_IDS = new Set(["42"]);
    const run = h.inbound("PARTICIPANT_TASK");
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.host.currentSpeaker(h.b.channelRef)).toBe("42");
    gate.resolve(); await run;
    expect(h.host.currentSpeaker(h.b.channelRef)).toBeUndefined();
  });

  it.each(["a later message", "the same message restarted"])(
    "keeps a participant's limits when a recovered turn ends late, with %s", async next => {
      const h = await fixture();
      (h.host as any).config.SEAM_PARTICIPANT_USER_IDS = new Set(["42"]);
      // Each prompt is held on its own, so the recovered turn can end after the next one starts.
      const held: Array<ReturnType<typeof hold>> = [];
      cleanups.push(async () => { for (const gate of held) gate.resolve(); });
      (await h.router.getOrStartRuntime(h.b) as any).prompt = async () => {
        const gate = hold(); held.push(gate); await gate.promise;
        return { stopReason: "end_turn" };
      };
      if (next === "a later message") (h.host as any).startRecoveredInbound = vi.fn();
      const stuck = h.inbound("STUCK_TASK").catch(() => {});
      await vi.waitFor(() => expect(held).toHaveLength(1));
      expect(await h.host.recoverChannel(h.b.channelRef, "force")).toMatchObject({ ok: true });
      if (next === "a later message") void h.inbound("NEXT_TASK").catch(() => {});
      await vi.waitFor(() => expect(held).toHaveLength(2));

      held[0]!.resolve(); await stuck;

      expect(h.host.currentSpeaker(h.b.channelRef)).toBe("42");
      expect(h.host.currentAuthorId(h.b.channelRef)).toBe("42");
      // The turn that owns them still clears them when it ends.
      held[1]!.resolve();
      await vi.waitFor(() => expect(h.host.currentAuthorId(h.b.channelRef)).toBeUndefined());
    });

  it("keeps a Chat collision's FIFO and product Cancel separate from Discord", async () => {
    const h = await fixture(), id = "123456789012345678";
    const discord = h.session(id, "discord"), chat = h.session(id);
    const chatGate = hold(), discordGate = hold(); h.gates.set("HOLD_CHAT", chatGate); h.gates.set("HOLD_DISCORD", discordGate);
    await h.call("forward", { to: id, content: "HOLD_DISCORD", reportBack: false });
    await h.call("forward", { to: `spaces/${id}`, content: "HOLD_CHAT", reportBack: false });
    const watcher = await h.watcher();
    await vi.waitFor(() => expect(h.prompts.map(prompt => prompt.session).sort()).toEqual([discord.id, chat.id].sort()));
    await h.host.cancelChannel({ platform: "google-chat", id });
    expect(h.store.turnAttempts.get(h.specs[1]!.id)?.state).toBe("cancelled");
    expect(h.store.turnAttempts.get(h.specs[0]!.id)?.state).toBe("active");
    expect(h.router.abortTurn).toHaveBeenCalledWith(chat.id, { force: false });
    chatGate.resolve(); discordGate.resolve(); await watcher.drain();
    expect(h.store.turnAttempts.get(h.specs[0]!.id)?.state).toBe("completed");
    expect(h.prompts).toHaveLength(2);
  });

  it("queues behind a native topic in B, reuses its ACP session and returns one correlated live turn to A", async () => {
    const h = await fixture(), gate = hold(); h.gates.set("BUSY_TOPIC", gate);
    const first = h.inbound("BUSY_TOPIC");
    await vi.waitFor(() => expect(h.prompts.map(prompt => prompt.session)).toEqual([h.b.id]));
    await h.call("handoff", { worker: "spaces/AAQ_B", prompt: "QUEUED_HANDOFF" });
    const watcher = await h.watcher();
    await vi.waitFor(() => expect(h.store.turnAttempts.get(h.specs[0]!.id)?.statusCard).toBeTruthy());
    expect(h.prompts).toHaveLength(1); expect(h.router.abortTurn).not.toHaveBeenCalled();
    gate.resolve(); await first; await watcher.drain();
    expect(h.prompts.map(prompt => prompt.session)).toEqual([h.b.id, h.b.id]);
    expect(h.store.get(h.b.id)?.acpSessionId).toBe(h.b.acpSessionId);
    const reports = h.readPending().filter(spec => spec.kind === "report_back");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ target: h.a.channelRef, targetPlatform: "google-chat", session: "live", correlationId: h.specs[0]!.id });
    expect(reports[0]!.prompt).toContain('from-space="spaces/AAQ_B"');
    await watcher.tick(); await watcher.drain();
    expect(h.prompts.map(prompt => prompt.session)).toEqual([h.b.id, h.b.id, h.a.id]);
    const posts = h.api.request.mock.calls.filter(([, request]) => request.method === "POST");
    expect(posts.some(([, request]) => request.url.includes("spaces/AAQ_B/messages") && request.data.cardsV2)).toBe(true);
    expect(JSON.stringify(posts)).toContain("Space Duplicate name");
    expect(posts.some(([, request]) => request.data.thread?.name === "spaces/AAQ_B/threads/topic")).toBe(true);
  });

  it.each(["handoff", "forward"])("%s honors reportBack:false and explicit Space returnTo", async tool => {
    const h = await fixture();
    const args = tool === "handoff" ? { worker: "spaces/AAQ_B", prompt: "SILENT" } : { to: "spaces/AAQ_B", content: "SILENT" };
    await h.call(tool, { ...args, reportBack: false });
    const watcher = await h.watcher(); await watcher.drain();
    expect(h.readPending().filter(spec => spec.kind === "report_back")).toEqual([]);
    await h.call(tool, { ...args, returnTo: "https://chat.google.com/room/AAQ_C" });
    await watcher.tick(); await watcher.drain();
    expect(h.readPending().filter(spec => spec.kind === "report_back")).toEqual([expect.objectContaining({ target: h.c.channelRef,
      targetPlatform: "google-chat", correlationId: h.specs[1]!.id })]);
  });

  it("recovers completion routing after reopening the store and moving the return Space, without replay or duplicate report-back", async () => {
    const h = await fixture();
    await h.call("handoff", { worker: "spaces/AAQ_B", prompt: "FAILED_WORK" });
    const spec = h.specs[0]!;
    // Completed worker output reaches the durable boundary before onward delivery.
    h.store.turnAttempts.admit(spec);
    const claimed = h.store.turnAttempts.claim(spec, "codex@local", "fixture-prior-boot");
    h.store.turnAttempts.complete(claimed, { id: spec.id, target: spec.target, targetPlatform: "google-chat", kind: "handoff",
      returnTo: spec.returnTo, returnToPlatform: "google-chat", correlationId: spec.id, status: "failed", workerStatus: "failed",
      output: "PARTIAL_WORK", error: "actual worker failure", workerError: "actual worker failure", finishedUtc: new Date().toISOString() });
    const result = h.store.turnAttempts.get(spec.id)!.outcome!;
    // The done-file alone also contains the route, not just the in-memory caller.
    fs.mkdirSync(dispatchDirs(h.dir).done, { recursive: true });
    fs.writeFileSync(path.join(dispatchDirs(h.dir).done, `${spec.id}.json`), JSON.stringify(result));
    fs.rmSync(path.join(dispatchDirs(h.dir).pending, `${spec.id}.json`));
    const newHome = h.session("AAQ_MOVED", "google-chat", "Moved", "");
    h.store.moveChannel(h.store.get(h.a.id)!, h.store.get(newHome.id)!, { id: "42", name: "Test" });
    await h.restart();
    const route = completionRoute(result, { status: "running", kind: "handoff" });
    await h.host.replayCompletedDispatch(result, route);
    await h.host.replayCompletedDispatch(result, route);
    const reports = h.readPending().filter(spec => spec.kind === "report_back");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ target: h.a.channelRef, targetPlatform: "google-chat", correlationId: spec.id });
    expect(reports[0]!.prompt).toContain("actual worker failure"); expect(reports[0]!.prompt).toContain("PARTIAL_WORK");
    const watcher = await h.watcher(); await watcher.drain();
    expect(h.prompts.map(prompt => prompt.session)).toEqual([h.a.id]);
    expect(h.api.request.mock.calls.some(([, request]) => request.method === "POST" && request.url.includes("spaces/AAQ_MOVED/messages"))).toBe(true);
    expect(h.discord.sendMessage).not.toHaveBeenCalled();
    expect(h.store.get(h.a.id)?.acpSessionId).toBe(h.a.acpSessionId);
  });
});
