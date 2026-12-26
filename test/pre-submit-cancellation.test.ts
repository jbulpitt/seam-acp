import { afterEach, describe, expect, it, vi } from "vitest";
import { recoveryArmFixture } from "./helpers/recovery-arm.js";

afterEach(() => { vi.useRealTimers(); });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

type Boundary = "exit check" | "lookup" | "acknowledged arm" | "durable bind" | "RPC evidence";
async function paused(boundary: Boundary) {
  vi.useFakeTimers();
  const h = recoveryArmFixture({ fail: "refused" });
  const entered = deferred(), resume = deferred();
  const hold = async () => { entered.resolve(); await resume.promise; };
  const cancel = vi.fn(async () => {});
  Object.assign((h.runtime as any).connection, { cancel });
  const detach = vi.fn(), kill = vi.fn();
  Object.assign(h.child, { detach, kill });
  const send = h.sendCmd.getMockImplementation()!;
  let listed = 0;
  h.sendCmd.mockImplementation(async (action, payload) => {
    const reply = await send(action, payload);
    // The first list asks whether the refused slot's agent exited; the next one is the retry's lookup.
    if ((action === "listSlots" && ++listed === (boundary === "exit check" ? 1 : boundary === "lookup" ? 2 : 0))
      || (boundary === "acknowledged arm" && action === "armRung1Recovery")) await hold();
    return reply;
  });
  if (boundary === "durable bind") h.bind.mockImplementation(hold);
  h.runtime.onEvent(async event => {
    h.evidence.push(event);
    if (boundary === "RPC evidence" && event.kind === "submission-evidence"
      && event.evidence.phase === "rpc_invoked") await hold();
  });
  Object.assign(h.runtime, { justResumed: true, replayLoadedDuringLoad: false });
  const turn = h.runtime.prompt("synthetic unsent request", undefined, h.opts).catch(error => error);
  await h.armPending;
  await vi.advanceTimersByTimeAsync(10_000);
  await entered.promise;
  return { ...h, cancel, detach, kill, turn, resume: () => resume.resolve() };
}

function finalReceipt(h: ReturnType<typeof recoveryArmFixture>) {
  return h.evidence.filter(event => event.kind === "submission-evidence").at(-1)!.evidence;
}

