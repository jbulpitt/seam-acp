import { describe, it, expect, vi } from "vitest";
import { ParkedPromptManager } from "../packages/core/src/core/parked-prompts/manager.js";
import type { SessionStore } from "../packages/core/src/core/session-store.js";
import type { ParkedPrompt } from "../packages/core/src/core/parked-prompts/types.js";

const silentLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
} as any;

function makeParked(over: Partial<ParkedPrompt> = {}): ParkedPrompt {
  return {
    id: "park-1",
    platform: "discord",
    channelRef: "thread-1",
    parentRef: "channel-1",
    location: "mac",
    kind: "bridge_offline",
    prompt: "hello",
    authorId: "u1",
    authorName: "Alex",
    noticeMessageId: "m1",
    attachments: [],
    createdUtc: "2026-08-18T00:00:00.000Z",
    ...over,
  };
}

function makeStore(initial: ParkedPrompt[]) {
  const rows = new Map(initial.map((p) => [p.id, p]));
  const deletes: string[] = [];
  const store = {
    listParked: () => [...rows.values()],
    deleteParked: (id: string) => {
      deletes.push(id);
      rows.delete(id);
    },
  } as unknown as SessionStore;
  return { store, rows, deletes };
}

function makeHub(opts: { ready: Set<string>; emit?: (fn: (id: string) => void) => void }) {
  const listeners: Array<(id: string) => void> = [];
  opts.emit?.( (id) => {
    for (const l of listeners) l(id);
  });
  return {
    isBridgeReady: (id: string) => opts.ready.has(id),
    onBridgeReady: (listener: (bridgeId: string) => void) => {
      listeners.push(listener);
      return () => {
        const i = listeners.indexOf(listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
}

describe("ParkedPromptManager (#88)", () => {
  it("drain waits for a fire admitted before stop", async () => {
    const { store } = makeStore([makeParked()]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const m = new ParkedPromptManager({
      store,
      hub: makeHub({ ready: new Set(["mac"]) }),
      onFire: async () => gate,
      logger: silentLogger,
    });
    const fire = m.fireLocation("mac");
    m.stop();
    let drained = false;
    const drain = m.drain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    release();
    await Promise.all([fire, drain]);
    expect(drained).toBe(true);
  });

  it("retains the row until the handoff consumes it", async () => {
    const parked = makeParked();
    const { store, rows, deletes } = makeStore([parked]);
    const onFire = vi.fn(async (p: ParkedPrompt, consume: () => void) => {
      expect(rows.has(p.id)).toBe(true);
      consume();
      expect(rows.has(p.id)).toBe(false);
    });
    const m = new ParkedPromptManager({
      store,
      hub: makeHub({ ready: new Set(["mac"]) }),
      onFire,
      logger: silentLogger,
    });
    await m.fireLocation("mac");
    expect(onFire).toHaveBeenCalledTimes(1);
    expect(deletes).toEqual(["park-1"]);
  });

  it("keeps a failed admission for the next ready event", async () => {
    const { store, rows } = makeStore([makeParked()]);
    const onFire = vi.fn().mockRejectedValueOnce(new Error("SQL unavailable"))
      .mockImplementation(async (_parked, consume) => consume());
    const m = new ParkedPromptManager({ store, hub: makeHub({ ready: new Set(["mac"]) }), onFire, logger: silentLogger });
    await m.fireLocation("mac");
    expect(rows.has("park-1")).toBe(true);
    await m.fireLocation("mac");
    expect(rows.size).toBe(0);
    expect(onFire).toHaveBeenCalledTimes(2);
  });

  it("retains a handoff deferred because its thread became busy", async () => {
    const { store, rows } = makeStore([makeParked()]);
    const m = new ParkedPromptManager({
      store, hub: makeHub({ ready: new Set(["mac"]) }), onFire: async () => {}, logger: silentLogger,
    });
    await m.fireLocation("mac");
    expect(rows.has("park-1")).toBe(true);
  });

  it("does not fire when the host is not ready", async () => {
    const { store, deletes } = makeStore([makeParked()]);
    const onFire = vi.fn(async () => {});
    const m = new ParkedPromptManager({
      store,
      hub: makeHub({ ready: new Set() }),
      onFire,
      logger: silentLogger,
    });
    await m.fireLocation("mac");
    expect(onFire).not.toHaveBeenCalled();
    expect(deletes).toEqual([]);
  });

  it("rehydrate fires only rows whose host is already ready", async () => {
    const { store } = makeStore([
      makeParked({ id: "a", channelRef: "t1", location: "mac" }),
      makeParked({ id: "b", channelRef: "t2", location: "office" }),
    ]);
    const fired: string[] = [];
    const m = new ParkedPromptManager({
      store,
      hub: makeHub({ ready: new Set(["mac"]) }),
      onFire: async (p, consume) => {
        fired.push(p.id);
        consume();
      },
      logger: silentLogger,
    });
    await m.rehydrate();
    expect(fired).toEqual(["a"]);
  });

  it("delivers by the host the row would run on now, not the one it was parked for", async () => {
    const { store } = makeStore([
      makeParked({ id: "moved", channelRef: "t1", location: "office" }),
      makeParked({ id: "left", channelRef: "t2", location: "mac" }),
    ]);
    const fired: string[] = [];
    const m = new ParkedPromptManager({
      store,
      hub: makeHub({ ready: new Set(["mac"]) }),
      hostOf: (p) => p.channelRef === "t1" ? "mac" : "office",
      onFire: async (p, consume) => {
        fired.push(p.id);
        consume();
      },
      logger: silentLogger,
    });
    await m.fireLocation("mac");
    expect(fired).toEqual(["moved"]);
  });

  it("onBridgeReady delivers parked rows for that host", async () => {
    const { store } = makeStore([makeParked()]);
    let emit!: (id: string) => void;
    const hub = makeHub({
      ready: new Set(),
      emit: (fn) => {
        emit = fn;
      },
    });
    const fired: string[] = [];
    const m = new ParkedPromptManager({
      store,
      hub: {
        isBridgeReady: (id) => id === "mac",
        onBridgeReady: hub.onBridgeReady,
      },
      onFire: async (p, consume) => {
        fired.push(p.id);
        consume();
      },
      logger: silentLogger,
    });
    m.start();
    emit("mac");
    await new Promise((r) => setImmediate(r));
    expect(fired).toEqual(["park-1"]);
    m.stop();
  });

  it("does not fire a row whose thread is still busy (#89)", async () => {
    const parked = makeParked({ kind: "user_queue" });
    const { store, rows, deletes } = makeStore([parked]);
    const onFire = vi.fn(async () => {});
    const m = new ParkedPromptManager({
      store,
      hub: makeHub({ ready: new Set(["mac"]) }),
      onFire,
      logger: silentLogger,
      isChannelBusy: (id) => id === "thread-1",
    });
    await m.fireLocation("mac");
    expect(onFire).not.toHaveBeenCalled();
    expect(deletes).toEqual([]);
    expect([...rows.keys()]).toEqual(["park-1"]);
  });

  it("fires a busy-skipped row once the thread is free", async () => {
    const parked = makeParked({ kind: "user_queue" });
    const { store } = makeStore([parked]);
    const busy = new Set(["thread-1"]);
    const fired: string[] = [];
    const m = new ParkedPromptManager({
      store,
      hub: makeHub({ ready: new Set(["mac"]) }),
      onFire: async (p, consume) => {
        fired.push(p.id);
        consume();
      },
      logger: silentLogger,
      isChannelBusy: (id) => busy.has(id),
    });
    await m.fireLocation("mac");
    expect(fired).toEqual([]);
    busy.delete("thread-1");
    await m.fireLocation("mac");
    expect(fired).toEqual(["park-1"]);
  });

  it("skips a second overlapping fireLocation for the same host", async () => {
    const parked = makeParked();
    const { store } = makeStore([parked]);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started = 0;
    const m = new ParkedPromptManager({
      store,
      hub: makeHub({ ready: new Set(["mac"]) }),
      onFire: async (_row, consume) => {
        started += 1;
        await gate;
        consume();
      },
      logger: silentLogger,
    });
    const first = m.fireLocation("mac");
    await new Promise((r) => setImmediate(r));
    await m.fireLocation("mac");
    release();
    await first;
    expect(started).toBe(1);
  });

  it("delivers a row that arrives while a pass for its host is still running", async () => {
    const { store, rows } = makeStore([makeParked()]);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fired: string[] = [];
    const m = new ParkedPromptManager({
      store,
      hub: makeHub({ ready: new Set(["mac"]) }),
      onFire: async (row, consume) => {
        fired.push(row.id);
        await gate;
        consume();
      },
      logger: silentLogger,
    });
    const first = m.fireLocation("mac");
    await new Promise((r) => setImmediate(r));
    rows.set("park-2", makeParked({ id: "park-2", channelRef: "thread-2" }));
    await m.fireLocation("mac");
    release();
    await first;
    expect(fired).toEqual(["park-1", "park-2"]);
  });
});
