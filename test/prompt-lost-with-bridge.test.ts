/** A prompt written into a socket that dies is sent once, when its agent never got it (#1412). */
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { SAVED_SESSION, savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { newSubmissionEvidence } from "../packages/core/src/agents/submission-evidence.js";
import { SupervisedSlots } from "../packages/bridge/src/supervised-slots.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function host(options: Parameters<typeof savedSessionHost>[0] = {}) {
  const h = await savedSessionHost({ ...executables, promptGate: true, ...options });
  cleanups.push(() => h.close());
  // Both controllers run in this process; the first must count as exited.
  simulateRetiredOwnerProcess();
  const prompts = async () => (await h.requests().catch(() => []))
    .filter(row => row.method === "session/prompt").map(row => row.params.prompt[0].text as string);

  /** One controller lifetime. */
  async function boot() {
    const router = h.makeRouter();
    const orch = h.makeOrchestrator(router, {
      sendPanel: async (channel: unknown) => ({ channel, id: "working-card" }),
      findMessageByNonce: async () => ({ status: "absent" }),
    });
    (orch as any).config.SEAM_TURN_RESUME_ENABLED = true;
    orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
      markSessionBridge: () => {} } as any);
    await orch.loadPlugins();
    const watcher = createRuntimeDispatchWatcher({ attempts: h.store.turnAttempts, dataDir: h.root,
      logger: pino({ level: "silent" }) as any, resumeEnabled: true, pollMs: 200, runtime: orch as any });
    orch.setDispatchWatcher(watcher);
    // A report-back turn may still be running; stop as `index.ts` would, so nothing recovers it after the store closes.
    cleanups.push(() => { watcher.stop(); orch.suspendForRestart(); });
    return { router, orch, watcher };
  }

  function typed(controller: Awaited<ReturnType<typeof boot>>, extra: { text?: string; attachments?: unknown[] } = {}) {
    const message = { messageId: "1412-typed", channel: { platform: "discord", id: h.record.channelRef },
      authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: "ORIGINAL-WORK", ...extra };
    const now = new Date().toISOString();
    h.store.admitInbound({ ...message, platform: "discord", channelRef: h.record.channelRef,
      parentRef: null, sessionRecordId: h.record.id, attachments: (extra.attachments ?? []) as never, createdUtc: now });
    h.store.claimInbound(message.messageId, 0, now);
    const run = ((controller.orch as any).handleIncomingMessageInner(message) as Promise<void>).catch(() => {});
    return { id: `inbound-${message.messageId}`, run };
  }

  async function dispatch(controller: Awaited<ReturnType<typeof boot>>, extra: { returnTo?: string } = {}) {
    const id = "1412-dispatch";
    await enqueueDispatchSpec(h.root, { id, target: h.record.channelRef, prompt: "ORIGINAL-WORK",
      session: "live", kind: "handoff", stream: false, createdUtc: new Date().toISOString(), ...extra },
    h.store.turnAttempts);
    await controller.watcher.start({ waitForInitialDispatches: false });
    return { id, run: Promise.resolve() };
  }

  const dropped = () => vi.waitFor(() => expect(h.promptStillToDrop()).toBe(false), { timeout: 10_000 });

  async function sentOnce(id: string) {
    await h.releasePrompt();
    await vi.waitFor(() => expect(h.store.turnAttempts.get(id)?.state).toBe("completed"), { timeout: 15_000 });
    expect(h.store.turnAttempts.get(id)?.outcome).toMatchObject({ status: "completed" });
    const sent = await prompts();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("ORIGINAL-WORK");
    expect(sent[0]).not.toMatch(/^continue\b/);
  }

  /** What `index.ts` does on SIGTERM, then the next controller's bridge socket and recovery. */
  async function redeploy(old: Awaited<ReturnType<typeof boot>>, run: Promise<void>, kind: "typed" | "dispatch") {
    old.watcher.stop();
    old.orch.suspendForRestart();
    await old.router.disposeAll();
    await run;
    h.reconnectController(true);
    const next = await boot();
    if (kind === "typed") await next.orch.recoverInterruptedTurns();
    // A dispatch's admission barrier runs boot recovery; the tick also reconciles bridge owners.
    await next.watcher.start({ waitForInitialDispatches: false });
  }

  const checked = () => h.commands.filter(frame => frame.action === "reconcileRung1Recovery").length;

  return { h, boot, typed, dispatch, dropped, sentOnce, prompts, redeploy, checked };
}

