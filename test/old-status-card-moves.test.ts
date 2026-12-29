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
import { DispatchStatusPanel } from "../packages/core/src/core/dispatch-status-panel.js";
import { TurnStatus } from "../packages/core/src/core/status-panel.js";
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
  const logs: any[] = [];
  const logger = pino({ level: "info" }, { write: line => { logs.push(JSON.parse(line)); } }) as any;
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
  return { logs, store, runtime, adapter, discord, hold, boot, queueWithCard, run, card, settle, editsOf, spec };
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

    // The old card also says Waiting until the move finishes.
    await vi.waitFor(() => expect(f.h.batchCard().messageId).not.toBe(f.old));
    await vi.waitFor(() => expect([...f.h.panels.keys()]).not.toContain(f.old));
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

/** Three reports waiting on cards posted `age` ago, delivered in one turn. */
async function groupTurn(age: number, outcome: { stopReason?: string; fail?: boolean; refuseDelete?: number } = {}) {
  const h = setup();
  const { orch, watcher } = await h.boot();
  if (outcome.refuseDelete) h.adapter.deleteMessage.mockRejectedValue(refused(outcome.refuseDelete));
  if (outcome.stopReason || outcome.fail) h.runtime.prompt.mockImplementationOnce(async () => {
    if (outcome.fail) throw new Error("provider refused");
    return { stopReason: outcome.stopReason! };
  });
  const spec = (n: number): DispatchSpec => ({ id: `rb-${n}`, target: "lead", session: "live", kind: "report_back",
    correlationId: `c${n}`, stream: false, prompt: `result ${n}`, createdUtc: new Date(n * 1000).toISOString() });
  for (const n of [1, 2, 3]) {
    h.store.recordDelegation({ id: `rb-${n}`, kind: "report_back", sourceRef: null, targetRef: "lead", worker: null,
      promptPreview: "", correlationId: `c${n}`, status: "dispatched" });
    h.store.turnAttempts.admit(spec(n));
  }
  h.discord.age = age;
  for (const n of [1, 2, 3]) await orch.observeQueuedDispatch(spec(n));
  h.discord.age = 0;
  const posted = [1, 2, 3].map(n => h.store.turnAttempts.get(`rb-${n}`)!.statusCard!.messageId);
  await h.run(watcher);
  await h.settle(orch);
  const card = (n: number) => h.store.turnAttempts.get(`rb-${n}`)!.statusCard;
  const shown = () => [...h.discord.cards.values()];
  const actions = (id: string) => h.editsOf(id).map(([, panel]: any[]) => panel.status?.action);
  return { h, orch, watcher, posted, card, shown, actions };
}

describe("batched report-back cards (#1432)", () => {
  it("removes an old member card once its report was delivered, and counts them on the turn's card", async () => {
    const f = await groupTurn(2 * HOURS);

    expect(f.shown()).toEqual([expect.stringContaining("Done")]);
    expect(f.actions(f.h.card())).toContain("Delivered 3 reports");
    for (const id of f.posted.slice(1)) expect(f.h.editsOf(id)).toEqual([]);
    expect([f.card(2), f.card(3)]).toEqual([null, null]);
    expect(f.h.store.turnAttempts.listUnpaintedCards()).toEqual([]);
  });

  it("keeps a young member card, painted once", async () => {
    const f = await groupTurn(HOURS / 2);

    expect(f.h.adapter.deleteMessage).not.toHaveBeenCalled();
    for (const id of f.posted.slice(1)) {
      expect(f.actions(id)).toEqual(["Delivered in one turn with other reports"]);
    }
  });

  it.each([["failed", { fail: true }], ["was cut off", { stopReason: "cancelled" }]] as const)(
    "keeps old member cards when the group turn %s", async (_name, outcome) => {
      const f = await groupTurn(2 * HOURS, outcome);

      expect(f.h.adapter.deleteMessage).not.toHaveBeenCalledWith(expect.objectContaining({ id: f.posted[1] }));
      expect(f.shown()).toHaveLength(3);
      expect([f.card(2), f.card(3)].map(c => c?.messageId)).toEqual(f.posted.slice(1));
    });

  it("edits the card instead when Discord refuses the delete", async () => {
    const f = await groupTurn(2 * HOURS, { refuseDelete: 50013 });

    for (const id of f.posted.slice(1)) {
      expect(f.actions(id)).toEqual(["Delivered in one turn with other reports"]);
    }
  });
});

