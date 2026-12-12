import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { BridgeUnreachableError, makeMux } from "@seam/adapters";
import { spawnRemoteSlot } from "../packages/core/src/core/remote-spawn.js";

class Socket extends EventEmitter {
  readyState = 1;
  sent: any[] = [];
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  ping() {}
  terminate() { this.close(); }
  close() { this.readyState = 3; this.emit("close"); }
  deliver(message: object) { this.emit("message", Buffer.from(JSON.stringify(message))); }
  rpc() { return this.sent.findLast(frame => frame.type === "rpc")!; }
  reply(result: object = { projectMcpInjection: true }) {
    this.deliver({ type: "rpc_reply", id: this.rpc().id, ok: true, result });
  }
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
const flush = async () => { for (let n = 0; n < 12; n++) await Promise.resolve(); };
const sockets: Socket[] = [];
const owners: Array<() => void> = [];
afterEach(() => { for (const stop of owners.splice(0)) stop(); for (const socket of sockets.splice(0)) socket.close(); vi.useRealTimers(); vi.restoreAllMocks(); });
function fixture(online = true) {
  const mux = makeMux({ id: "configuration-fixture" });
  const first = new Socket(); sockets.push(first); if (online) mux.attach(first as never);
  const spawn = vi.spyOn(mux, "spawn"), unlock = vi.spyOn(mux, "releaseStdin");
  const wait = gate(), stop = new Error("synthetic owner stopped");
  let current = true;
  const recovery = { assertCurrent() { if (!current) throw stop; }, waitForReconnect: vi.fn(async () => wait.promise) };
  const params = { agentId: "synthetic", model: "exact-model", cwd: "/synthetic",
    mcpServers: [{ name: "fixture", command: "fixture-tool", args: ["original"], env: [] }] };
  const start = () => {
    const pending = spawnRemoteSlot(mux, params, recovery);
    void pending.catch(() => {});
    return pending;
  };
  const child = () => spawn.mock.results.at(-1)!.value;
  const attach = (instance = "one", durable = true) => {
    const next = new Socket(); sockets.push(next); mux.attach(next as never);
    next.deliver({ type: "hello", instanceId: instance, ...(durable ? { capabilities: { durableSlots: true } } : {}) });
    return next;
  };
  owners.push(() => { current = false; });
  return { mux, first, spawn, unlock, recovery, wait, stop, params, start, child, attach,
    cancel: () => { current = false; } };
}

describe("held slot configuration reconnect", () => {
  it("replays a frozen request, ignores the old RPC reply and unlocks once using current host metadata", async () => {
    const h = fixture(); h.first.deliver({ type: "hello", instanceId: "one" });
    const starting = h.start(); const old = h.first.rpc(); h.child().stdin.write("held input");
    h.params.mcpServers[0]!.args[0] = "changed"; h.params.agentId = "changed-agent";
    h.first.close(); await flush();
    expect(h.recovery.waitForReconnect).toHaveBeenCalledWith(expect.objectContaining({ outcomeUnknown: true }), expect.any(Function));
    expect((h.recovery.waitForReconnect.mock.calls[0] as any)[1]()).toBe(false);
    expect(h.unlock).not.toHaveBeenCalled();
    const next = h.attach(); h.wait.release(); await flush();
    expect((h.recovery.waitForReconnect.mock.calls[0] as any)[1]()).toBe(true);
    const retry = next.rpc(); expect(retry.params).toEqual(old.params); expect(retry.agentId).toBe(old.agentId); expect(retry.id).not.toBe(old.id);
    next.deliver({ type: "rpc_reply", id: old.id, ok: true, result: { cwdFallback: { requested: "/synthetic", used: "/stale" } } });
    await flush(); expect(h.unlock).not.toHaveBeenCalled(); expect(next.sent.some(frame => frame.type === "data")).toBe(false);
    next.reply({ projectMcpInjection: true, rung1RecoveryVersion: 1, cwdFallback: { requested: "/synthetic", used: "/current" } });
    const child = await starting;
    expect(child).toBe(h.child()); expect(h.spawn).toHaveBeenCalledTimes(1); expect(h.unlock).toHaveBeenCalledExactlyOnceWith(child.slot);
    expect(child.cwdFallback?.used).toBe("/current"); expect(child.remoteRung1Recovery).toBe(true);
    expect(child.remoteStartupCause).toBeInstanceOf(BridgeUnreachableError);
    expect(child.remoteStartupCause?.outcomeUnknown).toBe(true);
    expect(next.sent.filter(frame => frame.type === "data")).toEqual([{ type: "data", slot: child.slot, data: "held input" }]);
    child.kill();
  });

  it("preserves the first cause while reporting a later lost acknowledgement as unknown", async () => {
    const h = fixture(false), first = gate(), second = gate();
    h.recovery.waitForReconnect.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const starting = h.start().catch(error => error);
    try {
      await flush(); expect(h.recovery.waitForReconnect.mock.calls[0]![0]).toMatchObject({ outcomeUnknown: false });
      const next = h.attach(); first.release(); await flush(); next.close(); await flush();
      expect(h.child().remoteStartupCause).toBe(h.recovery.waitForReconnect.mock.calls[0]![0]);
      expect(h.recovery.waitForReconnect.mock.calls[1]![0]).toMatchObject({ outcomeUnknown: true });
    } finally { h.cancel(); first.release(); second.release(); await starting; }
  });

  it("keeps the real refusal and the preceding unknown acceptance without releasing input", async () => {
    const h = fixture(), starting = h.start().catch(error => error);
    h.first.close(); await flush(); const firstCause = h.recovery.waitForReconnect.mock.calls[0]![0];
    const next = h.attach(); h.wait.release(); await flush();
    next.deliver({ type: "rpc_reply", id: next.rpc().id, ok: false, error: "specific configuration refusal" });
    const error = await starting;
    expect(error.message).toBe("specific configuration refusal"); expect(error.cause).toBe(firstCause);
    expect(firstCause).toMatchObject({ outcomeUnknown: true }); expect(h.unlock).not.toHaveBeenCalled();
    expect(h.spawn).toHaveBeenCalledTimes(1); expect(next.sent.some(frame => frame.type === "data")).toBe(false);
  });

  it.each(["waiting", "reply"] as const)("stops the captured owner at %s without releasing queued input", async boundary => {
    const h = fixture(), starting = h.start().catch(error => error); h.child().stdin.write("never send");
    h.first.close(); await flush();
    const next = h.attach();
    if (boundary === "waiting") h.cancel();
    h.wait.release(); await flush();
    if (boundary === "reply") { h.cancel(); next.reply(); }
    expect(await starting).toBe(h.stop); expect(h.unlock).not.toHaveBeenCalled();
    expect(next.sent.some(frame => frame.type === "data")).toBe(false);
    expect(next.sent.filter(frame => frame.type === "rpc")).toHaveLength(boundary === "waiting" ? 0 : 1);
  });

  it("does not let captured-child cleanup remove a later binding of that numeric slot", async () => {
    const h = fixture(), starting = h.start().catch(error => error), old = h.child();
    h.first.close(); await flush(); (old as any).detach();
    const next = h.attach(); const replacement = h.mux.adopt(old.slot, { allowAppTraffic: true });
    h.wait.release(); await flush();
    const replay = next.sent.find(frame => frame.action === "replayOutput");
    if (replay) next.deliver({ type: "cmd_reply", cmdId: replay.cmdId, payload: { frames: [] } });
    expect((await starting).message).toBe("slot configuration lost its held local owner");
    expect(h.mux.isBound(old.slot)).toBe(true);
    expect(next.sent.filter(frame => frame.type === "kill")).toEqual([]);
    replacement.detach();
  });

  it("fences an inventory snapshot taken before allocation and before the successful unlock", async () => {
    const h = fixture(); const earlier = h.mux.spawn();
    h.first.deliver({ type: "hello", instanceId: "one" });
    const inventory = h.first.sent.find(frame => frame.action === "listSlots")!;
    const starting = h.start(); h.first.reply(); const child = await starting;
    h.first.deliver({ type: "cmd_reply", cmdId: inventory.cmdId, payload: { slots: [], health: [] } });
    await flush(); expect(h.mux.isBound(child.slot)).toBe(true);
    expect(h.first.sent.filter(frame => frame.type === "kill").map(frame => frame.slot)).toEqual([earlier.slot]);
    child.kill();
  });

  it("does not replay an old inventory consumer's output into a replacement binding", async () => {
    const h = fixture(); const old = h.mux.spawn();
    h.first.deliver({ type: "hello", instanceId: "one" });
    const inventory = h.first.sent.find(frame => frame.action === "listSlots")!;
    h.first.deliver({ type: "cmd_reply", cmdId: inventory.cmdId, payload: { slots: [old.slot] } });
    await flush();
    const replay = h.first.sent.find(frame => frame.action === "replayOutput")!;
    old.detach(); const replacement = h.mux.adopt(old.slot, { allowAppTraffic: true });
    const received: string[] = []; replacement.stdout.on("data", chunk => received.push(chunk.toString()));
    h.first.deliver({ type: "cmd_reply", cmdId: replay.cmdId,
      payload: { frames: [{ type: "data", seq: 1, data: "stale consumer output" }] } });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(received).toEqual([]);
    for (const command of h.first.sent.filter(frame => frame.action === "replayOutput" && frame.cmdId !== replay.cmdId)) {
      h.first.deliver({ type: "cmd_reply", cmdId: command.cmdId, payload: { frames: [] } });
    }
    replacement.detach();
  });

  it("keeps held startup through a legacy instance change while reconciling started entries", async () => {
    const h = fixture(); h.first.deliver({ type: "hello", instanceId: "old" }); const started = h.mux.spawn();
    const exits = vi.fn(); started.on("exit", exits);
    const starting = h.start(); const pending = h.child();
    h.first.close(); await flush(); const next = h.attach("new", false); h.wait.release(); await flush();
    expect(exits).toHaveBeenCalledTimes(1); expect(h.mux.isBound(pending.slot)).toBe(true);
    next.reply(); expect(await starting).toBe(pending); expect(h.unlock).toHaveBeenCalledTimes(1); pending.kill();
  });

  it("delegates only the scoped offline allocation wait and keeps the default connect timeout", async () => {
    vi.useFakeTimers(); const h = fixture(false), starting = h.start().catch(error => error);
    await flush(); const scopedError = vi.fn(); h.child().on("error", scopedError);
    const unscoped = h.mux.spawn(), defaultError = vi.fn(); unscoped.on("error", defaultError);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(scopedError).not.toHaveBeenCalled(); expect(defaultError).toHaveBeenCalledTimes(1);
    h.cancel(); h.wait.release(); expect(await starting).toBe(h.stop);
    expect(h.spawn).toHaveBeenCalledTimes(2); expect(h.unlock).not.toHaveBeenCalled(); unscoped.kill();
  });

  it("does not kill or reconfigure when the held-input proof has already been lost", async () => {
    const h = fixture(), starting = h.start().catch(error => error), child = h.child();
    const kill = vi.spyOn(child, "kill");
    h.mux.releaseStdin(child.slot); child.stdin.write("already released input");
    h.first.close(); await flush();
    const next = h.attach(); h.wait.release(); await flush();
    expect((await starting).message).toBe("slot configuration lost its held local owner");
    expect(h.recovery.waitForReconnect).not.toHaveBeenCalled(); expect(kill).not.toHaveBeenCalled();
    expect([...h.first.sent, ...next.sent].filter(frame => frame.type === "kill")).toEqual([]);
    expect(next.sent.some(frame => frame.type === "rpc")).toBe(false);
  });

  it("cannot replay configuration after input has been released", async () => {
    const h = fixture(), starting = h.start(); h.first.reply(); const child = await starting;
    child.stdin.write("initialize input");
    h.first.close(); await flush(); const next = h.attach(); await flush();
    const inventory = next.sent.find(frame => frame.action === "listSlots");
    if (inventory) next.deliver({ type: "cmd_reply", cmdId: inventory.cmdId, payload: { slots: [] } });
    await flush(); expect(h.recovery.waitForReconnect).not.toHaveBeenCalled();
    expect(next.sent.some(frame => frame.type === "rpc")).toBe(false); expect(h.spawn).toHaveBeenCalledTimes(1);
  });
});
