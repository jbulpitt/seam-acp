/** A prompt written into a socket that dies is sent once, when its agent never got it (#1412). */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { SAVED_SESSION, savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { newSubmissionEvidence } from "../packages/core/src/agents/submission-evidence.js";
import { SupervisedSlots } from "../packages/bridge/src/supervised-slots.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function host() {
  const h = await savedSessionHost({ ...executables, promptGate: true });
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
    cleanups.push(() => watcher.stop());
    return { router, orch, watcher };
  }

  function typed(controller: Awaited<ReturnType<typeof boot>>) {
    const message = { messageId: "1412-typed", channel: { platform: "discord", id: h.record.channelRef },
      authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: "ORIGINAL-WORK" };
    const now = new Date().toISOString();
    h.store.admitInbound({ ...message, platform: "discord", channelRef: h.record.channelRef,
      parentRef: null, sessionRecordId: h.record.id, attachments: [], createdUtc: now });
    h.store.claimInbound(message.messageId, 0, now);
    const run = ((controller.orch as any).handleIncomingMessageInner(message) as Promise<void>).catch(() => {});
    return { id: `inbound-${message.messageId}`, run };
  }

  async function dispatch(controller: Awaited<ReturnType<typeof boot>>) {
    const id = "1412-dispatch";
    await enqueueDispatchSpec(h.root, { id, target: h.record.channelRef, prompt: "ORIGINAL-WORK",
      session: "live", kind: "handoff", stream: false, createdUtc: new Date().toISOString() },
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