describe("a finished card is not repainted for its clock (#1432)", () => {
  it("after a typed turn, only a real change edits it", async () => {
    const h = await userQueueFixture("discord"); cleanups.push(() => h.close());
    let feed!: (event: any) => Promise<void>;
    const attach = h.runtime.onEvent.bind(h.runtime);
    h.runtime.onEvent = handler => { feed = handler; attach(handler); };
    await h.message("one", "ONE");
    await vi.waitFor(() => expect([...h.panels.values()].map(card => card.panel.title)).toContain("Done"));
    await (h.host as any).settleTrackedContinuations();
    const before = h.output.editPanel.mock.calls.length;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let n = 0; n < 5; n++) {
        vi.setSystemTime(Date.now() + 30_000);
        await feed({ kind: "usage-update", used: 10, size: 100 });
        await new Promise(resolve => setImmediate(resolve));
      }
    } finally { vi.useRealTimers(); }

    // One edit for the new context figure.
    expect(h.output.editPanel.mock.calls.length - before).toBe(1);
  });

  it("when a dispatch panel reads Done from its attempt and keeps ticking", async () => {
    vi.useFakeTimers();
    try {
      let done = false;
      const edit = vi.fn(async (_ref: string, _panel: unknown) => true);
      const panel = new DispatchStatusPanel(discordRenderer, new TurnStatus({ model: "m", repoDisplay: "/r" }),
        { post: async () => "card", edit }, { heartbeatMs: 1_000, debounceMs: 0,
          observe: status => { if (done) status.setState("Done"); } });
      await panel.start("card");
      done = true;
      await vi.advanceTimersByTimeAsync(1_000);
      const painted = edit.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(edit.mock.calls.length).toBe(painted);
      panel.stop();
    } finally { vi.useRealTimers(); }
  });
});

const within = (ms: number, work: Promise<unknown>) => Promise.race([work.then(() => "finished"),
  new Promise<string>(resolve => setTimeout(() => resolve("still waiting"), ms))]);

/** Hold the edit that shows the final state. */
function holdFinalEdit(h: ReturnType<typeof setup>) {
  let release!: () => void, fail!: (error: Error) => void;
  const held = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
  const edit = h.adapter.editPanel.getMockImplementation()!;
  h.adapter.editPanel.mockImplementation(async (ref, panel: any) => {
    if (panel.status?.state === "Done") await held;
    await edit(ref, panel);
  });
  return { release, fail };
}

describe("the final card edit (#1432)", () => {
  it("is not waited for by the run, still holds shutdown, and logs why it failed", async () => {
    const h = setup();
    const { orch, watcher } = await h.boot();
    await h.queueWithCard(orch, 0);
    const final = holdFinalEdit(h);

    expect(await within(3_000, h.run(watcher))).toBe("finished");
    expect(h.store.turnAttempts.get(h.spec.id)?.state).toBe("completed");
    const drained = h.settle(orch);
    expect(await within(100, drained)).toBe("still waiting");
    final.fail(new Error("Discord said no"));
    await drained;
    expect(h.logs.find(line => line.msg === "dispatch: status panel edit failed")?.err.message).toBe("Discord said no");
  }, 15_000);

  it("is still waited for by the self-canary, which reports it", async () => {
    const h = setup();
    const { orch } = await h.boot();
    const final = holdFinalEdit(h);
    const canary = orch.dispatchCanaryTurn({ ...h.spec, id: "canary", kind: "handoff", correlationId: "canary" });

    expect(await within(300, canary)).toBe("still waiting");
    final.release();
    expect((await canary).statusCardDone).toBe(true);
  });
});
