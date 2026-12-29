import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { localBridgeHub, localBridgeWiring } from "./local-bridge-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { visualConfig } from "./plugin-card-visuals-fixture.js";
import * as watchdog from "../packages/core/src/core/turn-watchdog.js";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import type { GoogleApi, GoogleRequest, GoogleScope } from "../packages/core/src/platforms/google-chat/api.js";
import type { StructuredPanel } from "../packages/core/src/core/types.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
type Entry = "admin" | "tool" | "config" | "browser";
function fixture(platform = "discord", style: "full" | "simple" = "full", rootSpace = false, savedRoot?: string) {
  const root = savedRoot ?? mkdtempSync(path.join(tmpdir(), "seam-rebuild-entry-"));
  const store = new SessionStore(path.join(root, "sessions.db")), logger = pino({ level: "silent" });
  const profile = { id: "codex", displayName: "Fixture", defaultModel: "fixture-model",
    staticModels: [{ modelId: "fixture-model", name: "Fixture", contextLimit: 32_000 }],
    spawn() { throw new Error("no provider may run"); } } as any;
  const catalog = fixtureModelCatalog([profile]);
  const router = new SessionRouter({ store, logger, profiles: [profile], modelCatalog: catalog,
    defaultAgentId: "codex", defaultModel: "fixture-model", defaultCwd: root, seamMcp: localBridgeWiring([profile]) });
  const channel = { platform, id: "worker", ...(rootSpace ? {} : { parentId: "parent" }) };
  const adapter = { isAllowedUser: () => true, getBotUserId: () => "seam",
    sendMessage: vi.fn(async (_channel: unknown, _text: string) => ({ id: "notice" })),
    sendPanel: vi.fn(async () => ({ id: "panel", channel })), editPanel: vi.fn(async (_ref: unknown, _panel: StructuredPanel) => {}),
    fetchMessagePage: vi.fn(async () => ({ messages: [{ messageId: "1", timestampMs: 1_700_000_000_000,
      authorId: "owner", authorType: "human", content: "SYNTHETIC HISTORY", attachmentNames: [],
      hasEmbeds: false, hasComponents: false }], rawCount: 1, oldestRawId: "1", oldestRawTimestampMs: 1_700_000_000_000 })) };
  const config = { ...visualConfig, DATA_DIR: root, REPOS_ROOT: root, REPO_EMOJIS: new Map(), TURN_TIMEOUT_SECONDS: 60,
      DISCORD_ALLOWED_USER_IDS: new Set(["owner"]), SEAM_CONFIG_ADMIN_USER_IDS: new Set(["owner"]),
      channelPresets: new Map(), threadPresets: new Map() } as any;
  const orch = new Orchestrator({ store, router, modelCatalog: catalog, adapter: adapter as any, renderer: {} as any, logger, config });
  const now = new Date().toISOString();
  if (!savedRoot) store.upsert({ id: `${platform}:worker`, platform, channelRef: "worker", parentRef: channel.parentId ?? null, agentId: "codex",
    acpSessionId: "old-conversation", repoPath: root, configJson: JSON.stringify({ statusCardStyle: style }), createdUtc: now, updatedUtc: now });
  const record = () => store.get(`${platform}:worker`)!;
  const seed = vi.spyOn(orch as any, "seedNewSession").mockResolvedValue("rebuilt-conversation");
  const attach = vi.spyOn(orch as any, "attachCompactedSession");
  const queueRef = () => (orch as any).queueChannelRef("worker", platform);
  const queue = (work: () => Promise<unknown>) => (orch as any).queueOnChannel(queueRef(), work) as Promise<unknown>;
  const interaction = { user: { id: "owner" }, replied: false, deferred: false,
    reply: vi.fn(async (_options: unknown) => { interaction.replied = true; }),
    followUp: vi.fn(async (_options: unknown) => {}), editReply: vi.fn(async (_options: unknown) => {}) };
  vi.spyOn(orch as any, "channelRefFromInteraction").mockReturnValue(channel);
  let server: SeamMcpServer | undefined, listening: Promise<void> | undefined, requestId = 0;
  const addRecord = (ref: string) => {
    if (!store.getByChannel(platform, ref)) store.upsert({ ...record(), id: `${platform}:${ref}`,
      channelRef: ref, acpSessionId: `${ref}-conversation` });
    return store.getByChannel(platform, ref)!;
  };
  const callMcp = async (caller: string, target: string, extra: Record<string, unknown> = {}) => {
    addRecord(caller);
    if (!server) {
      server = new SeamMcpServer({ logger, resolveSession: token => token ? store.getByChannel(platform, token) ?? undefined : undefined,
        resolveThread: ref => store.getByChannel(platform, ref), enqueueDispatch: async () => {},
        configureThread: async () => { throw new Error("this fixture does not change settings"); },
        rebuildThread: targetRecord => orch.rebuildThreadFromDiscord(targetRecord),
        getThreadLiveState: async () => ({ locked: false, archived: false }) });
      listening = server.start();
      cleanup.push(async () => { await server!.stop(); });
    }
    await listening;
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST",
      headers: { "content-type": "application/json", "x-seam-session": caller },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method: "tools/call",
        params: { name: "configure_thread", arguments: { thread: target, rebuild: true, ...extra } } }) });
    const body = await response.json() as any;
    return body.result;
  };
  const invoke = (entry: Entry) => {
    if (entry === "admin") return (orch as any).cmdRebuild(interaction) as Promise<unknown>;
    if (entry === "tool") return callMcp("caller", "worker");
    if (entry === "config") return (orch as any).configSetRebuildNote(record(), channel) as Promise<unknown>;
    return (orch as any).makeSessionActions(record(), profile, {}, { agentId: "codex", location: "local" }, root)
      .rebuild(channel, record().acpSessionId) as Promise<unknown>;
  };
  if (!savedRoot) cleanup.unshift(async () => { rmSync(root, { recursive: true, force: true }); });
  cleanup.push(async () => { await (orch as any).settleTrackedContinuations(); orch.suspendForRestart(); await router.disposeAll(); store.close(); });
  const queueOn = (ref: string, work: () => Promise<unknown>) =>
    (orch as any).queueOnChannel((orch as any).queueChannelRef(ref, platform), work) as Promise<unknown>;
  return { root, store, router, orch, record, adapter, profile, logger, interaction, seed, attach, queue, queueOn, queueRef, invoke, channel, callMcp, addRecord, config };
}