describe.each(["typed", "dispatch"] as const)("a %s prompt on a socket that dies", kind => {
  it("is sent once when the bridge never passed it on", async () => {
    const t = await host();
    const controller = await t.boot();
    t.h.dropAtNextPrompt("lost");
    const { id, run } = await t[kind](controller);
    await t.dropped();
    await t.h.restartBridge();
    await t.sentOnce(id);
    await run;
  }, 40_000);

  it("is sent once when the resend is lost too", async () => {
    const t = await host();
    const controller = await t.boot();
    t.h.dropAtNextPrompt("lost");
    const { id, run } = await t[kind](controller);
    await t.dropped();
    t.h.dropAtNextPrompt("lost");
    await t.h.restartBridge();
    await t.dropped();
    await t.h.restartBridge();
    await t.sentOnce(id);
    await run;
  }, 40_000);

  it("is not sent after a Cancel during the wait", async () => {
    const t = await host();
    const controller = await t.boot();
    t.h.dropAtNextPrompt("lost");
    await t[kind](controller);
    await t.dropped();
    await controller.router.getRuntime(t.h.record.id)!.cancel();
    await t.h.restartBridge();
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(await t.prompts()).toEqual([]);
  }, 40_000);

  it("is not sent again when the agent got it", async () => {
    const t = await host();
    const controller = await t.boot();
    t.h.dropAtNextPrompt("delivered");
    const { id, run } = await t[kind](controller);
    await t.dropped();
    await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(1), { timeout: 10_000 });
    await t.h.restartBridge();
    // Long enough for a wrong resend to reach the agent.
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(t.checked()).toBeGreaterThan(0);
    await t.sentOnce(id);
    await run;
  }, 40_000);

  it("is sent once when the controller restarts during the wait", async () => {
    const t = await host();
    const first = await t.boot();
    t.h.dropAtNextPrompt("lost");
    const { id, run } = await t[kind](first);
    await t.dropped();
    expect(await t.prompts()).toEqual([]);
    await t.redeploy(first, run, kind);
    await t.sentOnce(id);
    // The child that never got it is healthy: it takes the message, and nothing is killed or spawned.
    expect(t.h.commands.filter(frame => frame.type === "kill" || frame.method === "spawn")
      .map(frame => frame.type === "kill" ? "kill" : "spawn")).toEqual(["spawn"]);
  }, 40_000);

  it("is not sent again when the controller restarts and the agent got it", async () => {
    const t = await host();
    const first = await t.boot();
    t.h.dropAtNextPrompt("delivered");
    const { id, run } = await t[kind](first);
    await t.dropped();
    await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(1), { timeout: 10_000 });
    await t.redeploy(first, run, kind);
    await t.sentOnce(id);
  }, 40_000);
});

describe("a check that gets no answer", () => {
  /** A lost prompt, with the bridge back and its `reconcile` replaced by `check`. */
  async function lost(check: ReturnType<typeof vi.spyOn>) {
    const t = await host();
    const controller = await t.boot();
    t.h.dropAtNextPrompt("lost");
    const { id, run } = t.typed(controller);
    await t.dropped();
    await t.h.restartBridge();
    const asked = (times: number) => vi.waitFor(() => expect(check.mock.calls.length).toBeGreaterThanOrEqual(times),
      { timeout: 25_000 });
    return { t, controller, id, run, asked };
  }

  it("sends nothing on error replies, then sends once when the answer comes", async () => {
    const check = vi.spyOn(SupervisedSlots.prototype, "reconcileRecovery")
      .mockRejectedValue(new Error("fixture: sessiond refused the write"));
    const { t, id, run, asked } = await lost(check);
    await asked(3);
    expect(await t.prompts()).toEqual([]);
    check.mockRestore();
    await t.sentOnce(id);
    await run;
  }, 45_000);

  it("logs a failing check again only when its message changes", async () => {
    const check = vi.spyOn(SupervisedSlots.prototype, "reconcileRecovery")
      .mockRejectedValue(new Error("fixture: first cause"));
    const { t, controller, asked } = await lost(check);
    const warn = vi.spyOn((controller.router.getRuntime(t.h.record.id) as any).logger, "warn");
    const logged = () => warn.mock.calls.filter(call => String(call[1]).startsWith("could not check"))
      .map(call => (call[0] as { err: Error }).err.message);
    await asked(3);
    check.mockRejectedValue(new Error("fixture: second cause"));
    await asked(check.mock.calls.length + 3);
    expect(logged()).toEqual(["fixture: first cause", "fixture: second cause"]);
  }, 45_000);

  it("asks again after the command times out", async () => {
    const check = vi.spyOn(SupervisedSlots.prototype, "reconcileRecovery")
      .mockImplementationOnce(() => new Promise<never>(() => {}));
    const { t, id, run, asked } = await lost(check);
    await asked(2);
    await t.sentOnce(id);
    await run;
  }, 45_000);
});

