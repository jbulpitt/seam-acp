import { testSessionRouter } from "./helpers/session-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { createRuntimeDispatchWatcher, type DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { dispatchDirs, type DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { projectAttemptCard } from "../packages/core/src/core/attempt-card-projection.js";
import { REPLACED_BY_NEWER_MESSAGE_REASON } from "../packages/core/src/core/dispatch/attempt-store.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { attachLocalBridge } from "./local-bridge-fixture.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); vi.restoreAllMocks(); });

const report = (n: number, over: Partial<DispatchSpec> = {}): DispatchSpec => ({
  id: `rb-${n}`, target: "lead", session: "live", kind: "report_back", correlationId: `c${n}`, stream: false,
  prompt: `<seam-report-back correlation="c${n}" from-thread="w${n}">\nresult ${n}\n</seam-report-back>`,
  createdUtc: new Date(n * 1000).toISOString(), ...over,
});

function setup({ cards = false } = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "seam-1383-"));
  cleanups.push(() => rmSync(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(path.join(dataDir, "test.db"));
  cleanups.push(() => store.close());
  const record = { id: "discord:lead", platform: "discord", channelRef: "lead", parentRef: null,
    agentId: "codex", acpSessionId: "lead-acp", repoPath: "/synthetic", configJson: "{}",
    createdUtc: new Date().toISOString(), updatedUtc: new Date().toISOString() };
  store.upsert(record);
  const prompts: string[] = [];
  let gate: Promise<void> | undefined;
  /** The next prompt waits; the returned function lets it finish. */
  const hold = () => {
    let release!: () => void;
    gate = new Promise<void>(resolve => { release = resolve; });
    return release;
  };
  const runtime = {
    onEvent: vi.fn(), getSessionInfo: () => ({ sessionId: "lead-acp" }), idle: async () => {},
    prompt: vi.fn(async (text: string): Promise<{ stopReason: string }> => {
      prompts.push(text);
      const waiting = gate;
      gate = undefined;
      await waiting;
      return { stopReason: "end_turn" };
    }),
  };
  const router = testSessionRouter({
    listProfiles: () => [], describeConfig: () => ({ agent: { value: "codex" }, model: { value: "default" },
      location: { value: "local" }, cwd: { value: "/synthetic" }, effort: { value: null } }),
    ensureSessionRecord: () => record, getProfile: () => undefined, isBusy: () => false,
    getOrStartRuntime: vi.fn(async () => runtime),
  });
  /** What each status card last showed. `down` rejects edits, as a stopping controller loses them. */
  const discord = { down: false, shown: new Map<string, string>(), edits: 0, onEdit: () => {} };
  const adapter = {
    sendPanel: async (channel: unknown, panel: { title?: string }) => {
      const id = `panel-${discord.shown.size + 1}`;
      discord.shown.set(id, panel.title ?? "");
      return { channel, id };
    },
    sendMessage: async (channel: unknown) => ({ channel, id: "message" }),
    findMessageByNonce: async () => ({ status: "absent" as const }),
    editMessage: async () => {},
    editPanel: async (ref: { id: string }, panel: { title?: string }) => {
      if (discord.down) throw new Error("edit lost");
      discord.edits++;
      discord.shown.set(ref.id, panel.title ?? "");
      discord.onEdit();
    },
  };
  const config = { DATA_DIR: dataDir, REPOS_ROOT: "/synthetic", TURN_TIMEOUT_SECONDS: 60,
    SEAM_TURN_RESUME_ENABLED: true, DEFAULT_MODEL: "default", SEAM_DISPATCH_STATUS_PANEL: cards,
    SEAM_DISPATCH_OUTPUT_STYLE: "messages", REPO_EMOJIS: new Map(), bridgePresets: new Map(),
    channelPresets: new Map(), threadPresets: new Map() };
  const logger = pino({ level: "silent" }) as any;
  const makeOrch = () => attachLocalBridge(new Orchestrator({ logger, recoverySleep: async () => {},
    modelCatalog: fixtureModelCatalog([]), store, router: router as any, adapter: adapter as any,
    renderer: discordRenderer as any, config: config as any }), [], dataDir);
  /** One controller: a new one over the same database is a restart. */
  const boot = async (orch = makeOrch()) => {
    const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: store.turnAttempts, dataDir,
      logger, pollMs: 1_000_000, isCompleted: id => store.isDispatchCompleted(id) });
    orch.setDispatchWatcher(watcher);
    cleanups.push(() => watcher.stop());
    await watcher.start({ waitForInitialDispatches: false });
    // The boot pass is over, so what a test queues next waits for its own tick.
    await watcher.initialDispatchesSettled();
    return { orch, watcher };
  };
  const queue = (...specs: DispatchSpec[]) => {
    for (const spec of specs) {
      store.recordDelegation({ id: spec.id, kind: spec.kind!, sourceRef: null, targetRef: "lead", worker: null,
        promptPreview: "", correlationId: spec.correlationId!, status: "dispatched" });
      store.turnAttempts.admit(spec);
    }
  };
  /** Ticks until nothing is left waiting. */
  const drain = async (watcher: DispatchWatcher) => {
    for (let i = 0; i < 20; i++) {
      await watcher.tick();
      await watcher.drain();
      if (store.turnAttempts.list("pending").length === 0) return;
    }
  };
  const done = (n: number) => JSON.parse(readFileSync(
    path.join(dispatchDirs(dataDir).done, `rb-${n}.json`), "utf8"));
  const settled = (n: number) => ({ attempt: store.turnAttempts.get(`rb-${n}`)?.state,
    ledger: store.getDelegation(`rb-${n}`)?.status, done: done(n).status, correlation: done(n).correlationId });
  const ok = (n: number) => ({ attempt: "completed", ledger: "completed", done: "completed", correlation: `c${n}` });
  const reportsIn = (prompt: string) => [...prompt.matchAll(/correlation="(c\d+)"/g)].map(m => m[1]);
  return { store, runtime, router, prompts, hold, boot, makeOrch, queue, drain, done, settled, ok, reportsIn,
    discord };
}