describe("Google Chat Space maintenance", () => {
  it.each(["reset", "rebuild"] as const)("force-stops only the hung reply before a %s and keeps waiting messages", async action => {
    const h = fixture("google-chat", "full", true);
    const active = deferred(), release = deferred(), maintenance = deferred(), complete = deferred();
    const runtime = {
      busy: true,
      cancel: vi.fn(async () => {}),
      holdKill: vi.fn(),
      getSessionInfo: () => ({ sessionId: "old-conversation" }),
      dispose: vi.fn(async () => { runtime.busy = false; release.resolve(); }),
    };
    (h.router as any).runtimes.set(h.record().id, runtime);
    const running = h.queue(async () => { active.resolve(); await release.promise; });
    cleanup.push(async () => { release.resolve(); complete.resolve(); await running; });
    await active.promise;

    const settings = { model: "fixture-model", reasoningEffort: "low", sessionCwdExplicit: true };
    const rider = { rider: { value: "SYNTHETIC RIDER" } };
    h.config.threadPresets.set(h.channel.id, rider);
    h.store.upsert({ ...h.record(), configJson: JSON.stringify(settings) });
    const now = new Date().toISOString();
    h.store.upsertScheduled({ id: "fixture-schedule", platform: "google-chat", channelRef: h.channel.id,
      parentRef: null, name: "Fixture", promptText: "SYNTHETIC SCHEDULE", cron: "0 0 * * *", timezone: "UTC",
      sessionMode: "live", outputType: "card", targetChannel: null, model: null, cwd: null,
      enabled: true, catchupSeconds: 0, legacyAttachmentCount: 0, createdBy: "fixture-user",
      createdUtc: now, updatedUtc: now, lastRunUtc: null, lastStatus: null, nextRunUtc: null, pinnedSessionId: null });
    const schedule = h.store.getScheduled("fixture-schedule");
    const replacement = action === "reset" ? "fresh-conversation" : "rebuilt-conversation";
    if (action === "reset") vi.spyOn(h.router, "getOrStartRuntime").mockImplementation(async record => {
      maintenance.resolve();
      await complete.promise;
      h.store.upsert({ ...record, acpSessionId: replacement }, { source: "fixture", cause: "fresh session created" });
      return { getSessionInfo: () => ({ sessionId: replacement }) } as any;
    });
    else h.seed.mockImplementationOnce(async () => {
      maintenance.resolve();
      await complete.promise;
      return replacement;
    });

    const executed: Array<{ id: string; session: string }> = [];
    h.store.turnAttempts.registerOwner("fixture-boot");
    vi.spyOn(h.orch as any, "handleIncomingMessageInner").mockImplementation(async (incoming: any) => {
      executed.push({ id: incoming.messageId, session: h.record().acpSessionId });
      const attempt = h.store.turnAttempts.claim({
        id: `inbound-${incoming.messageId}`, target: h.channel.id, targetPlatform: h.channel.platform,
        prompt: "SYNTHETIC WAITING MESSAGE", kind: "parked", session: "live", createdUtc: now,
      }, "fixture-identity", "fixture-boot", "inbound");
      h.store.turnAttempts.complete(attempt, { id: attempt.id, target: h.channel.id,
        status: "completed", output: "", finishedUtc: now });
    });
    const send = (id: string, preemptive?: boolean) => h.orch.submitUserMessage({ messageId: id, channel: h.channel,
      authorId: "fixture-user", authorIsBot: false, text: "SYNTHETIC WAITING MESSAGE", preemptive });
    await send("before", false);
    await vi.waitFor(() => expect((h.orch as any).channelQueueMeta.get(h.queueRef()).queued).toBe(2));
    const commandId = "fixture-rebuild";
    if (action === "rebuild") {
      h.store.admitInbound({ messageId: commandId, platform: h.channel.platform, channelRef: h.channel.id,
        sessionRecordId: h.record().id, authorId: "owner", text: "/rebuild", createdUtc: now, preemptive: false,
        commandResult: { replies: [], spaceMaintenance: { action, replyChannel: h.channel } } });
      h.store.claimInbound(commandId, 0, now);
    }
    const control = h.orch.maintainSpace(h.record(), action, true, action === "rebuild"
      ? { cardStyle: "simple", maintenanceCommandId: commandId } : undefined);
    cleanup.push(async () => { release.resolve(); complete.resolve(); await control; });
    await maintenance.promise;
    expect(runtime.cancel).toHaveBeenCalledOnce();
    expect(runtime.holdKill).toHaveBeenCalledOnce();
    expect(runtime.dispose).toHaveBeenCalledOnce();
    await send("during");
    await send("during");
    expect(executed).toEqual([]);
    expect(h.store.getInbound("before")?.state).toBe("pending");
    expect(h.store.getInbound("during")?.preemptive).toBe(false);
    complete.resolve();
    expect(await control).toEqual({ status: "done", reply: "killed" });
    await vi.waitFor(() => expect(h.store.getInbound("during")?.state).toBe("completed"));
    expect(executed).toEqual([{ id: "before", session: replacement }, { id: "during", session: replacement }]);
    expect(h.record()).toMatchObject({ acpSessionId: replacement, agentId: "codex", repoPath: h.root });
    expect(h.store.readConfig(h.record())).toMatchObject(settings);
    expect(h.config.threadPresets.get(h.channel.id)).toEqual(rider);
    expect(h.store.getScheduled("fixture-schedule")).toEqual(schedule);
    if (action === "rebuild") {
      expect(h.seed).toHaveBeenCalledWith(expect.objectContaining({ summary: expect.stringContaining("SYNTHETIC RIDER") }));
      expect(h.adapter.sendPanel).toHaveBeenCalledWith(h.channel,
        expect.objectContaining({ title: "Stopped the current reply. Getting ready to continue." }),
        expect.objectContaining({ enforceNonce: true }));
    } else expect(h.adapter.fetchMessagePage).not.toHaveBeenCalled();
  }, 12_000);

  it("restarts during history, then rebuilds before recovering the waiting message", async () => {
    const first = fixture("google-chat", "simple", true);
    const entered = deferred(), release = deferred();
    const historyPage = await first.adapter.fetchMessagePage();
    first.adapter.fetchMessagePage.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return historyPage; });
    const commandId = "fixture-rebuild", now = new Date().toISOString();
    first.store.admitInbound({ messageId: commandId, platform: first.channel.platform, channelRef: first.channel.id,
      sessionRecordId: first.record().id, authorId: "owner", text: "/rebuild", createdUtc: now, preemptive: false,
      commandResult: { replies: [], spaceMaintenance: { action: "rebuild", replyChannel: first.channel } } });
    first.store.claimInbound(commandId, 0, now);
    const options = { cardStyle: "simple", maintenanceCommandId: commandId } as const;
    const interrupted = first.orch.maintainSpace(first.record(), "rebuild", true, options);
    const suspended = expect(interrupted).rejects.toMatchObject({ suspension: "shutdown" });
    try {
      await entered.promise;
      await first.orch.submitUserMessage({ messageId: "fixture-waiting", channel: first.channel,
        authorId: "owner", authorIsBot: false, text: "SYNTHETIC WAITING MESSAGE" });
      first.orch.suspendForRestart();
    } finally { release.resolve(); }
    await suspended;
    expect(first.record().acpSessionId).toBe("old-conversation");
    expect(first.store.getInbound("fixture-waiting")?.state).toBe("pending");
    expect(first.adapter.sendPanel).toHaveBeenCalledWith(first.channel,
      expect.objectContaining({ title: "Getting ready to continue" }), expect.objectContaining({ enforceNonce: true }));
    expect(first.adapter.editPanel).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ title: "Couldn't finish" }));
    expect(first.seed).not.toHaveBeenCalled();

    const restarted = fixture("google-chat", "simple", true, first.root);
    expect(restarted.store.recoverInboundSpaceMaintenance().map(row => row.messageId)).toEqual([commandId]);
    restarted.store.claimInbound(commandId, 0, now);
    const received: string[] = [];
    restarted.store.turnAttempts.registerOwner("fixture-recovered-boot");
    vi.spyOn(restarted.orch as any, "handleIncomingMessageInner").mockImplementation(async (message: { messageId: string }) => {
      received.push(restarted.record().acpSessionId);
      const attempt = restarted.store.turnAttempts.claim({ id: `inbound-${message.messageId}`, target: restarted.channel.id,
        targetPlatform: restarted.channel.platform, kind: "parked", session: "live", prompt: "SYNTHETIC WAITING MESSAGE",
        createdUtc: now }, "fixture-identity", "fixture-recovered-boot", "inbound");
      restarted.store.turnAttempts.complete(attempt, {
        id: attempt.id, target: restarted.channel.id, status: "completed", output: "", finishedUtc: now,
      });
    });
    const recover = restarted.orch.maintainSpace(restarted.record(), "rebuild", true, options);
    await restarted.orch.recoverInterruptedTurns();
    expect(await recover).toMatchObject({ status: "done" });
    await vi.waitFor(() => expect(restarted.store.getInbound("fixture-waiting")?.state).toBe("completed"));
    expect(received).toEqual(["rebuilt-conversation"]);
    expect(restarted.seed).toHaveBeenCalledOnce();
    expect(restarted.adapter.sendPanel).not.toHaveBeenCalled();
    expect(restarted.adapter.editPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "panel" }),
      expect.objectContaining({ title: "Ready to continue" }));
    expect(restarted.store.getInbound(commandId)?.commandResult?.spaceMaintenance?.phase).toBe("applied");
  });

  it.each([["reset", "reconnect"], ["rebuild", "reconnect"], ["rebuild", "reconnect before seed"], ["reset", "timeout"]] as const)(
    "recovers a %s while its bridge is offline (%s)", async (action, outcome) => {
      const h = fixture("google-chat", "simple", true);
      const original = h.record(), now = new Date().toISOString();
      const messageId = "fixture-maintenance", waitingId = "fixture-waiting";
      const card = { channel: h.channel, id: "spaces/worker/messages/maintenance-card" };
      const reconnect = deferred();
      let ready = outcome === "reconnect before seed";
      if (ready) {
        const history = await h.adapter.fetchMessagePage();
        h.adapter.fetchMessagePage.mockImplementationOnce(async () => {
          ready = false;
          return history;
        });
      }
      const listeners = new Set<(location: string) => void>();
      const connect = () => {
        ready = true;
        for (const listener of listeners) listener("local");
      };
      const hub = localBridgeHub([h.profile], h.root);
      hub.isBridgeReady = () => ready;
      hub.onBridgeReady = listener => {
        listeners.add(listener);
        reconnect.resolve();
        return () => { listeners.delete(listener); };
      };
      h.orch.setBridgeHub(hub);
      h.store.admitInbound({ messageId, platform: h.channel.platform, channelRef: h.channel.id,
        sessionRecordId: original.id, authorId: "owner", text: `/${action}`, createdUtc: now, preemptive: false,
        commandResult: { replies: [], spaceMaintenance: { action, replyChannel: h.channel, replyStopped: false,
          ...(action === "reset" ? { confirmation: { recordId: original.id, acpSessionId: original.acpSessionId, card } }
            : { progressCard: card }) } } });
      h.store.claimInbound(messageId, 0, now);
      if (action === "reset") h.store.upsert({ ...original, acpSessionId: "" }, {
        source: "fixture", cause: "controller stopped after clearing the binding",
        spaceMaintenance: { messageId, phase: "reset-cleared" },
      });
      h.store.admitInbound({ messageId: waitingId, platform: h.channel.platform, channelRef: h.channel.id,
        deliveryChannel: h.channel, sessionRecordId: original.id, authorId: "owner",
        text: "SYNTHETIC WAITING MESSAGE", createdUtc: now, preemptive: false });

      const replacement = action === "reset" ? "fresh-conversation" : "rebuilt-conversation";
      const open = action === "reset"
        ? vi.spyOn(h.router, "getOrStartRuntime").mockImplementation(async (record, _recovery, _beforeCache, _effort, commandId) => {
          if (!ready) throw new Error(`Session ${record.id} is bound to bridge "local" that is not connected`);
          h.store.upsert({ ...record, acpSessionId: replacement }, { source: "fixture", cause: "fresh session created",
            ...(commandId ? { spaceMaintenance: { messageId: commandId, phase: "applied" } } : {}) });
          return { getSessionInfo: () => ({ sessionId: replacement }) } as any;
        })
        : h.seed.mockImplementation(async () => {
          if (!ready) throw new Error('bridge "local" is not connected');
          return replacement;
        });
      const received: string[] = [];
      h.store.turnAttempts.registerOwner("fixture-recovered-bridge-boot");
      vi.spyOn(h.orch as any, "handleIncomingMessageInner").mockImplementation(async (message: { messageId: string }) => {
        received.push(h.record().acpSessionId);
        const attempt = h.store.turnAttempts.claim({ id: `inbound-${message.messageId}`, target: h.channel.id,
          targetPlatform: h.channel.platform, kind: "parked", session: "live", prompt: "SYNTHETIC WAITING MESSAGE",
          createdUtc: now }, "fixture-identity", "fixture-recovered-bridge-boot", "inbound");
        h.store.turnAttempts.complete(attempt, {
          id: attempt.id, target: h.channel.id, status: "completed", output: "", finishedUtc: now,
        });
      });
      const request = vi.fn(async (scope: GoogleScope, req: GoogleRequest) => {
        if (scope === "pubsub") return {};
        if (req.method === "GET") return { spaceType: "SPACE" };
        if (req.method === "PATCH") return {};
        return { name: "spaces/worker/messages/result" };
      });
      const chat = new GoogleChatAdapter({ api: { request: request as GoogleApi["request"] },
        logger: h.logger, subscription: "projects/fixture/subscriptions/chat", defaultCwd: h.root,
        allowedUserIds: new Set(["users/owner"]), writeIntervalMs: 0 });
      chat.setCommandDeps({ store: h.store, maintainSpace: h.orch.maintainSpace.bind(h.orch) } as any);

      const timeout = outcome === "timeout";
      if (timeout) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        // Follow the boot order and leave the bridge offline throughout startup.
        await chat.recoverSpaceMaintenance();
        await h.orch.recoverInterruptedTurns();
        await chat.start();
        expect(request).toHaveBeenCalledWith("pubsub", expect.objectContaining({ url: expect.stringContaining(":pull") }));
        const otherSpace = vi.fn(async () => {});
        await h.queueOn("another-space", otherSpace);
        expect(otherSpace).toHaveBeenCalledOnce();
        expect(open).not.toHaveBeenCalled();
        expect(h.store.getInbound(waitingId)?.state).toBe("pending");

        if (timeout) {
          await reconnect.promise;
          await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
          expect(h.store.getInbound(messageId)?.state).toBe("running");
          expect(h.store.getInbound(waitingId)?.state).toBe("pending");
          await vi.advanceTimersByTimeAsync(1);
          vi.useRealTimers();
        } else {
          await reconnect.promise;
          expect(open).not.toHaveBeenCalled();
          connect();
        }

        await vi.waitFor(() => {
          expect(h.store.getInbound(messageId)).toMatchObject({ state: "completed", commandResult: { replies: [] } });
          expect(h.store.getInbound(waitingId)?.state).toBe("completed");
        });
        expect(open).toHaveBeenCalledTimes(timeout ? 0 : 1);
        expect(received).toEqual([timeout ? original.acpSessionId : replacement]);
        expect(h.record().acpSessionId).toBe(timeout ? original.acpSessionId : replacement);
        if (action === "reset") {
          const edits = request.mock.calls.filter(([, req]) => req.method === "PATCH");
          expect(edits.map(([, req]) => req.url)).toEqual([expect.stringContaining(card.id), expect.stringContaining(card.id)]);
          expect(JSON.stringify(edits.at(-1)?.[1].data)).toContain(timeout
            ? 'did not reconnect within 15 minutes' : "Seam is starting fresh.");
        } else {
          expect(h.adapter.sendPanel).not.toHaveBeenCalled();
          expect(h.adapter.editPanel).toHaveBeenCalledWith(card, expect.objectContaining({ title: "Ready to continue" }));
        }
      } finally {
        connect();
        vi.useRealTimers();
        await chat.stop();
      }
    },
  );

  it("queues behind the current reply by default and runs before the next waiting item", async () => {
    const h = fixture("google-chat", "full", true);
    const active = deferred(), release = deferred();
    const abort = vi.spyOn(h.router, "abortTurn");
    const running = h.queue(async () => { active.resolve(); await release.promise; });
    cleanup.push(async () => { release.resolve(); await running; });
    await active.promise;
    const waiting = h.queue(async () => h.record().acpSessionId);
    expect(await h.orch.maintainSpace(h.record(), "rebuild", false)).toEqual({ status: "queued", reply: "not-requested" });
    expect(h.seed).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    release.resolve();
    expect(await waiting).toBe("rebuilt-conversation");
  });

  it("returns a Chat history failure and leaves the old session bound", async () => {
    const h = fixture("google-chat", "full", true);
    h.adapter.fetchMessagePage.mockRejectedValueOnce(new Error("Google Chat history scope denied"));
    expect(await h.orch.maintainSpace(h.record(), "rebuild", true)).toEqual({
      status: "failed", reply: "idle", error: "Google Chat history scope denied",
    });
    expect(h.record().acpSessionId).toBe("old-conversation");
    expect(h.seed).not.toHaveBeenCalled();
  });

  it("uses the simple rebuild card without changing the Space history source", async () => {
    const h = fixture("google-chat", "full", true);
    const outcome = await h.orch.maintainSpace(h.record(), "rebuild", true, { cardStyle: "simple" });
    expect(outcome).toEqual({ status: "done", reply: "idle" });
    expect(h.adapter.fetchMessagePage).toHaveBeenCalledWith(h.channel.id, expect.any(Object));
    expect(h.adapter.editPanel.mock.calls.at(-1)?.[1].title).toBe("Ready to continue");
    expect(h.adapter.editPanel.mock.calls.at(-1)?.[1].fields).toEqual([]);
  });

  it("keeps a replacement conversation chosen while a confirmed reset waited", async () => {
    const h = fixture("google-chat", "full", true);
    const active = deferred(), release = deferred();
    const running = h.queue(async () => {
      active.resolve();
      await release.promise;
      h.store.upsert({ ...h.record(), acpSessionId: "other-conversation" }, { source: "fixture", cause: "earlier binding change" });
    });
    cleanup.push(async () => { release.resolve(); await running; });
    await active.promise;
    const reset = h.orch.maintainSpace(h.record(), "reset", true, { expectedAcpSessionId: "old-conversation" });
    release.resolve();
    expect(await reset).toEqual({ status: "failed", reply: "idle", error: "The conversation changed. Run /reset again." });
    expect(h.record().acpSessionId).toBe("other-conversation");
  });
});

