import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { userQueueFixture } from "./helpers/user-message-queue.js";

const all: Awaited<ReturnType<typeof userQueueFixture>>[] = [];
afterEach(async () => { for (const h of all.splice(0).reverse()) await h.close(); vi.restoreAllMocks(); });
async function fixture(platform: string) {
  const h = await userQueueFixture(platform); all.push(h); h.installComponents(); return h;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const wait = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 10 });
const REPORTS = ["REPORT_1", "REPORT_2", "REPORT_3"];

/** Enqueue through the real ingress and let the real watcher claim; nothing is awaited here. */
async function dispatch(h: Fixture, id: string, prompt: string, second: number) {
  await enqueueDispatchSpec(h.dir, { id, target: h.channel.id, targetPlatform: h.channel.platform, prompt,
    session: "live", kind: "report_back", createdUtc: `2026-01-01T00:00:0${second}.000Z` }, h.store.turnAttempts);
}
async function reportsWaiting(h: Fixture, already = 0) {
  for (const [i, name] of REPORTS.entries()) await dispatch(h, name, name, i + 1);
  void h.watcher.tick();
  const target = (h.host as any).queueChannelRef(h.channel.id, h.channel.platform);
  await wait(() => expect(h.watcher.inFlightIdsForTarget(target)).toHaveLength(3 + already));
}
/** A typed turn is running, and the first report is already in line behind it. */
async function typedTurnWithReports(h: Fixture) {
  await h.message("active", "ACTIVE"); await h.began.promise;
  await reportsWaiting(h);
  await wait(() => expect((h.host as any).inspectChannelQueue(h.channel.id).queued).toBe(2));
}
const ran = (h: Fixture) => h.prompts.map(text => [...REPORTS, "REPLACEMENT", "SECOND", "ACTIVE"].find(name => text.includes(name)));
const state = (h: Fixture) => REPORTS.map(id => h.store.turnAttempts.get(id)?.state);
async function allRanAfter(h: Fixture, before: string[]) {
  await wait(() => expect(state(h)).toEqual(["completed", "completed", "completed"]));
  expect(ran(h)).toEqual([...before, ...REPORTS]);
  expect(h.maxConcurrent()).toBe(1);
}

describe.each(["discord", "google-chat"])("%s interrupt leaves waiting reports in line", platform => {
  it("when a typed message interrupts a typed turn", async () => {
    const h = await fixture(platform);
    await typedTurnWithReports(h);
    await h.message("next", "REPLACEMENT");
    await allRanAfter(h, ["ACTIVE", "REPLACEMENT"]);
  });

  it("when a typed message interrupts a dispatch turn", async () => {
    const h = await fixture(platform);
    await dispatch(h, "running", "ACTIVE", 0);
    void h.watcher.tick(); await h.began.promise;
    await reportsWaiting(h, 1);
    await h.message("next", "REPLACEMENT");
    await allRanAfter(h, ["ACTIVE", "REPLACEMENT"]);
    expect(h.store.turnAttempts.get("running")?.state).toBe("cancelled");
  });

  it("when /interrupt replaces a typed turn", async () => {
    const h = await fixture(platform);
    await typedTurnWithReports(h);
    await h.command("i", "interrupt", "REPLACEMENT");
    await allRanAfter(h, ["ACTIVE", "REPLACEMENT"]);
  });

  it("when the Interrupt button runs the waiting messages", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    await typedTurnWithReports(h);
    await h.message("next", "REPLACEMENT");
    await wait(() => expect(h.store.getParkedByChannel(platform, h.channel.id)).not.toBeNull());
    await h.click(h.batchCard(), "Interrupt");
    await allRanAfter(h, ["ACTIVE", "REPLACEMENT"]);
  });

  it("and one that arrives while the running turn is still being aborted", async () => {
    const h = await fixture(platform);
    await h.message("active", "ACTIVE"); await h.began.promise;
    const abort = h.router.abortTurn.getMockImplementation()!;
    h.router.abortTurn.mockImplementationOnce(async (...args: Parameters<typeof abort>) => {
      await dispatch(h, "REPORT_1", "REPORT_1", 1);
      void h.watcher.tick();
      await wait(() => expect(h.store.turnAttempts.get("REPORT_1")).toBeDefined());
      // Long enough for the report to reach the thread's queue, if nothing held it back.
      await new Promise(resolve => setTimeout(resolve, 100));
      return abort(...args);
    });
    await h.message("next", "REPLACEMENT");
    await wait(() => expect(h.store.turnAttempts.get("REPORT_1")?.state).toBe("completed"));
    expect(ran(h)).toEqual(["ACTIVE", "REPLACEMENT", "REPORT_1"]);
  });

  it("and leaves a compaction running beside the turn to finish once", async () => {
    const h = await fixture(platform);
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const compact = vi.fn(async () => { await held; return { output: "done", stopReason: "compacted" }; });
    (h.host as any).dispatchCompact = compact;
    await h.message("active", "ACTIVE"); await h.began.promise;
    await enqueueDispatchSpec(h.dir, { id: "compaction", target: h.channel.id, targetPlatform: h.channel.platform,
      prompt: "", session: "live", kind: "compact", createdUtc: "2026-01-01T00:00:01.000Z" }, h.store.turnAttempts);
    void h.watcher.tick();
    await wait(() => expect(compact).toHaveBeenCalledOnce());
    await h.message("next", "REPLACEMENT");
    await wait(() => expect(h.prompts).toHaveLength(2));
    await h.watcher.tick();
    finish();
    await wait(() => expect(h.store.turnAttempts.get("compaction")?.state).toBe("completed"));
    expect(compact).toHaveBeenCalledOnce();
  });

  it("and runs a second interrupting message before them too", async () => {
    const h = await fixture(platform);
    await typedTurnWithReports(h);
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const prompt = h.runtime.prompt.getMockImplementation()!;
    let aborted = false;
    h.runtime.prompt.mockImplementation(async (text: string) => {
      if (!text.includes("REPLACEMENT") || aborted) return prompt(text);
      h.prompts.push(text);
      await held;
      return { stopReason: "cancelled", cancelled: true };
    });
    await h.message("next", "REPLACEMENT");
    await wait(() => expect(ran(h)).toEqual(["ACTIVE", "REPLACEMENT"]));
    // This stand-in prompt does not mark the fixture's session busy.
    const busy = h.router.isBusy;
    h.router.isBusy = () => true;
    h.router.abortTurn.mockImplementationOnce(async () => { aborted = true; finish(); return "cancelled"; });
    await h.message("again", "SECOND");
    h.router.isBusy = busy;
    await allRanAfter(h, ["ACTIVE", "REPLACEMENT", "SECOND"]);
  });

  it("but /seam cancel still cancels them", async () => {
    const h = await fixture(platform);
    await typedTurnWithReports(h);
    await h.host.cancelChannel(h.channel);
    await wait(() => expect(state(h)).toEqual(["cancelled", "cancelled", "cancelled"]));
    h.active.resolve(); await h.activeEnded.promise;
    await h.watcher.tick();
    expect(ran(h)).toEqual(["ACTIVE"]);
  });
});
