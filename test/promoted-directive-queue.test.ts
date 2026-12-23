import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueueDispatchSpec, type DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { DispatchSuspendedError } from "../packages/core/src/core/dispatch/attempt-store.js";
import { deferred, userQueueFixture } from "./helpers/user-message-queue.js";

// #1347: a next-turn directive runs inside a report-back's queue position. That
// position must stay held until the report-back's own prompt has finished.

type Mode = "queue" | "interrupt";
type Fixture = Awaited<ReturnType<typeof fixture>>;

const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    f.blocker.resolve();
    f.gap.resolve();
    for (const running of Object.values(f.held)) running.resolve();
    await f.h.close();
  }
});

async function fixture(mode: Mode, directiveResults: Record<string, { cancelled?: boolean; error?: string }> = {}) {
  const h = await userQueueFixture("discord", false,
    { config: { SEAM_MIDTURN_REPLY_MODE: mode === "queue" ? "queue" : "abort" } });
  const host = h.host as any;
  const events: string[] = [];
  const blocker = deferred(), gap = deferred();
  const held: Record<string, ReturnType<typeof deferred>> = {};

  // Dispatched turns: only provider execution and rendering are synthetic.
  host.postDispatchStartIndicator = async () => undefined;
  host.postDispatchOutput = async () => {};
  host.injectTurn = async (_record: unknown, prompt: string, opts: any) => {
    // A queued batch reaches this stub too, as a "parked" dispatch.
    const name = /URGENT_\w+/.exec(prompt)?.[0] ?? (prompt.includes("WAITING") ? "waiting" : "report");
    opts.onSession?.("same-acp");
    opts.lifecycle?.beforePrompt?.();
    events.push(`start:${name}`);
    await held[name]?.promise;
    events.push(`end:${name}`);
    const outcome = { text: `DONE_${name}`, stopReason: "end_turn", ...directiveResults[name] };
    opts.lifecycle?.onOutcome?.(outcome);
    return outcome;
  };

  // Hold the report-back after its directives and before its own prompt.
  const waitForTurnHost = host.waitForTurnHost.bind(host);
  host.waitForTurnHost = async (id: string, ...rest: unknown[]) => {
    await waitForTurnHost(id, ...rest);
    if (id !== "report") return;
    events.push("report:between");
    await gap.promise;
  };

  // A person's message and a scheduled prompt both reach the fake runtime.
  const prompt = h.runtime.prompt.getMockImplementation()!;
  h.runtime.prompt.mockImplementation(async (text: string) => {
    events.push("start:waiting");
    try { return await prompt(text); }
    finally { events.push("end:waiting"); }
  });

  const result = { h, host, events, blocker, gap, held };
  fixtures.push(result);
  return result;
}

const queued = (f: Fixture): number | undefined => f.host.channelQueueMeta.get(f.h.channel.id)?.queued;
const turns = (f: Fixture): string[] => f.events.filter(event => /^(start|end):/.test(event));

function enqueue(f: Fixture, id: string, prompt: string, second: number, extra: Partial<DispatchSpec> = {}) {
  return enqueueDispatchSpec(f.h.dir, { id, target: f.h.channel.id, prompt, session: "live", kind: "handoff",
    createdUtc: `2026-01-01T00:00:0${second}.000Z`, ...extra }, f.h.store.turnAttempts);
}

/** Another turn holds the thread while the report-back queues behind it. */
async function reportBehindBlocker(f: Fixture) {
  const blocked = f.host.queueOnChannel(f.h.channel.id, () => f.blocker.promise) as Promise<void>;
  await enqueue(f, "report", "JOB_report", 0, { kind: "report_back" });
  const tick = f.h.watcher.tick();
  await vi.waitFor(() => expect(queued(f)).toBe(2));
  return [blocked, tick];
}

async function directive(f: Fixture, id: string, label: string, second: number, extra: Partial<DispatchSpec> = {}) {
  await enqueue(f, id, label, second, { interrupt: { fresh: false }, ...extra });
  const tick = f.h.watcher.tick();
  await vi.waitFor(() => expect(f.h.watcher.inFlightIdsForTarget(f.h.channel.id)).toContain(id));
  return { tick };
}

async function scheduledPrompt(f: Fixture) {
  const now = new Date().toISOString();
  f.h.store.upsertScheduled({ id: "waiting-schedule", platform: "discord", channelRef: f.h.channel.id,
    parentRef: f.h.channel.parentId!, name: "Waiting schedule", promptText: "WAITING", cron: "* * * * *",
    timezone: "UTC", model: null, cwd: null, targetChannel: null, outputType: "messages", sessionMode: "live",
    catchupSeconds: 0, enabled: true, legacyAttachmentCount: 0, createdBy: "42", createdUtc: now, updatedUtc: now,
    lastRunUtc: null, lastStatus: null, nextRunUtc: null, pinnedSessionId: null });
  const run = f.h.host.runScheduledPrompt("waiting-schedule");
  await vi.waitFor(() => expect(queued(f)).toBe(3));
  return { run };
}