describe("an owner that never received a delegated prompt", () => {
  /** Releases it after `sends` sends, the last of which was delegated and never arrived. */
  async function release(sends: number) {
    const h = await savedSessionHost(executables);
    cleanups.push(() => h.close());
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("controller");
    const spec = { id: "1412-store", target: h.record.channelRef, prompt: "ORIGINAL-WORK",
      session: "live" as const, kind: "parked" as const, createdUtc: new Date().toISOString() };
    let attempt = attempts.claim(spec, "identity", "controller", "dispatch");
    attempts.bind(attempt, SAVED_SESSION);
    attempts.startPrompt(attempt);
    for (let send = 1; send < sends; send++) {
      attempts.recordSubmission(attempt, newSubmissionEvidence(SAVED_SESSION));
      attempts.suspend(attempt.id, "controller");
      attempt = attempts.claim(spec, "identity", "controller", "dispatch", true);
    }
    const lost = newSubmissionEvidence(SAVED_SESSION);
    attempts.recordSubmission(attempt, lost);
    const binding = { version: 1 as const, location: "fixture", slot: 1, submissionId: lost.id,
      acpSessionId: SAVED_SESSION, delegatedUtc: new Date().toISOString() };
    attempts.recordRemoteRecovery(attempt, binding);
    attempts.suspend(attempt.id, "controller");
    expect(attempts.releaseLostRemoteRecovery(attempts.get(attempt.id)!, binding, true)).toBe(true);
    return attempts.get(attempt.id)!;
  }

  it("leaves the turn unstarted when nothing was ever sent", async () => {
    const after = await release(1);
    expect(after.promptStarted).toBe(false);
    expect(after.submissions?.map(send => send.outcome)).toEqual(["not_sent"]);
  });

  it("stays started when an earlier send may have run", async () => {
    const after = await release(2);
    expect(after.promptStarted).toBe(true);
    expect(after.submissions?.map(send => send.outcome)).toEqual(["unknown", "not_sent"]);
  });
});