describe.each([
  ["admin", "discord"], ["tool", "discord"], ["tool", "google-chat"],
  ["config", "discord"], ["config", "google-chat"], ["browser", "discord"],
] as const)("%s Rebuild on %s", (entry, platform) => {
  if (entry === "config" || entry === "tool") it("applies the saved selection before rebuilding and preserves the rebuilt session on reuse", async () => {
    const h = fixture(platform), entered = deferred(), release = deferred();
    let originalCompleted = false;
    const runtime = { busy: true, lastActivityAtMs: Date.now(),
      getSessionInfo: () => ({ sessionId: "old-conversation" }),
      dispose: vi.fn(async () => {}), detach: vi.fn(async () => {}) };
    (h.router as any).runtimes.set(h.record().id, runtime);
    const peer = h.queue(async () => { entered.resolve(); await release.promise; originalCompleted = true; runtime.busy = false; });
    await entered.promise;
    const before = h.router.describeConfig(h.record());
    const cwd = path.join(h.root, "selected-folder");
    h.store.upsert({ ...h.record(), repoPath: cwd,
      configJson: h.store.writeConfig({ ...h.store.readConfig(h.record()), sessionCwdExplicit: true }) });
    await h.orch.getRuntimeTransition().applySavedSelection(h.record(), before);
    expect(h.router.hasPendingRuntimeTransition(h.record().id)).toBe(true);
    const acquire = vi.spyOn(h.router, "getOrStartRuntime");
    h.seed.mockImplementationOnce(async () => {
      expect(originalCompleted).toBe(true);
      expect(h.router.hasPendingRuntimeTransition(h.record().id)).toBe(false);
      expect(runtime.dispose).toHaveBeenCalledOnce();
      expect(acquire).not.toHaveBeenCalled();
      return "rebuilt-conversation";
    });
    const action = h.invoke(entry);
    cleanup.push(async () => { release.resolve(); await Promise.allSettled([peer, action]); });
    await vi.waitFor(() => expect(h.adapter.sendMessage).toHaveBeenCalled());
    expect(runtime.dispose).not.toHaveBeenCalled();
    expect(h.record().acpSessionId).toBe("old-conversation");
    release.resolve(); await Promise.all([peer, action]);
    await vi.waitFor(() => expect(h.orch.pendingContinuationCount).toBe(0));
    expect(h.seed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd }));
    expect(h.attach).toHaveBeenCalledOnce();
    expect(h.record().acpSessionId).toBe("rebuilt-conversation");
    const rebuilt = { ...runtime, busy: false, markActivity() {},
      getSessionInfo: () => ({ sessionId: "rebuilt-conversation" }), dispose: vi.fn(async () => {}) };
    (h.router as any).runtimes.set(h.record().id, rebuilt);
    expect(await h.router.getOrStartRuntime(h.record())).toBe(rebuilt);
    expect(rebuilt.dispose).not.toHaveBeenCalled();
    expect(h.record().acpSessionId).toBe("rebuilt-conversation");
  });

  it("waits for the active reply before seeding and attaching", async () => {
    const h = fixture(platform), entered = deferred(), release = deferred();
    const runtime = { busy: true, lastActivityAtMs: Date.now(), getSessionInfo: () => ({ sessionId: h.record().acpSessionId }),
      dispose: vi.fn(async () => {}), detach: vi.fn(async () => {}) };
    (h.router as any).runtimes.set(h.record().id, runtime);
    const peer = h.queue(async () => {
      entered.resolve(); await release.promise; runtime.busy = false;
      if (entry !== "browser") h.store.compareAndSwapAcpSession(h.record().id, "old-conversation", "peer-conversation",
        { source: "test", cause: "earlier reply changed the conversation" });
    });
    await entered.promise;
    const action = h.invoke(entry);
    cleanup.push(async () => { release.resolve(); await Promise.allSettled([peer, action]); });
    await vi.waitFor(() => {
      const notice = JSON.stringify([...h.interaction.reply.mock.calls, ...h.adapter.sendMessage.mock.calls]);
      expect(notice).toContain("current reply finishes");
    });
    expect(h.seed).not.toHaveBeenCalled(); expect(runtime.dispose).not.toHaveBeenCalled();
    if (entry === "tool") {
      const result = await action as any;
      expect(result.isError).toBeFalsy(); expect(result.content[0].text).toContain("queued");
      expect(result.content[0].text).not.toMatch(/rebuilt|rebuilt-conversation/i);
      expect(runtime.busy).toBe(true);
    }
    release.resolve(); await Promise.all([peer, action]);
    if (entry === "tool") await vi.waitFor(() => expect(h.orch.pendingContinuationCount).toBe(0));
    expect(h.attach).toHaveBeenCalledWith(expect.objectContaining({
      observedAtStart: entry === "browser" || entry === "admin" ? "old-conversation" : "peer-conversation" }));
    expect(h.record().acpSessionId).toBe(entry === "admin" ? "peer-conversation" : "rebuilt-conversation");
    if (entry === "admin") expect(runtime.dispose).not.toHaveBeenCalled();
    else expect(runtime.dispose).toHaveBeenCalledOnce();
  });
});

