/**
 * #1432: a waiting card too old for a prompt edit is replaced by a new one
 * when its run starts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { MessageFlags, SnowflakeUtil } from "discord.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { createRuntimeDispatchWatcher, type DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { deliveryNonce } from "../packages/core/src/core/dispatch/delivery-proof.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { testSessionRouter } from "./helpers/session-fixture.js";
import { deferred, userQueueFixture } from "./helpers/user-message-queue.js";
import { attachLocalBridge } from "./local-bridge-fixture.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
  vi.restoreAllMocks();
});

const HOURS = 3_600_000;
const snowflake = (age: number) => SnowflakeUtil.generate({ timestamp: Date.now() - age }).toString();
const refused = (code: number) => Object.assign(new Error(`Discord ${code}`), { code });

/** Discord takes a moment to post, and answers a repeated nonce with the same message. */
function likeDiscord(sendPanel: any) {
  const sent = new Map<string, Promise<unknown>>();
  const send = sendPanel.getMockImplementation()!;
  sendPanel.mockImplementation((target: unknown, panel: unknown, delivery?: { nonce?: string; enforceNonce?: boolean }) => {
    const nonce = delivery?.enforceNonce ? delivery.nonce : undefined;
    const same = nonce ? sent.get(nonce) : undefined;
    if (same) return same;
    const posting = new Promise(resolve => setTimeout(resolve, 5)).then(() => send(target, panel, delivery));
    if (nonce) sent.set(nonce, posting);
    return posting;
  });
}

/** One thread with dispatch status cards, whose message ids carry an age. */
function setup() {
  const dataDir = mkdtempSync(path.join(tmpdir(), "seam-1432-"));
  cleanups.push(() => rmSync(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(path.join(dataDir, "test.db"));
  cleanups.push(() => store.close());
  const record = { id: "discord:lead", platform: "discord", channelRef: "lead", parentRef: null,
    agentId: "codex", acpSessionId: "lead-acp", repoPath: "/synthetic", configJson: "{}",
    createdUtc: new Date().toISOString(), updatedUtc: new Date().toISOString() };
  store.upsert(record);
  let gate: Promise<void> | undefined;
  const runtime = { onEvent: vi.fn(), getSessionInfo: () => ({ sessionId: "lead-acp" }), idle: async () => {},
    prompt: vi.fn(async () => { const waiting = gate; gate = undefined; await waiting; return { stopReason: "end_turn" }; }) };
  /** The next prompt waits; the returned function lets it finish. */
  const hold = () => { const held = deferred(); gate = held.promise; return held.resolve; };
  const router = testSessionRouter({
    listProfiles: () => [], describeConfig: () => ({ agent: { value: "codex" }, model: { value: "default" },
      location: { value: "local" }, cwd: { value: "/synthetic" }, effort: { value: null } }),
    ensureSessionRecord: () => record, getProfile: () => undefined, isBusy: () => false,
    getOrStartRuntime: vi.fn(async () => runtime),
  });
  const discord = { age: 0, archived: false, cards: new Map<string, string>() };
  const adapter = {
    sendPanel: vi.fn(async (channel: unknown, panel: { title?: string }, _delivery?: unknown) => {
      const id = snowflake(discord.age);
      discord.cards.set(id, panel.title ?? "");
      return { channel, id };
    }),
    editPanel: vi.fn(async (ref: { id: string }, panel: { title?: string }) => { discord.cards.set(ref.id, panel.title ?? ""); }),
    deleteMessage: vi.fn(async (ref: { id: string }) => { discord.cards.delete(ref.id); }),
    sendMessage: async (channel: unknown) => ({ channel, id: "message" }),
    editMessage: async () => {},
    findMessageByNonce: async () => ({ status: "absent" as const }),
    getThreadLiveState: vi.fn(async () => ({ locked: false, archived: discord.archived })),
  };
  likeDiscord(adapter.sendPanel);
  const config = { DATA_DIR: dataDir, REPOS_ROOT: "/synthetic", TURN_TIMEOUT_SECONDS: 60,
    SEAM_TURN_RESUME_ENABLED: true, DEFAULT_MODEL: "default", SEAM_DISPATCH_STATUS_PANEL: true,
    SEAM_DISPATCH_OUTPUT_STYLE: "messages", REPO_EMOJIS: new Map(), bridgePresets: new Map(),
    channelPresets: new Map(), threadPresets: new Map() };
  const logger = pino({ level: "silent" }) as any;
  /** One controller: a new one over the same database is a restart. */
  const boot = async () => {
    const orch = attachLocalBridge(new Orchestrator({ logger, recoverySleep: async () => {},
      modelCatalog: fixtureModelCatalog([]), store, router: router as any, adapter: adapter as any,
      renderer: discordRenderer as any, config: config as any }), [], dataDir);
    const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: store.turnAttempts, dataDir,
      logger, pollMs: 1_000_000, isCompleted: id => store.isDispatchCompleted(id) });
    orch.setDispatchWatcher(watcher);
    cleanups.push(() => watcher.stop());
    await watcher.start({ waitForInitialDispatches: false });
    await watcher.initialDispatchesSettled();
    return { orch, watcher };
  };
  const spec: DispatchSpec = { id: "rb-1", target: "lead", session: "live", kind: "report_back",
    correlationId: "c1", stream: false, prompt: "result", createdUtc: new Date(1000).toISOString() };
  /** A queued run whose waiting card was posted `age` ago. */
  const queueWithCard = async (orch: Orchestrator, age: number) => {
    store.recordDelegation({ id: spec.id, kind: spec.kind!, sourceRef: null, targetRef: "lead", worker: null,
      promptPreview: "", correlationId: "c1", status: "dispatched" });
    store.turnAttempts.admit(spec);
    discord.age = age;
    await orch.observeQueuedDispatch(spec);
    discord.age = 0;
    return store.turnAttempts.get(spec.id)!.statusCard!.messageId;
  };
  const run = async (watcher: DispatchWatcher) => { await watcher.tick(); await watcher.drain(); };
  const card = () => store.turnAttempts.get(spec.id)!.statusCard!.messageId;
  const settle = (orch: Orchestrator) => (orch as any).settleTrackedContinuations() as Promise<void>;
  const editsOf = (id: string) => adapter.editPanel.mock.calls.filter(([ref]) => ref.id === id);
  return { store, adapter, discord, hold, boot, queueWithCard, run, card, settle, editsOf, spec };
}

