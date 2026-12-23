import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueueDispatchSpec, type DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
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

async function directive(f: Fixture, id: string, label: string, second: number) {
  await enqueue(f, id, label, second, { interrupt: { fresh: false } });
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
async function runToGapAndFinish(f: Fixture, batchWaiting = false) {
  f.blocker.resolve();
  await finishFromGap(f, batchWaiting);
}

/** Hold the report-back's gap open long enough for anything else to start. */
async function finishFromGap(f: Fixture, batchWaiting = false) {
  await vi.waitFor(() => expect(f.events).toContain("report:between"));
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(f.events).not.toContain("start:waiting");
  if (batchWaiting) expect(f.h.store.getParkedByChannel("discord", f.h.channel.id)?.prompt).toBe("WAITING");
  f.gap.resolve();
  if (batchWaiting) {
    // The freed thread turns the batch into a dispatch, and this watcher does not poll.
    await vi.waitFor(() =>
      expect(f.h.store.turnAttempts.list("pending").some(row => row.spec.kind === "parked")).toBe(true));
    await f.h.watcher.tick();
  }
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

    await runToGapAndFinish(f, waiting === "person's message" && mode === "queue");
    await Promise.all([...held, urgent.tick, next.run]);
    await f.h.watcher.drain();

    expect(turns(f)).toEqual([
      "start:URGENT_one", "end:URGENT_one", "start:report", "end:report", "start:waiting", "end:waiting",
    ]);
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

  it("cancels a running directive for a new message, then runs the report-back and the message", async () => {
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

    await finishFromGap(f);
    await Promise.all([...held, urgent.tick]);
    await f.h.watcher.drain();

    expect(turns(f)).toEqual([
      "start:URGENT_one", "end:URGENT_one", "start:report", "end:report", "start:waiting", "end:waiting",
    ]);
    expect(f.h.router.abortTurn).toHaveBeenCalledOnce();
    expect(f.h.store.turnAttempts.get("urgent")?.state).toBe("cancelled");
    await vi.waitFor(() => expect(f.h.store.turnAttempts.get("report")?.state).toBe("completed"));
    expect(f.h.store.turnAttempts.get("report")?.outcome?.error).toBeUndefined();
    await vi.waitFor(() => expect(f.host.channelQueues.has(f.h.channel.id)).toBe(false));
  }, 15_000);
});