describe("waiting report-backs share a turn (#1383)", () => {
  it("delivers what arrived during a turn together, oldest first, behind a typed message", async () => {
    const h = setup();
    const { orch, watcher } = await h.boot();
    const release = h.hold();
    h.queue(report(1));
    const first = watcher.tick();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    h.queue(report(4), report(2), report(3));
    const rest = watcher.tick();
    const typed = (orch as any).queueOnChannel("lead", async () => { h.prompts.push("typed"); });
    release();
    await Promise.all([first, rest, typed]);
    await watcher.drain();

    expect(h.prompts.map(p => p === "typed" ? p : h.reportsIn(p))).toEqual([["c1"], "typed", ["c2", "c3", "c4"]]);
    expect(h.prompts[2]).toContain("3 reports arrived");
    expect(h.prompts[2]).toContain('from-thread="w3">\nresult 3');
    for (const n of [1, 2, 3, 4]) expect(h.settled(n)).toEqual(h.ok(n));
    const member = h.store.turnAttempts.get("rb-3")!;
    expect(projectAttemptCard(member, member)).toEqual(
      { state: "Done", action: "Delivered in one turn with other reports" });
  });

  it("does not pull later reports ahead of what queued behind the report's place", async () => {
    const h = setup();
    const { orch, watcher } = await h.boot();
    const queueTurn = (name: string, task = async () => { h.prompts.push(name); }) =>
      (orch as any).queueOnChannel("lead", task) as Promise<void>;
    let release!: () => void;
    const running = queueTurn("typed", () => new Promise<void>(resolve => {
      release = () => { h.prompts.push("typed"); resolve(); };
    }));
    h.queue(report(1));
    const reports = watcher.tick();
    await vi.waitFor(() => expect((orch as any).channelQueueMeta.get((orch as any).queueChannelRef("lead")).queued).toBe(2));
    // A typed message, scheduled prompt or card click all take a place this way.
    const behind = queueTurn("typed 2");
    h.queue(report(2), report(3));
    release();
    await Promise.all([running, reports, behind]);
    await h.drain(watcher);

    expect(h.prompts.map(p => p.startsWith("typed") ? p : h.reportsIn(p)))
      .toEqual(["typed", ["c1"], "typed 2", ["c2", "c3"]]);
    for (const n of [1, 2, 3]) expect(h.settled(n)).toEqual(h.ok(n));
  });

  it("sends one waiting report exactly as before", async () => {
    const h = setup();
    const { watcher } = await h.boot();
    h.queue(report(1));
    await h.drain(watcher);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]!.endsWith(report(1).prompt)).toBe(true);
    expect(h.prompts[0]).not.toContain("reports arrived");
  });

  it("stops at a wake and at a report with other permissions", async () => {
    const h = setup();
    const { watcher } = await h.boot();
    h.queue(report(1), report(2, { kind: "wake", prompt: "wake up" }), report(3), report(4),
      report(5, { restricted: true }));
    await h.drain(watcher);
    expect(h.prompts.map(p => p.includes("wake up") ? "wake" : h.reportsIn(p)))
      .toEqual([["c1"], "wake", ["c3", "c4"], ["c5"]]);
  });

  it("leaves what is over the size cap for the next turn", async () => {
    const h = setup();
    const { watcher } = await h.boot();
    const big = (n: number) => report(n, { prompt: report(n).prompt + "x".repeat(19_000) });
    h.queue(big(1), big(2), big(3));
    await h.drain(watcher);
    expect(h.prompts.map(h.reportsIn)).toEqual([["c1", "c2"], ["c3"]]);
    for (const n of [1, 2, 3]) expect(h.settled(n)).toEqual(h.ok(n));
  });

  it("fails every report with the group turn's error and sends none again", async () => {
    const h = setup();
    const { watcher } = await h.boot();
    h.runtime.prompt.mockImplementationOnce(async text => { h.prompts.push(text); throw new Error("agent broke"); });
    h.queue(report(1), report(2), report(3));
    await h.drain(watcher);
    expect(h.prompts).toHaveLength(1);
    for (const n of [1, 2, 3]) {
      expect(h.done(n)).toMatchObject({ status: "failed", error: expect.stringContaining("agent broke") });
      expect(h.store.getDelegation(`rb-${n}`)?.status).toBe("failed");
    }
  });

  it("runs each report on its own turn when the group prompt was never sent", async () => {
    const h = setup();
    const { watcher } = await h.boot();
    h.runtime.onEvent.mockImplementationOnce(() => { throw new Error("failed before the prompt"); });
    h.queue(report(1), report(2), report(3));
    await h.drain(watcher);
    expect(h.done(1).status).toBe("failed");
    expect(h.prompts.map(h.reportsIn)).toEqual([["c2", "c3"]]);
    for (const n of [2, 3]) expect(h.settled(n)).toEqual(h.ok(n));
  });

  it("releases the others when the leading report is cancelled before it is sent", async () => {
    const h = setup();
    const { watcher } = await h.boot();
    h.queue(report(1), report(2), report(3));
    watcher.batchReportBacks(h.store.turnAttempts.get("rb-1")!.spec);
    h.store.turnAttempts.cancel("rb-1");
    await h.drain(watcher);
    expect(h.prompts.map(h.reportsIn)).toEqual([["c2", "c3"]]);
  });

  it.each([
    ["the leading report alone, as a typed interrupt does", false, [["c1", "c2", "c3"], ["c2", "c3"]]],
    ["the whole thread", true, [["c1", "c2", "c3"]]],
  ] as const)("cancelling %s during the group turn", async (_name, thread, expected) => {
    const h = setup();
    const { watcher } = await h.boot();
    const release = h.hold();
    h.queue(report(1), report(2), report(3));
    const running = watcher.tick();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    if (thread) await watcher.cancelRunning({ target: "lead" });
    else h.store.turnAttempts.cancel("rb-1", REPLACED_BY_NEWER_MESSAGE_REASON);
    release();
    await running;
    await h.drain(watcher);
    expect(h.prompts.map(h.reportsIn)).toEqual(expected);
    expect(["rb-2", "rb-3"].map(id => h.store.turnAttempts.get(id)?.state))
      .toEqual(thread ? ["cancelled", "cancelled"] : ["completed", "completed"]);
  });

  it("restart before the group turn: one turn, with every report", async () => {
    const h = setup();
    const before = await h.boot();
    h.queue(report(1), report(2), report(3));
    before.watcher.batchReportBacks(h.store.turnAttempts.get("rb-1")!.spec);
    before.watcher.stop();
    expect(h.store.turnAttempts.get("rb-1")?.spec.reportBatch).toEqual(["rb-2", "rb-3"]);
    expect(h.prompts).toHaveLength(0);
    const after = await h.boot();
    await h.drain(after.watcher);
    expect(h.prompts.map(h.reportsIn)).toEqual([["c1", "c2", "c3"]]);
    for (const n of [1, 2, 3]) expect(h.settled(n)).toEqual(h.ok(n));
  });

  it("restart during the group turn: the session continues and each report settles once", async () => {
    const h = setup();
    simulateRetiredOwnerProcess();
    const before = await h.boot();
    const release = h.hold();
    h.queue(report(1), report(2), report(3));
    const running = before.watcher.tick();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    before.orch.suspendForRestart();
    release();
    await running;
    before.watcher.stop();
    expect(["rb-1", "rb-2", "rb-3"].map(id => h.store.turnAttempts.get(id)?.state))
      .toEqual(["suspended", "pending", "pending"]);

    vi.restoreAllMocks();
    const after = await h.boot();
    await h.drain(after.watcher);
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]).not.toContain("result 2");
    for (const n of [1, 2, 3]) expect(h.settled(n)).toEqual(h.ok(n));
  });

  /** Three reports shared a turn, and every card edit from its end on was lost. */
  const loseCardEdits = async () => {
    const h = setup({ cards: true });
    const before = await h.boot();
    h.queue(report(1), report(2), report(3));
    for (const n of [1, 2, 3]) await before.orch.observeQueuedDispatch(report(n));
    const release = h.hold();
    const running = h.drain(before.watcher);
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    // Edits are lost from here: the controller is stopping as the turn ends.
    h.discord.down = true;
    release();
    await running;
    before.watcher.stop();
    await (before.orch as any).settleTrackedContinuations();
    for (const n of [1, 2, 3]) expect(h.settled(n)).toEqual(h.ok(n));
    expect([...h.discord.shown.values()].filter(title => title.includes("Done"))).toEqual([]);

    h.discord.down = false;
    return h;
  };

  it("boot repaints the cards whose last edit was lost, once", async () => {
    const h = await loseCardEdits();
    const after = await h.boot();
    await (after.orch as any).settleTrackedContinuations();
    expect([...h.discord.shown.values()]).toEqual(Array(3).fill(expect.stringContaining("Done")));
    expect(h.prompts).toHaveLength(1);

    after.watcher.stop();
    h.discord.edits = 0;
    const again = await h.boot();
    await (again.orch as any).settleTrackedContinuations();
    expect(h.discord.edits).toBe(0);
  });

  it("leaves the rest of the repaint to the next start once a restart begins", async () => {
    const h = await loseCardEdits();
    const orch = h.makeOrch();
    h.discord.onEdit = () => orch.stopIntake();
    h.discord.edits = 0;
    await h.boot(orch);
    await (orch as any).settleTrackedContinuations();
    expect(h.discord.edits).toBe(1);

    h.discord.onEdit = () => {};
    const next = await h.boot();
    await (next.orch as any).settleTrackedContinuations();
    expect([...h.discord.shown.values()]).toEqual(Array(3).fill(expect.stringContaining("Done")));
  });

  it("restart after the group turn but before the others settle: nothing is sent again", async () => {
    const h = setup();
    const orch = h.makeOrch();
    vi.spyOn(orch, "settleBatchedDispatch").mockImplementation(() => { throw new Error("process died here"); });
    const before = await h.boot(orch);
    h.queue(report(1), report(2), report(3));
    await before.watcher.tick();
    before.watcher.stop();
    expect(["rb-1", "rb-2", "rb-3"].map(id => h.store.turnAttempts.get(id)?.state))
      .toEqual(["completed", "pending", "pending"]);

    const after = await h.boot();
    await h.drain(after.watcher);
    expect(h.prompts).toHaveLength(1);
    for (const n of [1, 2, 3]) expect(h.settled(n)).toEqual(h.ok(n));
  });
});