describe("an old waiting status card at run start (#1432)", () => {
  it("is replaced by a silent new card without ever being edited", async () => {
    const h = setup();
    const { orch, watcher } = await h.boot();
    const old = await h.queueWithCard(orch, 2 * HOURS);
    await h.run(watcher);
    await h.settle(orch);

    expect(h.card()).not.toBe(old);
    expect([...h.discord.cards]).toEqual([[h.card(), expect.stringContaining("Done")]]);
    expect(h.adapter.sendPanel.mock.calls[1]![2]).toEqual(
      { nonce: deliveryNonce(`moved-${old}`), enforceNonce: true, silent: true });
    expect(h.editsOf(old)).toEqual([]);
  });

  it("is edited in place while it is still young enough", async () => {
    const h = setup();
    const { orch, watcher } = await h.boot();
    const posted = await h.queueWithCard(orch, HOURS / 2);
    await h.run(watcher);

    expect(h.card()).toBe(posted);
    expect(h.adapter.sendPanel).toHaveBeenCalledTimes(1);
    expect(h.adapter.deleteMessage).not.toHaveBeenCalled();
    expect(h.editsOf(posted).length).toBeGreaterThan(0);
  });

  it("is marked when Discord refuses the delete", async () => {
    const h = setup();
    const { orch, watcher } = await h.boot();
    const old = await h.queueWithCard(orch, 2 * HOURS);
    h.adapter.deleteMessage.mockRejectedValue(refused(50013));
    await h.run(watcher);
    await h.settle(orch);

    expect(h.discord.cards.get(old)).toBe("Moved below");
    expect(h.discord.cards.get(h.card())).toContain("Done");
  });

  it("stays as the run's card when the new one cannot be posted", async () => {
    const h = setup();
    const { orch, watcher } = await h.boot();
    const old = await h.queueWithCard(orch, 2 * HOURS);
    h.adapter.sendPanel.mockRejectedValueOnce(new Error("post failed"));
    await h.run(watcher);

    expect(h.card()).toBe(old);
    expect(h.adapter.deleteMessage).not.toHaveBeenCalled();
    expect(h.discord.cards.get(old)).toContain("Done");
  });
});

