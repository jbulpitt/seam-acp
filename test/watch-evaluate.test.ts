import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateWatch,
  isCommandAllowed,
  type WatchCommandPolicy,
} from "../packages/core/src/core/watch/evaluate.js";
import type { WatchEvent } from "../packages/core/src/core/watch/types.js";

function makeWatch(over: Partial<WatchEvent> = {}): WatchEvent {
  return {
    id: "w",
    platform: "discord",
    channelRef: "t",
    parentRef: null,
    kind: "file",
    spec: "/tmp/x",
    match: null,
    intervalSeconds: 30,
    prompt: "p",
    reason: "",
    mode: "once",
    maxFires: 1,
    fireCount: 0,
    lastCheckedUtc: null,
    lastFiredUtc: null,
    lastObserved: null,
    expiresAtUtc: new Date(Date.now() + 3600_000).toISOString(),
    createdBy: "discord:t",
    correlationId: null,
    createdUtc: new Date().toISOString(),
    ...over,
  };
}

const OFF: WatchCommandPolicy = { enabled: false, allowlist: [] };

describe("evaluateWatch — file source (#60)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-watch-file-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("establishes a baseline on the first check without firing", async () => {
    const p = path.join(dir, "absent.txt");
    const r = await evaluateWatch(makeWatch({ kind: "file", spec: p, lastObserved: null }), OFF);
    expect(r.fired).toBe(false);
    expect(r.observed).toBe("absent");
  });

  it("fires when a watched file appears (absent → exists)", async () => {
    const p = path.join(dir, "build.done");
    const w = makeWatch({ kind: "file", spec: p, lastObserved: "absent" });
    fs.writeFileSync(p, "ok");
    const r = await evaluateWatch(w, OFF);
    expect(r.fired).toBe(true);
    expect(r.observed).toMatch(/^exists:/);
    expect(r.eventText).toContain("changed");
  });

  it("fires on the first check for a file made after the watch (#1373)", async () => {
    const p = path.join(dir, "build.done");
    const w = makeWatch({ kind: "file", spec: p, createdUtc: new Date(Date.now() - 60_000).toISOString() });
    fs.writeFileSync(p, "ok");
    const r = await evaluateWatch(w, OFF);
    expect(r.fired).toBe(true);
    expect(r.eventText).toContain("was created or changed after this watch was made");
  });

  it("only takes a baseline for a file that predates the watch", async () => {
    const p = path.join(dir, "old.txt");
    fs.writeFileSync(p, "ok");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      const r = await evaluateWatch(makeWatch({ kind: "file", spec: p }), OFF);
      expect(r).toMatchObject({ fired: false, observed: expect.stringMatching(/^exists:/) });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not fire when the signature is unchanged", async () => {
    const p = path.join(dir, "steady.txt");
    fs.writeFileSync(p, "hello");
    const baseline = await evaluateWatch(makeWatch({ kind: "file", spec: p }), OFF);
    const again = await evaluateWatch(
      makeWatch({ kind: "file", spec: p, lastObserved: baseline.observed }),
      OFF
    );
    expect(again.fired).toBe(false);
  });
});

describe("evaluateWatch — http source (#60)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fires on a status match (match=status:200)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("body", { status: 200 })
    );
    const r = await evaluateWatch(
      makeWatch({ kind: "http", spec: "https://ci/x", match: "status:200" }),
      OFF
    );
    expect(r.fired).toBe(true);
    expect(r.eventText).toContain("status 200");
  });

  it("does not fire when the status does not match", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 404 }));
    const r = await evaluateWatch(
      makeWatch({ kind: "http", spec: "https://ci/x", match: "status:200" }),
      OFF
    );
    expect(r.fired).toBe(false);
  });

  it("fires on a body regex match", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("status: SUCCESS", { status: 200 })
    );
    const r = await evaluateWatch(
      makeWatch({ kind: "http", spec: "https://ci/x", match: "SUCCESS|FAILED" }),
      OFF
    );
    expect(r.fired).toBe(true);
  });

  it("survives a transient request failure without firing (|| true)", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
    const r = await evaluateWatch(
      makeWatch({ kind: "http", spec: "https://ci/x", match: "status:200", lastObserved: "status:500" }),
      OFF
    );
    expect(r.fired).toBe(false);
    expect(r.error).toBeDefined();
    // Keeps the prior snapshot so a blip doesn't reset change-detection.
    expect(r.observed).toBe("status:500");
  });

  it("default change-detection fires when status+length differs from the baseline", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("longer body now", { status: 200 }));
    const r = await evaluateWatch(
      makeWatch({ kind: "http", spec: "https://ci/x", match: null, lastObserved: "200:5" }),
      OFF
    );
    expect(r.fired).toBe(true);
  });
});