async function personMessage(f: Fixture, mode: Mode) {
  await f.h.message("waiting-message", "WAITING");
  // Queue mode keeps it as a waiting batch; abort mode queues it on the thread.
  if (mode === "queue") expect(f.h.store.getParkedByChannel("discord", f.h.channel.id)?.prompt).toBe("WAITING");
  else await vi.waitFor(() => expect(queued(f)).toBe(3));
  return { run: Promise.resolve() };
}

/** Let the report-back take the thread, then finish it. */
async function runToGapAndFinish(f: Fixture, personFirst = false) {
  f.blocker.resolve();
  await finishFromGap(f, personFirst);
}

/** Hold the report-back's gap open long enough for anything else to start. */
async function finishFromGap(f: Fixture, personFirst = false) {
  await vi.waitFor(() => expect(f.events).toContain("report:between"));
  await new Promise(resolve => setTimeout(resolve, 500));
  // A queued or interrupting message has already had its turn here (#1387, #1388).
  expect(f.events.includes("start:waiting")).toBe(personFirst);
  f.gap.resolve();
  await vi.waitFor(() => expect(f.events).toContain("end:waiting"), { timeout: 5_000 });
}

describe("a directive ahead of a report-back (#1347)", () => {
  it.each([
    { waiting: "scheduled prompt", mode: "queue" as const },
    { waiting: "scheduled prompt", mode: "interrupt" as const },
    { waiting: "person's message", mode: "queue" as const },
    { waiting: "person's message", mode: "interrupt" as const },
  ])("runs one turn at a time with a $waiting waiting ($mode mode)", async ({ waiting, mode }) => {
    const f = await fixture(mode);
    const held = await reportBehindBlocker(f);
    const next = waiting === "scheduled prompt" ? await scheduledPrompt(f) : await personMessage(f, mode);
    const urgent = await directive(f, "urgent", "URGENT_one", 1);

    const personFirst = waiting === "person's message" && mode === "queue";
    await runToGapAndFinish(f, personFirst);
    await Promise.all([...held, urgent.tick, next.run]);
    await f.h.watcher.drain();

    const behind = ["start:URGENT_one", "end:URGENT_one", "start:report", "end:report"];
    const message = ["start:waiting", "end:waiting"];
    expect(turns(f)).toEqual(personFirst ? [...message, ...behind] : [...behind, ...message]);
    const completed = await vi.waitFor(() => {
      const rows = f.h.store.turnAttempts.list("completed");
      expect(rows).toHaveLength(3);
      return rows;
    });
    expect(completed.map(row => row.outcome?.error)).toEqual([undefined, undefined, undefined]);
    expect(f.h.router.abortTurn).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.host.channelQueues.has(f.h.channel.id)).toBe(false));
  }, 15_000);

  it("keeps the position through a cancelled and a failed directive, then frees the thread", async () => {
    const f = await fixture("interrupt", { URGENT_one: { cancelled: true }, URGENT_two: { error: "provider said no" } });
    const held = await reportBehindBlocker(f);
    const next = await personMessage(f, "interrupt");
    const first = await directive(f, "urgent-one", "URGENT_one", 1);
    const second = await directive(f, "urgent-two", "URGENT_two", 2);

    await runToGapAndFinish(f);
    await Promise.all([...held, first.tick, second.tick, next.run]);
    await f.h.watcher.drain();

    expect(turns(f)).toEqual([
      "start:URGENT_one", "end:URGENT_one", "start:URGENT_two", "end:URGENT_two",
      "start:report", "end:report", "start:waiting", "end:waiting",
    ]);
    expect(f.h.store.turnAttempts.get("report")?.outcome?.error).toBeUndefined();
    expect(f.h.store.turnAttempts.get("urgent-two")?.outcome?.error).toBe("provider said no");
    await vi.waitFor(() => expect(f.host.channelQueues.has(f.h.channel.id)).toBe(false));
  }, 15_000);

  it("cancels a running directive for a new message, then runs the message and the report-back", async () => {
    const results: Record<string, { cancelled?: boolean }> = {};
    const f = await fixture("interrupt", results);
    const running = f.held.URGENT_one = deferred();
    const held = await reportBehindBlocker(f);
    const urgent = await directive(f, "urgent", "URGENT_one", 1);
    f.blocker.resolve();
    await vi.waitFor(() => expect(f.events).toContain("start:URGENT_one"));

    // The directive is on the runtime, so the message aborts it.
    const busy = vi.spyOn(f.h.router, "isBusy").mockReturnValue(true);
    vi.mocked(f.h.router.abortTurn).mockImplementation(async () => {
      busy.mockRestore();
      results.URGENT_one = { cancelled: true };
      running.resolve();
      return "cancelled";
    });
    await f.h.message("waiting-message", "WAITING");

    await finishFromGap(f, true);
    await Promise.all([...held, urgent.tick]);
    await f.h.watcher.drain();

    expect(turns(f)).toEqual([
      "start:URGENT_one", "end:URGENT_one", "start:waiting", "end:waiting", "start:report", "end:report",
    ]);
    expect(f.h.router.abortTurn).toHaveBeenCalledOnce();
    expect(f.h.store.turnAttempts.get("urgent")?.state).toBe("cancelled");
    await vi.waitFor(() => expect(f.h.store.turnAttempts.get("report")?.state).toBe("completed"));
    expect(f.h.store.turnAttempts.get("report")?.outcome?.error).toBeUndefined();
    await vi.waitFor(() => expect(f.host.channelQueues.has(f.h.channel.id)).toBe(false));
  }, 15_000);

  // The tick has already queued its own copy of the job behind the report.
  it.each(["handoff", "parked"] as const)("does not start a retained %s job again", async kind => {
    const f = await fixture("queue");
    const inject = f.host.injectTurn;
    let starts = 0;
    f.host.injectTurn = async (record: unknown, prompt: string, opts: unknown) => {
      if (!prompt.includes("URGENT_one")) return inject(record, prompt, opts);
      starts++;
      throw DispatchSuspendedError.defect("urgent", "the agent did not start");
    };
    const held = await reportBehindBlocker(f);
    const urgent = await directive(f, "urgent", "URGENT_one", 1, { kind });

    f.gap.resolve();
    f.blocker.resolve();
    await Promise.all([...held, urgent.tick]);
    await f.h.watcher.drain();

    expect(starts).toBe(1);
    expect(f.h.store.turnAttempts.get("urgent")?.state).toBe("suspended");
    await vi.waitFor(() => expect(f.h.store.turnAttempts.get("report")?.state).toBe("completed"));
  }, 15_000);

  // #1351: a refused row stays pending, and the promotion picked it again until the process exited.
  it.each([
    { behind: "nothing", ids: ["urgent-one"] },
    { behind: "a second directive", ids: ["urgent-one", "urgent-two"] },
  ])("stops at the restart cutoff with $behind behind the running directive", async ({ ids }) => {
    const f = await fixture("interrupt");
    const running = f.held.URGENT_one = deferred();
    f.gap.resolve();

    const attempted: string[] = [];
    const dispatch = f.host.dispatchInjectTurn.bind(f.host);
    f.host.dispatchInjectTurn = async (spec: DispatchSpec, ...rest: unknown[]) => {
      attempted.push(spec.id);
      // Ends the endless picking of the old code, so this fails instead of hanging.
      if (attempted.filter(id => id === "urgent-two").length > 5) f.h.store.turnAttempts.cancel("urgent-two");
      return dispatch(spec, ...rest);
    };

    const held = await reportBehindBlocker(f);
    const ticks = [];
    for (const [index, id] of ids.entries()) {
      ticks.push((await directive(f, id, index ? "URGENT_two" : "URGENT_one", index + 1)).tick);
    }
    f.blocker.resolve();
    await vi.waitFor(() => expect(f.events).toContain("start:URGENT_one"));

    // Shutdown order: intake closes, then the cutoff. The running directive's outcome is then refused.
    f.h.watcher.stop();
    f.host.suspendForRestart();
    running.resolve();
    await Promise.all([...held, ...ticks]);
    await f.h.watcher.drain();

    // Only the second directive's own tick tries it.
    expect(attempted.filter(id => id === "urgent-two")).toHaveLength(ids.length - 1);
    expect(turns(f)).toEqual(["start:URGENT_one", "end:URGENT_one"]);
    expect(f.events).not.toContain("report:between");
    expect(f.h.store.turnAttempts.get("report")).toMatchObject({ state: "pending", generation: 0 });
    expect(f.h.store.turnAttempts.get("urgent-one")?.state).toBe("suspended");
    if (ids.length > 1) {
      expect(f.h.store.turnAttempts.get("urgent-two")).toMatchObject({ state: "pending", generation: 0 });
    }
  }, 15_000);
});
