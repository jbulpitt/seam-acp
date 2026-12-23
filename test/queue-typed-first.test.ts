import { afterEach, describe, expect, it, vi } from "vitest";
import { userQueueFixture } from "./helpers/user-message-queue.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";

type Fixture = Awaited<ReturnType<typeof userQueueFixture>>;
const fixtures: Fixture[] = [];
afterEach(async () => { for (const h of fixtures.splice(0).reverse()) await h.close(); vi.restoreAllMocks(); });
async function fixture(platform: string, options?: Parameters<typeof userQueueFixture>[2]) {
  const h = await userQueueFixture(platform, false, options); fixtures.push(h); return h;
}
const wait = (check: () => void) => vi.waitFor(check, { timeout: 2000, interval: 10 });

/** A waiting dispatch for the fixture's thread; `n` also orders it. */
function job(h: Fixture, n: number, over: Partial<DispatchSpec> = {}): DispatchSpec {
  const spec: DispatchSpec = { id: `job-${n}`, target: h.channel.id, targetPlatform: h.channel.platform,
    session: "live", kind: "report_back", correlationId: `c${n}`, stream: false, prompt: `REPORT_${n}`,
    createdUtc: new Date(n * 1000).toISOString(), ...over };
  h.store.turnAttempts.admit(spec);
  return spec;
}
const directive = (h: Fixture, n: number) =>
  job(h, n, { kind: "handoff", interrupt: { fresh: false }, prompt: "DIRECTIVE" });
/** What each prompt carried, one entry per turn. */
const turns = (h: Fixture) => h.prompts.map(p => (p.match(/REPORT_\d|TYPED_\w+|DIRECTIVE/g) ?? ["resume"]).join("+"));
async function drain(h: Fixture) {
  for (let i = 0; i < 20; i++) {
    await h.watcher.tick(); await h.watcher.drain();
    if (!h.store.turnAttempts.list("pending").length && !h.store.getParkedByChannel(h.channel.platform, h.channel.id)) return;
  }
}
/** A report-back turn is running and more are waiting behind it. */
async function busyWithALine(h: Fixture) {
  await h.command("mode", "queue-mode", "on");
  job(h, 1, { prompt: "REPORT_1 ACTIVE" });
  const first = h.watcher.tick();
  await h.began.promise;
  job(h, 2); job(h, 3);
  const rest = h.watcher.tick();
  return async () => { h.active.resolve(); await Promise.all([first, rest]); await drain(h); };
}

describe.each(["discord", "google-chat"])("%s: a waiting message is the next turn (#1387)", platform => {
  it("goes ahead of the waiting reports, combined, without stopping the running turn", async () => {
    const h = await fixture(platform);
    const finish = await busyWithALine(h);
    await h.message("a", "TYPED_one");
    await h.command("q", "queue", "TYPED_two");
    await h.message("b", "TYPED_three");
    await finish();
    expect(turns(h)).toEqual(["REPORT_1", "TYPED_one+TYPED_two+TYPED_three", "REPORT_2+REPORT_3"]);
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    expect(h.maxConcurrent()).toBe(1);
  });

  it("does not split or cancel a running report group, and goes before the next one", async () => {
    const h = await fixture(platform);
    const finish = await busyWithALine(h);
    const prompt = h.runtime.prompt.getMockImplementation()!;
    h.runtime.prompt.mockImplementation(async text => {
      if (text.includes("REPORT_2")) {
        job(h, 4); job(h, 5);
        await h.message("a", "TYPED_one");
      }
      return prompt(text);
    });
    await finish();
    expect(turns(h)).toEqual(["REPORT_1", "REPORT_2+REPORT_3", "TYPED_one", "REPORT_4+REPORT_5"]);
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    for (const n of [2, 3]) expect(h.store.turnAttempts.get(`job-${n}`)?.state).toBe("completed");
  });

  it("also goes first when typed during the turn that just jumped the line", async () => {
    const h = await fixture(platform);
    const finish = await busyWithALine(h);
    await h.message("a", "TYPED_one");
    const prompt = h.runtime.prompt.getMockImplementation()!;
    h.runtime.prompt.mockImplementation(async text => {
      if (text.includes("TYPED_one")) await h.message("b", "TYPED_later");
      return prompt(text);
    });
    await finish();
    expect(turns(h)).toEqual(["REPORT_1", "TYPED_one", "TYPED_later", "REPORT_2+REPORT_3"]);
  });

  it("goes ahead of a waiting send(interrupt) directive", async () => {
    const h = await fixture(platform);
    const finish = await busyWithALine(h);
    directive(h, 4);
    await h.message("a", "TYPED_one");
    await finish();
    expect(turns(h)).toEqual(["REPORT_1", "TYPED_one", "DIRECTIVE", "REPORT_2+REPORT_3"]);
  });

  it("goes ahead of a directive that is already next in line for the thread", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    await h.message("a", "TYPED_first ACTIVE"); await h.began.promise;
    directive(h, 1);
    const line = h.watcher.tick();
    await wait(() => expect(h.host.inspectChannelQueue(h.channel.id).queued).toBe(2));
    await h.message("b", "TYPED_one");
    h.active.resolve(); await line; await drain(h);
    expect(turns(h)).toEqual(["TYPED_first", "TYPED_one", "DIRECTIVE"]);
  });

  it("/queue on an idle thread goes ahead of the line", async () => {
    const h = await fixture(platform);
    job(h, 1); job(h, 2);
    await h.command("q", "queue", "TYPED_one");
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(3));
    await drain(h);
    expect(turns(h)).toEqual(["TYPED_one", "REPORT_1+REPORT_2"]);
  });

  it("an ordinary message on an idle thread with a line runs first", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    job(h, 1); job(h, 2);
    await h.message("a", "TYPED_one");
    await wait(() => expect(h.prompts).toHaveLength(1));
    await drain(h);
    expect(turns(h)).toEqual(["TYPED_one", "REPORT_1+REPORT_2"]);
  });

  it("keeps its place across a restart", async () => {
    simulateRetiredOwnerProcess();
    const before = await fixture(platform);
    await busyWithALine(before);
    await before.message("a", "TYPED_one");
    before.host.suspendForRestart();
    await before.close(true);
    expect(turns(before)).toEqual(["REPORT_1"]);

    vi.restoreAllMocks();
    // Starting the watcher resumes the cut-off turn and runs the line.
    const after = await fixture(platform, { directory: before.dir });
    await drain(after);
    expect(turns(after)).toEqual(["resume", "TYPED_one", "REPORT_2+REPORT_3"]);
  });
});
