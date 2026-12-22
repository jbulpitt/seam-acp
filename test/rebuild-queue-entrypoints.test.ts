import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { visualConfig } from "./plugin-card-visuals-fixture.js";
import * as watchdog from "../packages/core/src/core/turn-watchdog.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
type Entry = "admin" | "tool" | "config" | "browser";
function fixture(platform = "discord") {
  const root = mkdtempSync(path.join(tmpdir(), "seam-rebuild-entry-"));
  const store = new SessionStore(path.join(root, "sessions.db")), logger = pino({ level: "silent" });
  const profile = { id: "codex", displayName: "Fixture", defaultModel: "fixture-model",
    staticModels: [{ modelId: "fixture-model", name: "Fixture", contextLimit: 32_000 }],
    spawn() { throw new Error("no provider may run"); } } as any;
  const catalog = fixtureModelCatalog([profile]);
  const router = new SessionRouter({ store, logger, profiles: [profile], modelCatalog: catalog,
    defaultAgentId: "codex", defaultModel: "fixture-model", defaultCwd: root });
  const channel = { platform, id: "worker", parentId: "parent" };
  const adapter = { isAllowedUser: () => true, getBotUserId: () => "seam",
    sendMessage: vi.fn(async () => ({ id: "notice" })),
    sendPanel: vi.fn(async () => ({ id: "panel", channel })), editPanel: vi.fn(async () => {}),
    fetchMessagePage: vi.fn(async () => ({ messages: [{ messageId: "1", timestampMs: 1_700_000_000_000,
      authorId: "owner", authorType: "human", content: "SYNTHETIC HISTORY", attachmentNames: [],
      hasEmbeds: false, hasComponents: false }], rawCount: 1, oldestRawId: "1", oldestRawTimestampMs: 1_700_000_000_000 })) };
  const orch = new Orchestrator({ store, router, modelCatalog: catalog, adapter: adapter as any, renderer: {} as any, logger,
    config: { ...visualConfig, DATA_DIR: root, REPOS_ROOT: root, REPO_EMOJIS: new Map(), TURN_TIMEOUT_SECONDS: 60,
      DISCORD_ALLOWED_USER_IDS: new Set(["owner"]), SEAM_CONFIG_ADMIN_USER_IDS: new Set(["owner"]),
      channelPresets: new Map(), threadPresets: new Map() } as any });
  const now = new Date().toISOString();
  store.upsert({ id: `${platform}:worker`, platform, channelRef: "worker", parentRef: "parent", agentId: "codex",
    acpSessionId: "old-conversation", repoPath: root, configJson: "{}", createdUtc: now, updatedUtc: now });
  const record = () => store.get(`${platform}:worker`)!;
  const seed = vi.spyOn(orch as any, "seedNewSession").mockResolvedValue("rebuilt-conversation");
  const attach = vi.spyOn(orch as any, "attachCompactedSession");
  const queueRef = () => (orch as any).queueChannelRef("worker", platform);
  const queue = (work: () => Promise<unknown>) => (orch as any).queueOnChannel(queueRef(), work) as Promise<unknown>;
  const interaction = { user: { id: "owner" }, replied: false, deferred: false,
    reply: vi.fn(async (_options: unknown) => { interaction.replied = true; }),
    followUp: vi.fn(async (_options: unknown) => {}), editReply: vi.fn(async (_options: unknown) => {}) };
  vi.spyOn(orch as any, "channelRefFromInteraction").mockReturnValue(channel);
  const invoke = (entry: Entry) => {
    if (entry === "admin") return (orch as any).cmdRebuild(interaction) as Promise<unknown>;
    if (entry === "tool") return orch.rebuildThreadFromDiscord(record());
    if (entry === "config") return (orch as any).configSetRebuildNote(record(), channel) as Promise<unknown>;
    return (orch as any).makeSessionActions(record(), profile, {}, { agentId: "codex", location: "local" }, root)
      .rebuild(channel, record().acpSessionId) as Promise<unknown>;
  };
  cleanup.unshift(async () => { rmSync(root, { recursive: true, force: true }); });
  cleanup.push(async () => { orch.suspendForRestart(); await router.disposeAll(); store.close(); });
  return { root, store, router, orch, record, adapter, interaction, seed, attach, queue, queueRef, invoke, channel };
}

describe.each([
  ["admin", "discord"], ["tool", "discord"], ["tool", "google-chat"],
  ["config", "discord"], ["config", "google-chat"], ["browser", "discord"],
] as const)("%s Rebuild on %s", (entry, platform) => {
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
    release.resolve(); await Promise.all([peer, action]);
    expect(h.attach).toHaveBeenCalledWith(expect.objectContaining({
      observedAtStart: entry === "browser" ? "old-conversation" : "peer-conversation" }));
    expect(h.record().acpSessionId).toBe("rebuilt-conversation"); expect(runtime.dispose).toHaveBeenCalledOnce();
  });
});

describe("queued Rebuild lifecycle", () => {
  it.each(["admin", "tool", "config", "browser"] as const)("%s starts idle without changing the prompt or conversation early", async entry => {
    const h = fixture(); await h.invoke(entry);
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