describe("evaluateWatch — command source (D8 guard, #60)", () => {
  it("isCommandAllowed is exact-match only (no prefix escape)", () => {
    const policy: WatchCommandPolicy = { enabled: true, allowlist: ["git status"] };
    expect(isCommandAllowed("git status", policy)).toBe(true);
    expect(isCommandAllowed("git status; rm -rf /", policy)).toBe(false);
    expect(isCommandAllowed("git", policy)).toBe(false);
  });

  it("REFUSES to run when the command flag is OFF", async () => {
    const r = await evaluateWatch(makeWatch({ kind: "command", spec: "echo hi" }), OFF);
    expect(r.fired).toBe(false);
    expect(r.refused).toMatch(/disabled/);
  });

  it("REFUSES to run a command that is not on the allowlist (flag on)", async () => {
    const policy: WatchCommandPolicy = { enabled: true, allowlist: ["echo other"] };
    const r = await evaluateWatch(makeWatch({ kind: "command", spec: "echo hi" }), policy);
    expect(r.fired).toBe(false);
    expect(r.refused).toMatch(/allowlist/);
  });

  it("runs an allowlisted command and fires on non-empty stdout", async () => {
    const policy: WatchCommandPolicy = { enabled: true, allowlist: ["echo fired-event"] };
    const r = await evaluateWatch(makeWatch({ kind: "command", spec: "echo fired-event" }), policy);
    expect(r.fired).toBe(true);
    expect(r.eventText).toBe("fired-event");
  });

  it("does not fire when an allowlisted command produces no stdout", async () => {
    const policy: WatchCommandPolicy = { enabled: true, allowlist: ["true"] };
    const r = await evaluateWatch(makeWatch({ kind: "command", spec: "true" }), policy);
    expect(r.fired).toBe(false);
  });
});

describe("evaluateWatch — a file on another host (#1373)", () => {
  /** Sweep the watch once per host state, carrying the baseline as the manager does.
   *  "present" is a file older than the watch, "fresh" one made after it. */
  async function sweeps(states: Array<"offline" | "missing" | "present" | "fresh">, spec = "/srv/out.txt") {
    let watch = makeWatch({ kind: "file", spec, host: "b",
      createdUtc: new Date(Date.now() - 60_000).toISOString() });
    const results = [];
    for (const state of states) {
      const result = await evaluateWatch(watch, OFF, async (host, file) => {
        expect([host, file]).toEqual(["b", spec]);
        if (state === "offline") throw new Error('bridge "b" is not connected');
        if (state === "missing") return null;
        return { size: 3, mtimeMs: 1000.5, ageMs: state === "fresh" ? 1_000 : 3_600_000 };
      });
      watch = { ...watch, lastObserved: result.observed };
      results.push(result);
    }
    return results;
  }

  it("fires when the file appears on that host", async () => {
    const [baseline, fired] = await sweeps(["missing", "present"]);
    expect(baseline).toMatchObject({ fired: false, observed: "absent" });
    expect(fired).toMatchObject({ fired: true, observed: "exists:3:1000" });
    expect(fired!.eventText).toContain("on b changed: absent");
  });

  it("looks on that host even when the controller has the same path", async () => {
    const [baseline] = await sweeps(["missing"], process.execPath);
    expect(baseline!.observed).toBe("absent");
  });

  it("keeps waiting while the host cannot look, without calling the file missing", async () => {
    const results = await sweeps(["present", "offline", "offline", "present"]);
    expect(results.map((r) => r.fired)).toEqual([false, false, false, false]);
    expect(results[1]).toMatchObject({ observed: "exists:3:1000" });
    expect(results[1]!.error).toContain('bridge "b" is not connected');
  });

  it("fires on the first check that reaches the host if the file is newer than the watch", async () => {
    const [down, fired] = await sweeps(["offline", "fresh"]);
    expect(down!.fired).toBe(false);
    expect(fired).toMatchObject({ fired: true, observed: "exists:3:1000" });
    expect(fired!.eventText).toContain("on b was created or changed after this watch was made");
  });

  it("does not fire for a file that was there before the watch", async () => {
    const results = await sweeps(["present", "present"]);
    expect(results.map((r) => r.fired)).toEqual([false, false]);
  });

  it("does not call a path it cannot read absent", async () => {
    const loop = path.join(os.tmpdir(), `seam-watch-loop-${process.pid}`);
    fs.rmSync(loop, { force: true });
    fs.symlinkSync(loop, loop);
    try {
      const result = await evaluateWatch(makeWatch({ kind: "file", spec: loop, lastObserved: "exists:1:2" }), OFF);
      expect(result).toMatchObject({ fired: false, observed: "exists:1:2" });
      expect(result.error).toContain("ELOOP");
    } finally {
      fs.rmSync(loop, { force: true });
    }
  });

  it("takes its baseline from the first check that reaches the host", async () => {
    const results = await sweeps(["offline", "missing", "present"]);
    expect(results[0]).toMatchObject({ fired: false, observed: null });
    expect(results[2]!.fired).toBe(true);
  });
});
