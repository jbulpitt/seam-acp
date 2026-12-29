import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { AgySessionStore } from "../packages/adapters/src/agy-session-store.js";
import { makeAgyProfile } from "../packages/adapters/src/profiles/agy.js";
import type { AgyLaunchRuntime } from "../packages/adapters/src/agy-native-runtime.js";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgyTurnLifecycle } from "../packages/adapters/src/agy-lifecycle.js";
import {
  killProcessDescendants,
  PROCESS_GROUP_REAP_MS,
  observeOwnedProcessGroups,
  ownedProcessGroupAlive,
  registerOwnedProcessGroup,
  registeredProcessGroup,
  terminateProcessGroup,
  type ProcessGroupOwnership,
} from "../packages/adapters/src/process-group.js";

const { ps } = vi.hoisted(() => ({ ps: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), execFileSync: ps,
}));

vi.mock("node:timers/promises", async importOriginal => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});

function inspectionClock() {
  let elapsed = 0;
  const advance = (ms: number) => { elapsed += ms; };
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  vi.mocked(delay).mockImplementation(async ms => { advance(ms ?? 1); });
  return { elapsed: () => elapsed, advance };
}

const timedOutScan = () => Object.assign(new Error("spawnSync /bin/ps ETIMEDOUT"), { code: "ETIMEDOUT" });
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const identity = { pid: 197000901, pgid: 197000901, started: "Tue Oct 13 14:01:05 2026" };
let state: string;
let leaderPresent: boolean;
let started: string;
let members: string;

beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  state = "Z";
  leaderPresent = true;
  started = identity.started;
  members = `${identity.pgid} Z\n197000902 S\n`;
  ps.mockImplementation((_executable: string, args: string[]) => args[0] === "-p"
    ? leaderPresent ? `${identity.pid} 1 ${state} ${identity.pgid} ${started}\n` : ""
    : members);
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  });
});

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  observeOwnedProcessGroups(() => {});
  vi.restoreAllMocks();
  ps.mockReset();
  vi.mocked(delay).mockReset();
});

