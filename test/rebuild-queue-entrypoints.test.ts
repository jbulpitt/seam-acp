import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { localBridgeWiring } from "./local-bridge-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { visualConfig } from "./plugin-card-visuals-fixture.js";
import * as watchdog from "../packages/core/src/core/turn-watchdog.js";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import type { StructuredPanel } from "../packages/core/src/core/types.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
type Entry = "admin" | "tool" | "config" | "browser";
function fixture(platform = "discord", style: "full" | "simple" = "full") {
  const root = mkdtempSync(path.join(tmpdir(), "seam-rebuild-entry-"));
  const store = new SessionStore(path.join(root, "sessions.db")), logger = pino({ level: "silent" });
  const profile = { id: "codex", displayName: "Fixture", defaultModel: "fixture-model",
    staticModels: [{ modelId: "fixture-model", name: "Fixture", contextLimit: 32_000 }],
    spawn() { throw new Error("no provider may run"); } } as any;
  const catalog = fixtureModelCatalog([profile]);
  const router = new SessionRouter({ store, logger, profiles: [profile], modelCatalog: catalog,
    defaultAgentId: "codex", defaultModel: "fixture-model", defaultCwd: root, seamMcp: localBridgeWiring([profile]) });
  const channel = { platform, id: "worker", parentId: "parent" };
  const adapter = { isAllowedUser: () => true, getBotUserId: () => "seam",
    sendMessage: vi.fn(async (_channel: unknown, _text: string) => ({ id: "notice" })),
    sendPanel: vi.fn(async () => ({ id: "panel", channel })), editPanel: vi.fn(async (_ref: unknown, _panel: StructuredPanel) => {}),
    fetchMessagePage: vi.fn(async () => ({ messages: [{ messageId: "1", timestampMs: 1_700_000_000_000,
      authorId: "owner", authorType: "human", content: "SYNTHETIC HISTORY", attachmentNames: [],
      hasEmbeds: false, hasComponents: false }], rawCount: 1, oldestRawId: "1", oldestRawTimestampMs: 1_700_000_000_000 })) };
  const orch = new Orchestrator({ store, router, modelCatalog: catalog, adapter: adapter as any, renderer: {} as any, logger,
    config: { ...visualConfig, DATA_DIR: root, REPOS_ROOT: root, REPO_EMOJIS: new Map(), TURN_TIMEOUT_SECONDS: 60,
      DISCORD_ALLOWED_USER_IDS: new Set(["owner"]), SEAM_CONFIG_ADMIN_USER_IDS: new Set(["owner"]),
      channelPresets: new Map(), threadPresets: new Map() } as any });
  const now = new Date().toISOString();
  store.upsert({ id: `${platform}:worker`, platform, channelRef: "worker", parentRef: "parent", agentId: "codex",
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
  cleanup.unshift(async () => { rmSync(root, { recursive: true, force: true }); });
  cleanup.push(async () => { await (orch as any).settleTrackedContinuations(); orch.suspendForRestart(); await router.disposeAll(); store.close(); });
  const queueOn = (ref: string, work: () => Promise<unknown>) =>
    (orch as any).queueOnChannel((orch as any).queueChannelRef(ref, platform), work) as Promise<unknown>;
  return { root, store, router, orch, record, adapter, interaction, seed, attach, queue, queueOn, queueRef, invoke, channel, callMcp, addRecord };
}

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
