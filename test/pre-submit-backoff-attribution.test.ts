import { afterEach, describe, expect, it, vi } from "vitest";
import { recoveryArmFixture } from "./helpers/recovery-arm.js";

afterEach(() => { vi.useRealTimers(); });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}

describe("positively unsent recovery-arm backoff attribution", () => {
  it.each(["cancel", "detach", "cancel-first", "detach-first"] as const)(
    "keeps the explicit first stop reason during backoff: %s", async action => {
      vi.useFakeTimers();
      const h = recoveryArmFixture({ fail: "refused" });
      const cancel = vi.fn(async () => {});
      Object.assign((h.runtime as any).connection, { cancel });
      const turn = h.runtime.prompt("synthetic unsent request", undefined, h.opts).catch(error => error);
      await h.armPending;
      await vi.advanceTimersByTimeAsync(0);
      expect(h.evidence.filter(e => e.kind === "recovery").map(e => e.message).join("\n")).toContain(h.refusal.message);
      const signal = (h.runtime as any).recoveryAbort.signal as AbortSignal;
      if (action === "cancel" || action === "cancel-first") await h.runtime.cancel();
      else await h.runtime.detach();
      if (action === "cancel-first") await h.runtime.detach();
      if (action === "detach-first") await h.runtime.cancel();
      const error = await turn;
      expect(error).toMatchObject({ data: { errorKind: action === "cancel" || action === "cancel-first" ? "cancelled" : "connection_closed" } });
      expect(error).toBe(signal.reason);
      expect(h.prompt).not.toHaveBeenCalled();
      expect(h.sendCmd.mock.calls.filter(([a]) => a === "armRung1Recovery")).toHaveLength(1);
      // The one look after the refusal; none once stopped.
      expect(h.sendCmd.mock.calls.filter(([a]) => a === "listSlots")).toHaveLength(1);
      expect(h.owner.snapshot(h.slot)).toBeUndefined();
      expect(h.bind).not.toHaveBeenCalled();
      expect(h.release).not.toHaveBeenCalled();
      const final = h.evidence.filter(e => e.kind === "submission-evidence").at(-1)!.evidence;
      expect(final).toMatchObject({ phase: "intent", outcome: "not_sent",
        acceptance: { state: "not_accepted", reason: "rpc_never_invoked" },
        failure: { kind: action === "cancel" || action === "cancel-first" ? "cancelled" : "connection_closed" } });
      expect(final.rpcInvokedUtc).toBeUndefined();
    });

  it.each(["cancel", "detach"] as const)("keeps a later lost arm acknowledgment when %s follows an earlier refusal", async action => {
    vi.useFakeTimers();
    const h = recoveryArmFixture({ fail: "refused", afterRefusal: "timeout" });
    Object.assign((h.runtime as any).connection, { cancel: vi.fn(async () => {}) });
    const entered = deferred(), resume = deferred();
    const send = h.sendCmd.getMockImplementation()!;
    h.sendCmd.mockImplementation(async (a, payload) => {
      try { return await send(a, payload); }
      catch (error) {
        if (error === h.timeout) { entered.resolve(); await resume.promise; }
        throw error;
      }
    });
    const turn = h.runtime.prompt("synthetic unsent request", undefined, h.opts).catch(error => error);
    await h.armPending;
    await vi.advanceTimersByTimeAsync(10_000);
    await entered.promise;
    const owner = h.owner.snapshot(h.slot);
    if (action === "cancel") await h.runtime.cancel();
    else await h.runtime.detach();
    resume.resolve();
    expect(await turn).toBe(h.timeout);
    expect(h.timeout.cause.message).toBe("synthetic lost controller reply");
    expect(h.owner.snapshot(h.slot)).toEqual(owner);
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.bind).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
    expect(h.sendCmd.mock.calls.filter(([a]) => a === "armRung1Recovery")).toHaveLength(2);
    expect(h.evidence.filter(e => e.kind === "recovery").map(e => e.message).join("\n")).toContain(h.refusal.message);
  });
});