describe("Darwin owned process-group liveness", () => {
  it("signals only descendants whose start time and ancestry still match", () => {
    const parent = identity.pid + 1;
    const tool = parent + 1;
    const reused = tool + 1;
    const reparented = reused + 1;
    const rows = new Map([
      [identity.pid, `${identity.pid} 1 T ${identity.pgid} ${started}`],
      [parent, `${parent} ${identity.pid} T ${identity.pgid} ${started}`],
      [tool, `${tool} ${parent} T ${tool} ${started}`],
      [reused, `${reused} ${parent} T ${reused} ${started}`],
      [reparented, `${reparented} ${parent} T ${reparented} ${started}`],
    ]);
    ps.mockImplementation((_executable: string, args: string[]) => {
      if (args[0] === "-ax") return [...rows.values()].join("\n");
      const pid = Number(args[1]);
      if (pid === reused) return `${reused} ${parent} T ${reused} Tue Oct 13 14:02:05 2026`;
      if (pid === reparented) return `${reparented} 1 T ${reparented} ${started}`;
      return rows.get(pid) ?? "";
    });
    vi.mocked(process.kill).mockReturnValue(true);
    killProcessDescendants(identity);
    expect(vi.mocked(process.kill).mock.calls).toEqual([[tool, "SIGKILL"], [parent, "SIGKILL"]]);
  });

  it("treats the observed zombie-only group as stopped despite signal-zero EPERM", () => {
    expect(ownedProcessGroupAlive(identity)).toBe(false);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("treats an absent leader and absent group as stopped", () => {
    leaderPresent = false;
    members = "197000902 S\n";
    expect(ownedProcessGroupAlive(identity)).toBe(false);
  });

  it("keeps a live descendant authoritative after the leader becomes a zombie", () => {
    members += `${identity.pgid} S\n`;
    expect(ownedProcessGroupAlive(identity)).toBe(true);
  });

  it("keeps a live descendant authoritative after the leader disappears", () => {
    leaderPresent = false;
    members += `${identity.pgid} S\n`;
    expect(ownedProcessGroupAlive(identity)).toBe(true);
  });

  it("does not signal a reused leader with a different start identity", async () => {
    started = "Tue Oct 13 14:02:05 2026";
    await expect(terminateProcessGroup(identity, 1)).resolves.toBe(true);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("rechecks ownership before sending any signal if the leader scan times out", async () => {
    members = `${identity.pgid} S\n`;
    const scan = ps.getMockImplementation()!;
    const timeout = timedOutScan();
    ps.mockImplementationOnce(() => { throw timeout; }).mockImplementation((executable, args) => {
      started = "Tue Oct 13 14:02:05 2026";
      return scan(executable, args);
    });
    await expect(terminateProcessGroup(identity, 1)).resolves.toBe(true);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("rescans after several timeouts before signalling the confirmed group", async () => {
    const clock = inspectionClock();
    const scan = ps.getMockImplementation()!;
    state = "S";
    members = `${identity.pgid} S\n`;
    let timeouts = 0;
    ps.mockImplementation((executable, args) => {
      if (args[0] === "-ax" && timeouts < 3) {
        expect(process.kill).not.toHaveBeenCalled();
        timeouts++;
        clock.advance(1_000);
        throw timedOutScan();
      }
      return scan(executable, args);
    });
    vi.mocked(process.kill).mockImplementation(() => {
      state = "Z";
      members = `${identity.pgid} Z\n`;
      return true;
    });
    await expect(terminateProcessGroup(identity)).resolves.toBe(true);
    expect(timeouts).toBe(3);
    expect(clock.elapsed()).toBeGreaterThan(3_000);
    expect(process.kill).toHaveBeenCalledExactlyOnceWith(-identity.pgid, "SIGTERM");
  });

  it.each(["first scan", "after SIGTERM"] as const)(
    "throws the original timeout at the per-call limit: %s", async stage => {
      const clock = inspectionClock();
      const original = timedOutScan();
      const scan = ps.getMockImplementation()!;
      state = "S";
      members = `${identity.pgid} S\n`;
      vi.mocked(process.kill).mockReturnValue(true);
      ps.mockImplementation((executable, args) => {
        if (args[0] !== "-ax") return scan(executable, args);
        // Confirm ownership once, after spending half the same call's budget.
        if (stage === "after SIGTERM" && clock.elapsed() >= 5_000 && vi.mocked(process.kill).mock.calls.length === 0) {
          return scan(executable, args);
        }
        const error = clock.elapsed() === 0 ? original : timedOutScan();
        clock.advance(1_000);
        throw error;
      });
      await expect(terminateProcessGroup(identity)).rejects.toBe(original);
      expect(clock.elapsed()).toBeGreaterThanOrEqual(10_000);
      expect(clock.elapsed()).toBeLessThan(11_000);
      expect(vi.mocked(process.kill).mock.calls).toEqual(stage === "after SIGTERM" ? [[-identity.pgid, "SIGTERM"]] : []);
    });
  it("keeps both signal grace periods after timed-out scans", async () => {
    const clock = inspectionClock();
    const graceMs = 100;
    const scan = ps.getMockImplementation()!;
    state = "S";
    members = `${identity.pgid} S\n`;
    const signalTimes: number[] = [];
    const firstGoodScans: number[] = [];
    let timeouts = 0;
    vi.mocked(process.kill).mockImplementation(() => {
      signalTimes.push(clock.elapsed());
      timeouts = 2;
      return true;
    });
    ps.mockImplementation((executable, args) => {
      if (args[0] !== "-ax" || signalTimes.length === 0) return scan(executable, args);
      if (timeouts > 0) {
        timeouts--;
        clock.advance(1_000);
        throw timedOutScan();
      }
      const phase = signalTimes.length - 1;
      firstGoodScans[phase] ??= clock.elapsed();
      if (phase === 1 && clock.elapsed() - firstGoodScans[phase]! >= PROCESS_GROUP_REAP_MS - 20) {
        state = "Z";
        members = `${identity.pgid} Z\n`;
      }
      return scan(executable, args);
    });
    await expect(terminateProcessGroup(identity, graceMs)).resolves.toBe(true);
    expect(vi.mocked(process.kill).mock.calls).toEqual([[-identity.pgid, "SIGTERM"], [-identity.pgid, "SIGKILL"]]);
    expect(signalTimes[1]! - firstGoodScans[0]!).toBeGreaterThanOrEqual(graceMs);
    expect(clock.elapsed() - firstGoodScans[1]!).toBeGreaterThanOrEqual(PROCESS_GROUP_REAP_MS - 20);
  });

  it("does not retry or hide a non-timeout process-table error", async () => {
    const failure = new Error("ps failed");
    ps.mockImplementation((_executable: string, args: string[]) => {
      if (args[0] === "-ax") throw failure;
      return "";
    });
    await expect(terminateProcessGroup(identity)).rejects.toBe(failure);
    expect(delay).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("loads a saved AGY session when the exited catalog probe's first process scan times out", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "seam-agy-ps-"));
    const scan = ps.getMockImplementation()!;
    let slow = true;
    ps.mockImplementation((executable: string, args: string[]) => {
      if (args[0] === "-ax" && slow) {
        slow = false;
        throw timedOutScan();
      }
      return scan(executable, args);
    });
    const child = Object.assign(new EventEmitter(), {
      pid: identity.pid, exitCode: null as number | null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    observeOwnedProcessGroups(() => {});
    const prepare = vi.fn((_args: readonly string[]) => ({ spawn() {
      registerOwnedProcessGroup(child as unknown as ChildProcess);
      setImmediate(() => {
        child.emit("spawn");
        child.stdout.end("fixture-model\tFixture Model\n");
        child.stderr.end();
        child.exitCode = 0;
        child.emit("exit", 0, null);
      });
      return child;
    } }));
    const runtime = { identityKey: cwd, prepare, descriptor: { provenance: { version: "fixture" } } } as unknown as AgyLaunchRuntime;
    const profile = makeAgyProfile({ runtime, dataDir: cwd });
    const agent = new AgentRuntime({ profile, spawnFn: profile.spawn.bind(profile), logger: pino({ level: "silent" }) as any });
    try {
      await new AgySessionStore(path.join(cwd, "agy-sessions.json")).put("saved-session", {
        maxStepIndex: 0, cwd, modelId: "fixture-model",
      });
      await agent.start();
      await expect(agent.loadSession({ sessionId: "saved-session", cwd })).resolves.toMatchObject({ sessionId: "saved-session" });
      expect(prepare.mock.calls[0]?.[0]).toEqual(["models"]);
      expect(slow).toBe(false);
      expect(process.kill).not.toHaveBeenCalled();
    } finally {
      await agent.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("finishes post-output AGY cleanup and releases ownership without a poisoned next turn", async () => {
    const events: ProcessGroupOwnership[] = [];
    observeOwnedProcessGroups(event => events.push(event));
    state = "S";
    members = `${identity.pgid} S\n`;
    const child = Object.assign(new EventEmitter(), {
      pid: identity.pid, exitCode: null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    }) as unknown as ChildProcess;
    vi.mocked(process.kill).mockImplementation((pid, signal) => {
      expect(pid).toBe(-identity.pgid);
      if (signal === 0 && state === "Z") throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      if (signal === "SIGTERM") {
        state = "Z";
        members = `${identity.pgid} Z\n`;
        child.signalCode = "SIGTERM";
        child.emit("exit", null, "SIGTERM");
        child.emit("close", null, "SIGTERM");
      }
      return true;
    });
    registerOwnedProcessGroup(child);
    const run = new AgyTurnLifecycle("completed-agy-turn", 10_000);
    run.attach(child, false, false);
    run.streaming = true;
    child.stdout!.emit("data", Buffer.from("SEAM_PRO_AGY_OK"));
    await expect(run.close()).resolves.toBeUndefined();
    await expect(run.done).resolves.toBeUndefined();
    await expect(run.close()).resolves.toBeUndefined();
    expect(registeredProcessGroup(child)).toBeUndefined();
    expect(events).toEqual([
      { type: "own_group", identity }, { type: "release_group", identity },
    ]);
    expect(process.kill).toHaveBeenCalledExactlyOnceWith(-identity.pgid, "SIGTERM");
  });
});