describe.each(["typed", "dispatch"] as const)("a %s prompt when the bridge drops and the agent dies", kind => {
  const attachment = { url: `data:text/plain;base64,${Buffer.from("ATTACHED-NOTES").toString("base64")}`,
    filename: "notes.txt", contentType: "text/plain", size: 14 };

  async function agents(t: Awaited<ReturnType<typeof host>>) {
    return (await fs.readFile(`${t.h.root}/agent.pids`, "utf8")).trim().split("\n").map(Number);
  }

  /** The socket drops on the prompt, then the agent dies before the bridge is back. */
  async function dropThenDie(how: "lost" | "delivered", options: Parameters<typeof host>[0] = {}) {
    const t = await host(options);
    const controller = await t.boot();
    const reports = vi.spyOn(Orchestrator.prototype as any, "enqueueReportBack");
    t.h.dropAtNextPrompt(how);
    const { id, run } = kind === "typed" ? t.typed(controller, { attachments: [attachment] })
      : await t.dispatch(controller, { returnTo: "return-thread" });
    await t.dropped();
    if (how === "delivered") await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(1), { timeout: 10_000 });
    const [pid] = await agents(t);
    process.kill(pid!, "SIGKILL");
    await vi.waitFor(async () => expect((await t.h.client.listSlots()).health.every(row => !row.alive)).toBe(true),
      { timeout: 10_000 });
    return { t, controller, id, run, reports };
  }

  /** The slot of each prompt frame the controller wrote, lost ones included. */
  const promptSlots = (t: Awaited<ReturnType<typeof host>>) => t.h.commands
    .filter(frame => frame.type === "data" && frame.data.includes('"session/prompt"')).map(frame => frame.slot as number);

  /** The worker's session gets the original once, with what came with it. */
  async function sentToNewAgent({ t, id, reports }: Awaited<ReturnType<typeof dropThenDie>>) {
    await t.h.releasePrompt();
    await vi.waitFor(() => expect(t.h.store.turnAttempts.get(id)?.outcome).toMatchObject({ status: "completed" }),
      { timeout: 20_000 });
    // Long enough for a second send to reach the agent.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    // A report-back is a prompt too, in the other thread's session.
    const sent = (await t.h.requests()).filter(row => row.method === "session/prompt"
      && row.params.sessionId === SAVED_SESSION);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params.prompt[0].text).toContain("ORIGINAL-WORK");
    expect(sent[0]!.params.prompt[0].text).not.toMatch(/^continue\b/);
    const [dead, ...later] = promptSlots(t);
    expect(later.length).toBeGreaterThan(0);
    expect(later).not.toContain(dead);
    expect(t.h.notices.map(notice => notice.text)).toContain(
      "⚠️ the agent process exited (SIGKILL) before it was sent this prompt\nSending the message again in its recorded session.");
    if (kind === "typed") expect(JSON.stringify(sent[0]!.params.prompt)).toContain("notes.txt");
    else {
      await vi.waitFor(() => expect(reports).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(reports.mock.calls[0]![0]).toMatchObject({ id, returnTo: "return-thread" });
    }
  }

  it("sends the original once to a new agent when the bridge returns", async () => {
    const lost = await dropThenDie("lost");
    const warn = vi.spyOn((lost.controller.orch as any).logger, "warn");
    await lost.t.h.restartBridge();
    await sentToNewAgent(lost);
    await lost.run;
    expect(warn.mock.calls.map(call => (call[0] as { cause?: string }).cause))
      .toContain("the agent process exited (SIGKILL) before it was sent this prompt");
  }, 45_000);

  it("sends the original once to a new agent after a controller restart", async () => {
    const lost = await dropThenDie("lost");
    await lost.t.redeploy(lost.controller, lost.run, kind);
    await sentToNewAgent(lost);
  }, 45_000);

  it.each(["the bridge returns", "a controller restart"])(
    "does not send it again when the agent had it, after %s", async way => {
      const { t, controller, id, run } = await dropThenDie("delivered");
      if (way === "the bridge returns") await t.h.restartBridge();
      else await t.redeploy(controller, run, kind);
      await t.h.releasePrompt();
      await vi.waitFor(() => expect(t.h.store.turnAttempts.get(id)?.state).toBe("completed"), { timeout: 20_000 });
      const [first, ...rest] = await t.prompts();
      expect(first).toContain("ORIGINAL-WORK");
      expect(rest).toEqual([expect.stringMatching(/^continue\b/)]);
    }, 45_000);

  it("says it is continuing when the lost send was the \"continue\"", async () => {
    // A second death without work waits before the restart.
    const { t, id, run } = await dropThenDie("delivered", { recoverySleep: async () => {} });
    // The recovery's own "continue" is lost the same way.
    t.h.dropAtNextPrompt("lost");
    await t.h.restartBridge();
    await t.dropped();
    process.kill((await agents(t)).at(-1)!, "SIGKILL");
    await vi.waitFor(async () => expect((await t.h.client.listSlots()).health.every(row => !row.alive)).toBe(true),
      { timeout: 10_000 });
    await t.h.restartBridge();
    await t.h.releasePrompt();
    await vi.waitFor(() => expect(t.h.store.turnAttempts.get(id)?.state).toBe("completed"), { timeout: 20_000 });
    await run;
    const notices = t.h.notices.map(notice => notice.text).filter(text => text.includes("before it was sent this prompt"));
    expect(notices).toEqual([expect.stringContaining("Continuing the interrupted turn in 10 seconds.")]);
  }, 45_000);

  it("sends nothing after a Cancel before the bridge returns", async () => {
    const { t, controller } = await dropThenDie("lost");
    await controller.orch.cancelChannel({ platform: "discord", id: t.h.record.channelRef });
    await t.h.restartBridge();
    await t.h.releasePrompt();
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(await t.prompts()).toEqual([]);
  }, 45_000);

  it("sends nothing after a Cancel on the restarted controller", async () => {
    const { t, controller, id, run } = await dropThenDie("lost");
    controller.watcher.stop();
    controller.orch.suspendForRestart();
    await controller.router.disposeAll();
    await run;
    t.h.reconnectController(true);
    t.h.disconnectBridge();
    const next = await t.boot();
    if (kind === "typed") void next.orch.recoverInterruptedTurns().catch(() => {});
    await next.watcher.start({ waitForInitialDispatches: false });
    await next.orch.cancelChannel({ platform: "discord", id: t.h.record.channelRef });
    await t.h.restartBridge();
    await t.h.releasePrompt();
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(await t.prompts()).toEqual([]);
    expect(t.h.store.turnAttempts.get(id)?.state).toBe("cancelled");
  }, 45_000);
});

describe("an agent that dies while its prompt is being written", () => {
  it("counts as having it", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/die-on-prompt-agent.mjs", import.meta.url));
    const t = await host({ agentFixture: fixture });
    const controller = await t.boot();
    const { id, run } = t.typed(controller, { text: `ORIGINAL-WORK ${"x".repeat(2_000_000)}` });
    await t.h.releasePrompt();
    await vi.waitFor(() => expect(t.h.store.turnAttempts.get(id)?.state).toBe("completed"), { timeout: 30_000 });
    await run;
    await new Promise(resolve => setTimeout(resolve, 1_500));
    // The dead agent never logged it, so these are only the replacement's. Which of the dying
    // process's two events arrives first decides between "continue" and a failed turn.
    expect((await t.prompts()).filter(text => text.includes("ORIGINAL-WORK"))).toEqual([]);
  }, 45_000);
});