describe("pre-submit cancellation across reattachment", () => {
  it.each(["cancel-first", "detach-first"] as const)("keeps the first stop cause when both occur during lookup: %s", async order => {
    const h = await paused("lookup");
    if (order === "cancel-first") { await h.runtime.cancel(); await h.runtime.detach(); }
    else { await h.runtime.detach(); await h.runtime.cancel(); }
    h.resume();
    const result = await h.turn;
    expect(h.prompt).not.toHaveBeenCalled();
    expect(result).toMatchObject({ data: { errorKind: order === "cancel-first" ? "cancelled" : "connection_closed" } });
    expect(h.sendCmd.mock.calls.filter(([action]) => action === "disarmRung1Recovery")).toHaveLength(0);
    expect(h.release).not.toHaveBeenCalled();
    expect(finalReceipt(h)).toMatchObject({ phase: "intent", outcome: "not_sent" });
  });

  it.each<Boundary>(["exit check", "lookup", "acknowledged arm", "durable bind", "RPC evidence"])(
    "never submits after user cancellation while %s is pending", async boundary => {
      const h = await paused(boundary);
      await h.runtime.cancel();
      h.resume();
      const result = await h.turn;
      expect(h.prompt).not.toHaveBeenCalled();
      expect(result).toBeInstanceOf(Error);
      expect(result).toMatchObject({ data: { errorKind: "cancelled" } });
      expect(h.owner.snapshot(h.slot)).toBeUndefined();
      expect(finalReceipt(h)).toMatchObject({ phase: "intent", outcome: "not_sent",
        acceptance: { state: "not_accepted", reason: "rpc_never_invoked" } });
      expect(finalReceipt(h).rpcInvokedUtc).toBeUndefined();
      const bound = boundary === "durable bind" || boundary === "RPC evidence";
      expect(h.bind).toHaveBeenCalledTimes(bound ? 1 : 0);
      expect(h.release).toHaveBeenCalledTimes(bound ? 1 : 0);
      if (bound) expect(h.release).toHaveBeenCalledWith(h.bind.mock.calls[0]![0]);
      const submissionId = finalReceipt(h).id;
      expect(h.sendCmd.mock.calls.filter(([action]) => action === "disarmRung1Recovery")
        .every(([, payload]) => payload.slot === h.slot && payload.submissionId === submissionId)).toBe(true);
      if (boundary === "exit check" || boundary === "lookup") expect(h.sendCmd.mock.calls.filter(([action]) => action === "armRung1Recovery")).toHaveLength(1);
      expect((h.runtime as any).justResumed).toBe(true);
      expect(h.runtime.getSlot()).toBe(h.slot);
      expect(h.runtime.busy).toBe(false);
      expect(h.detach).not.toHaveBeenCalled();
      expect(h.kill).not.toHaveBeenCalled();
      // The refusal is reported when its retry is scheduled, which a stop during the exit check comes before.
      if (boundary !== "exit check") expect(h.evidence.filter(event => event.kind === "recovery").map(event => event.message).join("\n")).toContain(h.refusal.message);
    });

  it.each<Boundary>(["exit check", "lookup", "acknowledged arm", "durable bind", "RPC evidence"])(
    "detach during %s retains the child owner without sending cancellation", async boundary => {
      const h = await paused(boundary);
      const owner = h.owner.snapshot(h.slot);
      await h.runtime.detach();
      h.resume();
      const result = await h.turn;
      expect(h.prompt).not.toHaveBeenCalled();
      expect(result).toBeInstanceOf(Error);
      expect(result.data?.errorKind).not.toBe("cancelled");
      expect(h.cancel).not.toHaveBeenCalled();
      expect(h.sendCmd.mock.calls.filter(([action]) => action === "disarmRung1Recovery")).toHaveLength(0);
      expect(h.release).not.toHaveBeenCalled();
      expect(h.owner.snapshot(h.slot)).toEqual(owner);
      expect(finalReceipt(h)).toMatchObject({ phase: "intent", outcome: "not_sent",
        acceptance: { state: "not_accepted", reason: "rpc_never_invoked" } });
      expect(h.detach).toHaveBeenCalledOnce();
      expect(h.kill).not.toHaveBeenCalled();
    });

  it.each(["partial", "executing", "foreign"] as const)("never releases %s ownership after a pending bind is cancelled", async state => {
    const h = await paused("durable bind");
    if (state === "foreign") {
      h.owner.drop(h.slot);
      h.owner.arm(h.slot, { submissionId: "competing-owner", acpSessionId: h.sid, continuation: "continue" });
    }
    if (state === "partial") h.owner.observeInputBytes(h.slot);
    else h.owner.observeInput(h.slot, JSON.stringify({ id: "prior-input", method: "session/prompt", params: { sessionId: h.sid, prompt: [] } }));
    const retained = h.owner.snapshot(h.slot);
    await h.runtime.cancel();
    h.resume();
    await h.turn;
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
    expect(h.owner.snapshot(h.slot)).toEqual(retained);
    expect(h.sendCmd.mock.calls.filter(([action]) => action === "disarmRung1Recovery")
      .every(([, payload]) => payload.submissionId === finalReceipt(h).id)).toBe(true);
  });

  it("preserves the real lost-arm cause and uncertain input when cancellation arrives before its reply", async () => {
    vi.useFakeTimers();
    const h = recoveryArmFixture({ fail: "timeout", observedInput: "partial" });
    Object.assign((h.runtime as any).connection, { cancel: vi.fn(async () => {}) });
    const turn = h.runtime.prompt("synthetic unsent request", undefined, h.opts).catch(error => error);
    await h.armPending;
    await h.runtime.cancel();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await turn).toBe(h.timeout);
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.owner.snapshot(h.slot)).toMatchObject({ phase: "armed" });
    expect(h.bind).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });

  it("keeps genuine in-flight cancellation on the original submitted request without replay", async () => {
    const h = recoveryArmFixture();
    const entered = deferred(), finish = deferred();
    h.prompt.mockImplementationOnce(async params => {
      h.owner.observeInput(h.slot, JSON.stringify({ id: 1, method: "session/prompt", params }));
      entered.resolve();
      await finish.promise;
      return { stopReason: "cancelled" };
    });
    Object.assign((h.runtime as any).connection, { cancel: vi.fn(async () => {
      h.owner.observeInput(h.slot, JSON.stringify({ method: "session/cancel", params: { sessionId: h.sid } }));
      finish.resolve();
    }) });
    const turn = h.runtime.prompt("synthetic submitted request", undefined, h.opts);
    await entered.promise;
    await h.runtime.cancel();
    expect(await turn).toEqual({ stopReason: "cancelled", cancelled: true });
    expect(h.prompt).toHaveBeenCalledOnce();
    expect(h.owner.snapshot(h.slot)).toMatchObject({ phase: "exhausted", terminalReason: "cancelled" });
    expect(h.release).not.toHaveBeenCalled();
    expect(h.sendCmd.mock.calls.filter(([action]) => action === "disarmRung1Recovery")).toHaveLength(0);
    expect(finalReceipt(h)).toMatchObject({ phase: "rpc_invoked", outcome: "cancelled", acceptance: { state: "unknown" } });
  });

  it("does not cancel or disarm an executing request when its controller detaches", async () => {
    const h = recoveryArmFixture();
    const entered = deferred(), result = deferred<{ stopReason: string }>();
    h.prompt.mockImplementationOnce(async params => {
      h.owner.observeInput(h.slot, JSON.stringify({ id: 1, method: "session/prompt", params }));
      entered.resolve();
      return result.promise;
    });
    const cancel = vi.fn(async () => {});
    Object.assign((h.runtime as any).connection, { cancel });
    Object.assign(h.child, { detach: vi.fn() });
    const turn = h.runtime.prompt("synthetic retained request", undefined, h.opts).catch(error => error);
    await entered.promise;
    const owner = h.owner.snapshot(h.slot);
    await h.runtime.detach();
    const closed = new Error("controller transport detached");
    result.reject(closed);
    expect(await turn).toBe(closed);
    expect(h.prompt).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
    expect(h.owner.snapshot(h.slot)).toEqual(owner);
    expect(h.sendCmd.mock.calls.filter(([action]) => action === "disarmRung1Recovery")).toHaveLength(0);
    expect(finalReceipt(h)).toMatchObject({ phase: "rpc_invoked", acceptance: { state: "unknown" } });
  });
});
