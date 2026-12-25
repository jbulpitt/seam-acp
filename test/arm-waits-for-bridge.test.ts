import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeUnreachableError } from "@seam/adapters";
import { recoveryArmFixture } from "./helpers/recovery-arm.js";

afterEach(() => { vi.useRealTimers(); });

/** A bridge that drops as the arm is sent. `landed`: the child got the arm before the reply was lost. */
function bridgeDrops(landed = false) {
  vi.useFakeTimers();
  const h = recoveryArmFixture();
  const send = h.sendCmd.getMockImplementation()!;
  let away = false, dropped = false;
  h.sendCmd.mockImplementation(async (action, payload) => {
    if (action === "armRung1Recovery" && !dropped) {
      dropped = away = true;
      if (landed) await send(action, payload);
      throw new BridgeUnreachableError("Remote bridge connection closed before the reply arrived.", true);
    }
    if (away) throw new BridgeUnreachableError("Remote bridge is offline. Make sure the bridge is running.", false);
    return send(action, payload);
  });
  const turn = h.runtime.prompt("synthetic unsent request", undefined, h.opts).catch(error => error);
  return { ...h, turn, back: () => { away = false; },
    notices: () => h.evidence.filter(event => event.kind === "recovery") };
}

describe("a prompt whose recovery arm meets a lost bridge", () => {
  it.each([false, true])("waits for the bridge and submits once (arm had landed: %s)", async landed => {
    const h = bridgeDrops(landed);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.prompt).not.toHaveBeenCalled();
    h.back();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await h.turn).toEqual({ stopReason: "end_turn", cancelled: false });
    expect(h.prompt).toHaveBeenCalledOnce();
    expect(h.bind).toHaveBeenCalledOnce();
    expect(h.notices()).toHaveLength(1);
  });

  it("starts the refusal schedule from the top after waiting for the bridge", async () => {
    const h = bridgeDrops();
    await vi.advanceTimersByTimeAsync(60_000);
    const send = h.sendCmd.getMockImplementation()!;
    let refused = false;
    h.sendCmd.mockImplementation(async (action, payload) => {
      if (action === "armRung1Recovery" && !refused) { refused = true; throw h.refusal; }
      return send(action, payload);
    });
    h.back();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.prompt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.prompt).toHaveBeenCalledOnce();
    expect(await h.turn).toEqual({ stopReason: "end_turn", cancelled: false });
  });

  it("never submits when cancelled while waiting", async () => {
    const h = bridgeDrops();
    await vi.advanceTimersByTimeAsync(5_000);
    await h.runtime.cancel().catch(() => {});
    h.back();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await h.turn).toMatchObject({ data: { errorKind: "cancelled" } });
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.runtime.busy).toBe(false);
  });

  it("fails with the bridge's own error after 15 minutes", async () => {
    const h = bridgeDrops();
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 1_000);
    expect((await h.turn).message).toContain("Remote bridge is offline");
    expect(h.prompt).not.toHaveBeenCalled();
  });
});