it("does not fail a dispatch cancelled while its new card posts", async () => {
  const h = setup();
  const { orch, watcher } = await h.boot();
  const old = await h.queueWithCard(orch, 2 * HOURS);
  const move = vi.spyOn(orch as any, "moveAttemptCard");
  const send = h.adapter.sendPanel.getMockImplementation()!;
  h.adapter.sendPanel.mockImplementationOnce((...args) => {
    h.store.turnAttempts.cancel(h.spec.id);
    return send(...args);
  });
  await h.run(watcher);
  await h.settle(orch);

  await expect(move.mock.results[0]!.value).resolves.toMatchObject({ id: old });
  expect([...h.discord.cards.keys()]).toEqual([old]);
});

describe("boot repaint of a card in an archived thread (#1432)", () => {
  it("waits for a start that finds the thread open", async () => {
    const h = setup();
    const before = await h.boot();
    await h.queueWithCard(before.orch, 0);
    const release = h.hold();
    const running = h.run(before.watcher);
    await vi.waitFor(() => expect(h.discord.cards.get(h.card())).toContain("Working"));
    h.adapter.editPanel.mockRejectedValue(new Error("edit lost"));
    release();
    await running;
    before.watcher.stop();
    await h.settle(before.orch);
    h.adapter.editPanel.mockReset();
    h.adapter.editPanel.mockImplementation(async (ref, panel) => { h.discord.cards.set(ref.id, panel.title ?? ""); });

    h.discord.archived = true;
    const archived = await h.boot();
    await h.settle(archived.orch);
    archived.watcher.stop();
    expect(h.adapter.editPanel).not.toHaveBeenCalled();

    h.discord.archived = false;
    const open = await h.boot();
    await h.settle(open.orch);
    expect(h.discord.cards.get(h.card())).toContain("Done");
  });
});

/** A running reply, with one message waiting behind it on a card posted two hours ago. */
async function oldWaitingCard() {
  const h = await userQueueFixture("discord"); h.installComponents();
  cleanups.push(() => h.close());
  await h.command("mode", "queue-mode", "on");
  await h.message("active", "ACTIVE"); await h.began.promise;
  await h.message("first", "FIRST");
  likeDiscord(h.output.sendPanel);
  const row = () => h.store.getParkedByChannel(h.channel.platform, h.channel.id);
  const posted = row()!.noticeMessageId!;
  const old = snowflake(2 * HOURS);
  h.panels.set(old, h.panels.get(posted)!);
  h.panels.delete(posted);
  h.store.setParkedNotice(row()!.id, old);
  const titled = (title: string) => [...h.panels].filter(([, card]) => card.panel.title?.startsWith(title));
  const started = () => h.output.sendPanel.mock.calls.filter(([, panel]: any[]) => panel.title === "▶️ Started");
  const editsOfOld = () => h.output.editPanel.mock.calls.filter(([ref]: any[]) => ref.id === old);
  const admitted = () => vi.waitFor(() => expect(h.logs.map(l => l.msg)).toContain("parked: fired (dispatch enqueued)"));
  return { h, old, row, titled, started, editsOfOld, admitted };
}

