import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import { pino } from "pino";
import { makeMux, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { dispatchDirs, enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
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
// Waiting reports can share one prompt (#1383), so list every name in the order sent.
const ran = (h: Fixture) => h.prompts.flatMap(text =>
  text.match(/\b(REPORT_\d|OPENING|ACTIVE|REPLACEMENT|SECOND|WAITING_MESSAGE|DIRECTIVE)\b/g) ?? []);
/** A `send(interrupt: true)` directive, left for the next turn to pick up. */
const directive = (h: Fixture, prompt: string) => enqueueDispatchSpec(h.dir, { id: "directive", target: h.channel.id,
  targetPlatform: h.channel.platform, prompt, session: "live", kind: "handoff", interrupt: { fresh: false },
  createdUtc: "2026-01-01T00:00:09.000Z" }, h.store.turnAttempts);
const state = (h: Fixture) => REPORTS.map(id => h.store.turnAttempts.get(id)?.state);
async function allRanAfter(h: Fixture, before: string[]) {
  await wait(() => expect(state(h)).toEqual(["completed", "completed", "completed"]));
  expect(ran(h)).toEqual([...before, ...REPORTS]);
  expect(h.maxConcurrent()).toBe(1);
}

/** A live turn the previous controller left running on a bridge, as boot finds it. */
function leftRunning(h: Fixture, source: "inbound" | "dispatch") {
  const id = source === "inbound" ? "inbound-old" : "adopted", now = new Date().toISOString();
  const attempts = h.store.turnAttempts;
  attempts.registerOwner("old-controller");
  const attempt = attempts.claim({ id, target: h.channel.id, targetPlatform: h.channel.platform, prompt: "work",
    session: "live", kind: source === "inbound" ? "parked" : "handoff", createdUtc: now }, "identity", "old-controller", source);
  attempts.bind(attempt, "same-acp");
  attempts.startPrompt(attempt);
  attempts.recordRemoteRecovery(attempt, { version: 1, location: "remote", slot: 6,
    submissionId: "submission", acpSessionId: "same-acp", delegatedUtc: now });
  attempts.suspendBoot("old-controller");
  return id;
}

/** A bridge that still runs the recorded turn, or has lost its slot. */
function bridge(h: Fixture, slot: "running" | "lost") {
  const now = new Date().toISOString();
  let rows = slot === "lost" ? [] : [{ slot: 6, alive: true, attached: true, outputAckedThrough: 0,
    recovery: { version: 1, owner: "bridge", submissionId: "submission", acpSessionId: "same-acp", rung: 1,
      phase: "executing", retry: 0, budget: 3, remaining: 3, disposition: "none", updatedUtc: now } }];
  class Socket extends EventEmitter {
    readyState = 1;
    send(raw: string) {
      const cmd = JSON.parse(raw);
      if (cmd.type === "kill") {
        rows = [];
        queueMicrotask(() => this.deliver({ slot: 6, seq: 1, type: "exit", code: 0, signal: "SIGTERM" }));
      }
      if (cmd.type !== "cmd") return;
      queueMicrotask(() => this.deliver({ type: "cmd_reply", cmdId: cmd.cmdId,
        payload: cmd.action === "listSlots" ? { slots: rows.map(row => row.slot), health: rows }
          : cmd.action === "replayOutput" ? { frames: [] } : { state: "owned" } }));
    }
    close() {}
    deliver(frame: Record<string, unknown>) { this.emit("message", Buffer.from(JSON.stringify(frame))); }
  }
  const socket = new Socket();
  const mux = makeMux({ id: "remote" });
  mux.attach(socket as never);
  socket.deliver({ type: "hello", instanceId: "first", capabilities: { durableSlots: true } });
  Object.assign(h.hub, { muxFor: (location: string) => location === "remote" ? mux : undefined });
  let adopted: AgentRuntime | undefined;
  const router = h.router as any, busy = router.isBusy;
  Object.assign(router, {
    getRuntime: () => adopted,
    isBusy: (id: string) => Boolean(adopted?.busy) || busy(id),
    adoptRecoveryRuntime: (_record: unknown, child: any, session: string) => {
      adopted = new AgentRuntime({ profile: { id: "codex" } as AgentAdapter, logger: pino({ level: "silent" }) as any,
        spawnFn: () => { throw new Error("must not spawn"); } });
      adopted.attachRecovery(child, session);
      return adopted;
    },
    releaseRecoveryRuntime: (_id: string, runtime: AgentRuntime) => { adopted = undefined; return runtime.releaseRecovery(); },
  });
  return { attached: () => adopted !== undefined };
}
const adopt = (h: Fixture, id: string) => (h.host as any).adoptRemoteRecovery(h.store.turnAttempts.get(id));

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

  it.each(["dispatch", "inbound"] as const)("and cancels a %s turn adopted after a restart", async source => {
    const h = await fixture(platform);
    const host = bridge(h, "running");
    const id = leftRunning(h, source);
    await adopt(h, id);
    await wait(() => expect(host.attached()).toBe(true));
    await reportsWaiting(h);
    await wait(() => expect((h.host as any).inspectChannelQueue(h.channel.id).queued).toBe(2));
    // No prompt runs here to stop; the recorded cancel is what releases the adoption.
    h.router.abortTurn.mockImplementationOnce(async () => "cancelled");
    await h.message("next", "REPLACEMENT");
    await allRanAfter(h, ["REPLACEMENT"]);
    expect(h.store.turnAttempts.get(id)?.state).toBe("cancelled");
  });

  it("and cancels the continuation of an adopted turn whose slot was lost", async () => {
    const h = await fixture(platform);
    bridge(h, "lost");
    const id = leftRunning(h, "dispatch");
    // Stands in for the recorded-session resume: a live dispatch in the adoption's queue position.
    vi.spyOn(h.host, "resumeTurnManually").mockImplementation(async (_id, fence) => {
      await h.host.dispatchInjectTurn({ id: "continued", target: h.channel.id, targetPlatform: h.channel.platform,
        prompt: "ACTIVE", session: "live", kind: "handoff", createdUtc: "2026-01-01T00:00:00.000Z" }, false, fence)
        .catch(() => {});
      return "Continuation requested";
    });
    await adopt(h, id);
    await h.began.promise;
    await reportsWaiting(h);
    await wait(() => expect((h.host as any).inspectChannelQueue(h.channel.id).queued).toBe(2));
    await h.message("next", "REPLACEMENT");
    await allRanAfter(h, ["ACTIVE", "REPLACEMENT"]);
    expect(h.store.turnAttempts.get("continued")?.state).toBe("cancelled");
  });

  it("and starts the message only after the abort has returned", async () => {
    const h = await fixture(platform);
    await dispatch(h, "running", "ACTIVE", 0);
    void h.watcher.tick(); await h.began.promise;
    await reportsWaiting(h, 1);
    const abort = h.router.abortTurn.getMockImplementation()!;
    let started: number | undefined;
    h.router.abortTurn.mockImplementationOnce(async (...args: Parameters<typeof abort>) => {
      const result = await abort(...args);
      // The real abort polls the session; here the next report has had time to take the thread.
      await new Promise(resolve => setTimeout(resolve, 100));
      started = h.prompts.length;
      return result;
    });
    await h.message("next", "REPLACEMENT");
    await allRanAfter(h, ["ACTIVE", "REPLACEMENT"]);
    expect(started).toBe(1);
  });

  it("and runs the interrupting message, then the waiting one, then a directive", async () => {
    const h = await fixture(platform);
    await dispatch(h, "running", "ACTIVE", 0);
    void h.watcher.tick(); await h.began.promise;
    await reportsWaiting(h, 1);
    await directive(h, "DIRECTIVE");
    const abort = h.router.abortTurn.getMockImplementation()!;
    h.router.abortTurn.mockImplementationOnce(async (...args: Parameters<typeof abort>) => {
      await h.command("q", "queue", "WAITING_MESSAGE");
      return abort(...args);
    });
    await h.message("next", "REPLACEMENT");
    await allRanAfter(h, ["ACTIVE", "REPLACEMENT", "WAITING_MESSAGE", "DIRECTIVE"]);
  });

  it("and keeps them when it interrupts a turn running in a report's place", async () => {
    const h = await fixture(platform);
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const prompt = h.runtime.prompt.getMockImplementation()!;
    h.runtime.prompt.mockImplementation(async (text: string) => {
      if (!text.includes("OPENING")) return prompt(text);
      h.prompts.push(text);
      await held;
      return { stopReason: "end_turn" };
    });
    await h.message("opening", "OPENING");
    await wait(() => expect(h.prompts).toHaveLength(1));
    await reportsWaiting(h);
    await wait(() => expect((h.host as any).inspectChannelQueue(h.channel.id).queued).toBe(2));
    await directive(h, "DIRECTIVE ACTIVE");
    finish(); await h.began.promise;
    await h.message("next", "REPLACEMENT");
    await allRanAfter(h, ["OPENING", "DIRECTIVE", "ACTIVE", "REPLACEMENT"]);
    expect(h.store.turnAttempts.get("directive")?.state).toBe("cancelled");
    // A report whose claim was revoked would finish without its result being published.
    await wait(() => expect(REPORTS.filter(id => existsSync(path.join(dispatchDirs(h.dir).done, `${id}.json`))))
      .toEqual(REPORTS));
  });

  it("and parks the message when the bridge drops during the abort", async () => {
    const h = await fixture(platform);
    h.manager.start();
    await typedTurnWithReports(h);
    const abort = h.router.abortTurn.getMockImplementation()!;
    h.router.abortTurn.mockImplementationOnce(async (...args: Parameters<typeof abort>) => {
      h.setReady(false);
      const result = await abort(...args);
      // The interrupted turn has ended, so the next report holds the thread while this abort returns.
      await new Promise(resolve => setTimeout(resolve, 100));
      return result;
    });
    await h.message("next", "REPLACEMENT");
    await wait(() => expect(h.store.getParkedByChannel(h.channel.platform, h.channel.id)?.prompt).toBe("REPLACEMENT"));
    await wait(() => expect(JSON.stringify(h.posted)).toMatch(/⏳ Waiting for [^"]+ to reconnect/));
    // Nothing runs while the bridge is down, and the message is not left claimed by a report.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(ran(h)).toEqual(["ACTIVE"]);
    h.setReady(true);
    // This fixture's watcher does not poll, so tick it for the message the returning host enqueues.
    await wait(() => { void h.watcher.tick(); expect([...ran(h)].sort()).toEqual(["ACTIVE", "REPLACEMENT", ...REPORTS].sort()); });
    await wait(() => expect(state(h)).toEqual(["completed", "completed", "completed"]));
    expect(ran(h)).toEqual(["ACTIVE", "REPLACEMENT", ...REPORTS]);
    expect(h.logs.filter(line => line.level >= 50)).toEqual([]);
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