describe("queued Rebuild lifecycle", () => {
  it.each(["full", "simple"] as const)("keeps a Detach made while the admin rebuild waits, with an explicit %s result", async style => {
    const h = fixture("discord", style), entered = deferred(), release = deferred();
    const peer = h.queue(async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    const action = h.invoke("admin");
    cleanup.push(async () => { release.resolve(); await Promise.allSettled([peer, action]); });
    await vi.waitFor(() => expect(h.interaction.reply).toHaveBeenCalled());
    expect(h.seed).not.toHaveBeenCalled();
    h.store.compareAndSwapAcpSession(h.record().id, "old-conversation", "",
      { source: "test", cause: "Detach while the requested rebuild waits" });
    release.resolve(); await Promise.all([peer, action]);
    expect(h.attach).toHaveBeenCalledWith(expect.objectContaining({ observedAtStart: "old-conversation" }));
    expect(await h.attach.mock.results[0]!.value).toMatchObject({ attached: false, reason: "rebound-elsewhere" });
    expect(h.record().acpSessionId).toBe("");
    const panel = h.adapter.editPanel.mock.calls.at(-1)![1];
    if (style === "simple") {
      expect(panel.title).toBe("Rebuilt copy wasn't used");
      expect(panel.description).toBe("This conversation changed while the rebuild was waiting or running, so it was kept as it is. To try again, start another rebuild or ask an admin to.");
    } else {
      expect(panel.title).toBe("Rebuild complete");
      expect(panel.fields.find(field => field.name === "Attach")?.value).toContain("Left unattached");
    }
    expect(h.seed).toHaveBeenCalledOnce();
  });

  it("the config-set note identifies an unattached copy and its reason", async () => {
    const h = fixture();
    h.seed.mockImplementationOnce(async () => {
      h.store.compareAndSwapAcpSession(h.record().id, "old-conversation", "newer-conversation",
        { source: "test", cause: "a later binding choice while configuration rebuild seeds" });
      return "unused-copy";
    });
    const note = await h.invoke("config");
    expect(note).toContain("left unattached");
    expect(note).toContain("rebound-elsewhere");
    expect(note).toContain("unused-copy");
    expect(note).not.toContain("🏗️ Rebuilt from Discord.");
    expect(h.record().acpSessionId).toBe("newer-conversation");
    expect(h.seed).toHaveBeenCalledOnce();
  });

  it.each(["admin", "tool", "config", "browser"] as const)("%s starts idle without changing the prompt or conversation early", async entry => {
    const h = fixture(); const result = await h.invoke(entry) as any;
    if (entry === "tool") {
      expect(result.content[0].text).toContain("rebuilt from Discord");
      expect(result.content[0].text).toContain("rebuilt-conversation");
    }
    expect(h.seed).toHaveBeenCalledOnce(); expect(h.attach).toHaveBeenCalledOnce();
    expect(h.record().acpSessionId).toBe("rebuilt-conversation");
  });

  it.each(["watchdog", "epoch"] as const)("a late command seed after %s cannot attach under the next reply", async mode => {
    const h = fixture(), seedEntered = deferred(), releaseSeed = deferred(), nextEntered = deferred(), releaseNext = deferred();
    if (mode === "watchdog") {
      const original = watchdog.turnWatchdogTimeoutMs;
      const timeout = vi.spyOn(watchdog, "turnWatchdogTimeoutMs").mockImplementation(original).mockReturnValueOnce(250);
      cleanup.push(async () => { timeout.mockRestore(); });
    }
    h.seed.mockImplementationOnce(async () => { seedEntered.resolve(); await releaseSeed.promise; return "late-session"; });
    const reconstruction = vi.spyOn(h.orch as any, "reconstructSessionFromDiscord");
    const action = h.invoke("admin"); void action.catch(() => {});
    let next: Promise<unknown> | undefined, work: Promise<unknown> | undefined;
    cleanup.push(async () => { releaseSeed.resolve(); releaseNext.resolve(); await Promise.allSettled([action, next, work]); });
    await seedEntered.promise; work = reconstruction.mock.results[0]!.value; void work?.catch(() => {});
    if (mode === "epoch") (h.orch as any).advanceChannelQueueEpoch(h.queueRef());
    const runtime = { busy: true, lastActivityAtMs: Date.now(), getSessionInfo: () => ({ sessionId: "old-conversation" }),
      dispose: vi.fn(async () => {}), detach: vi.fn(async () => {}) };
    next = h.queue(async () => { (h.router as any).runtimes.set(h.record().id, runtime); nextEntered.resolve(); await releaseNext.promise; });
    await nextEntered.promise;
    releaseSeed.resolve(); await work?.catch(() => {}); await action;
    expect(h.attach).not.toHaveBeenCalled(); expect(runtime.dispose).not.toHaveBeenCalled();
    expect(h.router.getRuntime(h.record().id)).toBe(runtime); expect(h.record().acpSessionId).toBe("old-conversation");
    expect(h.interaction.followUp).toHaveBeenCalledOnce();
    releaseNext.resolve(); await next;
  });

  it("a waiting browser action preserves the conversation observed at its click", async () => {
    const h = fixture(), entered = deferred(), release = deferred();
    const peer = h.queue(async () => {
      entered.resolve(); await release.promise;
      h.store.compareAndSwapAcpSession(h.record().id, "old-conversation", "different-conversation",
        { source: "test", cause: "earlier queued selection changed the browser binding" });
    });
    await entered.promise;
    const action = h.invoke("browser");
    cleanup.push(async () => { release.resolve(); await Promise.allSettled([peer, action]); });
    await vi.waitFor(() => expect(h.adapter.sendMessage).toHaveBeenCalled());
    release.resolve(); await peer;
    const result = await action as { attachment: { attached: boolean } };
    expect(result.attachment.attached).toBe(false);
    expect(h.attach).toHaveBeenCalledWith(expect.objectContaining({ observedAtStart: "old-conversation" }));
    expect(h.record().acpSessionId).toBe("different-conversation");
  });

  it("shared-session repair stays inline inside its caller's queue", async () => {
    const h = fixture();
    h.store.upsert({ ...h.record(), id: "discord:owner", channelRef: "owner", createdUtc: "2000-01-01T00:00:00Z" });
    vi.spyOn(h.router, "forkSharedSession").mockResolvedValue(false);
    await h.queue(async () => { await (h.orch as any).ensureOwnSession(h.record(), h.channel); });
    expect(h.seed).toHaveBeenCalledOnce();
    expect(h.record().acpSessionId).toBe("rebuilt-conversation");
  });
});

describe.each(["discord", "google-chat"])("%s real MCP Rebuild admission", platform => {
  it("reciprocal callers finish their turns before their queued rebuilds run", async () => {
    const h = fixture(platform), bothEntered = deferred(), bothAnswered = deferred(), releaseFixture = deferred();
    h.addRecord("other");
    const events: string[] = [], responses: any[] = [], requests: Promise<unknown>[] = [];
    let entered = 0;
    h.seed.mockImplementation(async (args: any) => { events.push(`seed ${args.sessionId}`); return `new-${args.sessionId}`; });
    const turn = (caller: string, target: string) => h.queueOn(caller, async () => {
      if (++entered === 2) bothEntered.resolve();
      await bothEntered.promise;
      try {
        const request = h.callMcp(caller, target); requests.push(request);
        const response = await Promise.race([request, releaseFixture.promise.then(() => undefined)]);
        if (response) {
          responses.push(response);
          if (responses.length === 2) bothAnswered.resolve();
          await Promise.race([bothAnswered.promise, releaseFixture.promise]);
        }
      } finally { events.push(`finished ${caller}`); }
    });
    const a = turn("worker", "other"), b = turn("other", "worker");
    cleanup.push(async () => {
      releaseFixture.resolve(); await Promise.allSettled([a, b]); await Promise.allSettled(requests);
    });
    await vi.waitFor(() => expect(responses).toHaveLength(2));
    await Promise.all([a, b]);
    await vi.waitFor(() => expect(h.orch.pendingContinuationCount).toBe(0));
    for (const response of responses) {
      expect(response.isError).toBeFalsy(); expect(response.content[0].text).toContain("queued");
      expect(response.content[0].text).not.toMatch(/rebuilt|new-session|new-discord|new-google-chat/i);
    }
    expect(h.seed).toHaveBeenCalledTimes(2);
    for (const ref of ["worker", "other"]) {
      expect(events.indexOf(`finished ${ref}`)).toBeLessThan(events.indexOf(`seed ${platform}:${ref}`));
      expect(h.store.getByChannel(platform, ref)?.acpSessionId).toBe(`new-${platform}:${ref}`);
    }
  });
});

describe("queued tool outcomes and expiring commands", () => {
  it.each(["epoch", "before-card-timeout"] as const)("real MCP reports a queued target failure after %s once without a card", async mode => {
    const h = fixture(), peerEntered = deferred(), releasePeer = deferred(), postEntered = deferred(), releasePost = deferred();
    const peer = h.queue(async () => { peerEntered.resolve(); await releasePeer.promise; });
    void peer.catch(() => {});
    await peerEntered.promise;
    if (mode === "before-card-timeout") {
      const original = watchdog.turnWatchdogTimeoutMs;
      const timeout = vi.spyOn(watchdog, "turnWatchdogTimeoutMs").mockImplementation(original).mockReturnValueOnce(250);
      cleanup.push(async () => { timeout.mockRestore(); });
      h.adapter.sendPanel.mockImplementationOnce(async () => {
        postEntered.resolve(); await releasePost.promise; throw new Error("synthetic card POST unavailable");
      });
      h.adapter.fetchMessagePage.mockRejectedValueOnce(new Error("synthetic history unavailable after dropped start"));
    }
    const reconstruction = vi.spyOn(h.orch as any, "reconstructSessionFromDiscord");
    let response: any, late: Promise<unknown> | undefined;
    const request = h.callMcp("caller", "worker").then(result => { response = result; });
    cleanup.push(async () => {
      releasePeer.resolve(); releasePost.resolve(); await Promise.allSettled([peer, request, late]);
    });
    await vi.waitFor(() => expect(response).toBeDefined());
    expect(response.content[0].text).toContain("queued"); expect(response.content[0].text).not.toMatch(/rebuilt/i);
    if (mode === "epoch") (h.orch as any).advanceChannelQueueEpoch(h.queueRef());
    releasePeer.resolve(); await peer.catch(() => {});
    if (mode === "before-card-timeout") {
      await postEntered.promise; late = reconstruction.mock.results[0]!.value;
      void late?.catch(() => {});
    }
    const failures = () => h.adapter.sendMessage.mock.calls.filter(call => String(call[1]).startsWith("Queued rebuild failed:"));
    await vi.waitFor(() => expect(failures()).toHaveLength(1));
    expect(h.attach).not.toHaveBeenCalled();
    if (mode === "epoch") expect(h.adapter.sendPanel).not.toHaveBeenCalled();
    releasePost.resolve(); await late?.catch(() => {});
    await vi.waitFor(() => expect(h.orch.pendingContinuationCount).toBe(0));
    expect(failures()).toHaveLength(1); expect(h.record().acpSessionId).toBe("old-conversation");
  });

  it("an expired Discord follow-up after a long queued wait does not escape the command", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); cleanup.push(async () => { vi.useRealTimers(); });
    const h = fixture(), entered = deferred(), release = deferred();
    const peer = h.queue(async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    h.seed.mockRejectedValueOnce(new Error("synthetic reconstruction failure after wait"));
    h.interaction.followUp.mockRejectedValueOnce(new Error("Unknown Webhook: interaction expired"));
    const command = h.invoke("admin");
    cleanup.push(async () => { release.resolve(); await Promise.allSettled([peer, command]); });
    await vi.waitFor(() => expect(h.interaction.reply).toHaveBeenCalled());
    vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
    release.resolve(); await peer;
    await expect(command).resolves.toBeUndefined(); expect(h.interaction.followUp).toHaveBeenCalledOnce();
  });
});