describe("an old waiting-messages card at run start (#1432)", () => {
  it("is replaced by a silent Started card, without delaying the run", async () => {
    const f = await oldWaitingCard();
    // Discord sits on an edit to the old card.
    const edit = f.h.output.editPanel.getMockImplementation()!;
    f.h.output.editPanel.mockImplementation(async (ref: any, panel: any) =>
      ref.id === f.old ? new Promise<void>(() => {}) : edit(ref, panel));
    f.h.active.resolve();
    await f.admitted();
    await (f.h.host as any).settleTrackedContinuations();

    expect(f.editsOfOld()).toEqual([]);
    expect(f.started()).toHaveLength(1);
    expect((f.started()[0] as any[])[2]).toEqual(
      { nonce: deliveryNonce(`moved-${f.old}`), enforceNonce: true, silent: true });
    await vi.waitFor(() => expect(f.h.panels.has(f.old)).toBe(false));
    expect(f.titled("▶️ Started")).toHaveLength(1);
  });

  /** Hold the Started post open. */
  async function whileStartedPosts() {
    const f = await oldWaitingCard();
    const posting = deferred(), release = deferred();
    let fail = false;
    const send = f.h.output.sendPanel.getMockImplementation()!;
    f.h.output.sendPanel.mockImplementation(async (target: any, panel: any, delivery?: any) => {
      if (panel.title === "▶️ Started") {
        posting.resolve(); await release.promise;
        if (fail) throw new Error("post failed");
      }
      return send(target, panel, delivery);
    });
    f.h.active.resolve();
    await posting.promise;
    const finish = async (pressed: Promise<unknown>, postFails = false) => {
      fail = postFails;
      release.resolve();
      await pressed;
      await (f.h.host as any).settleTrackedContinuations();
    };
    return { ...f, finish };
  }

  it.each([["Cancel", "🚫 Cancelled", false], ["Interrupt", "Interrupted", false], ["Cancel", "🚫 Cancelled", true]] as const)(
    "keeps what %s wrote when pressed while Started posts (%s, post fails: %s)", async (action, title, postFails) => {
      const f = await whileStartedPosts();
      const pressed = f.h.click(f.h.batchCard(), action);
      await vi.waitFor(() => expect(f.row()).toBeNull());
      await f.finish(pressed, postFails);

      await vi.waitFor(() => expect(f.h.panels.get(f.old)?.panel.title).toContain(title));
      expect(f.titled("▶️ Started")).toEqual([]);
    });

  it("sends later changes to the new card, with working buttons", async () => {
    const f = await oldWaitingCard();
    // The host drops between the start and the hand-over.
    f.h.output.getThreadLiveState.mockImplementation(async () => {
      f.h.setReady(false);
      return { locked: false, archived: false };
    });
    f.h.active.resolve();
    await vi.waitFor(() => expect(f.started()).toHaveLength(1));
    await vi.waitFor(() => expect(f.h.batchCard().panel.title).toContain("Waiting"));

    expect(f.h.batchCard().messageId).not.toBe(f.old);
    expect([...f.h.panels.keys()]).not.toContain(f.old);
    await f.h.click(f.h.batchCard(), "Cancel");
    expect(f.row()).toBeNull();
  });

  it("leaves one card when a new message moves it while Started posts", async () => {
    const f = await oldWaitingCard();
    const posting = deferred(), release = deferred();
    const send = f.h.output.sendPanel.getMockImplementation()!;
    f.h.output.sendPanel.mockImplementation(async (target: any, panel: any) => {
      if (panel.title === "▶️ Started") { posting.resolve(); await release.promise; }
      return send(target, panel);
    });
    f.h.active.resolve();
    await posting.promise;
    await f.h.message("second", "SECOND");
    release.resolve();
    await f.h.moved();
    await f.admitted();

    // Besides the finished reply's card ("Done"), only one card is left.
    await vi.waitFor(() => expect([...f.h.panels.values()].map(card => card.panel.title)
      .filter(title => title !== "Done")).toEqual(["▶️ Started"]));
    expect(f.h.panels.has(f.old)).toBe(false);
  });

  it("is edited as before when the new card cannot be posted", async () => {
    const f = await oldWaitingCard();
    f.h.output.sendPanel.mockImplementationOnce(async () => { throw new Error("post failed"); });
    f.h.active.resolve();
    await f.admitted();

    await vi.waitFor(() => expect(f.h.panels.get(f.old)?.panel.title).toBe("▶️ Started"));
    expect(f.h.output.deleteMessage).not.toHaveBeenCalled();
  });
});

it("posts a silent panel without a notification or a ping (#1432)", async () => {
  const logger: any = { child: () => logger, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const adapter = new DiscordAdapter({ config: {} as never, logger, slashHandler: vi.fn() });
  const send = vi.fn(async (_options: any) => ({ id: "new" }));
  Object.defineProperty(adapter, "fetchSendableChannel", { value: async () => ({ send }) });
  await adapter.sendPanel({ platform: "discord", id: "lead" }, { title: "Card", color: 0, fields: [] },
    { nonce: "n", enforceNonce: true, silent: true });
  expect(send.mock.calls[0]![0]).toMatchObject({ nonce: "n", enforceNonce: true,
    flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } });
});
