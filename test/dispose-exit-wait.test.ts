/** Disposing a bridge-hosted runtime waits for the holder to confirm the process is gone.
 *  Real router, sessiond and adapter-child; the provider is a fixture. */
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readSessiondProcessIdentity } from "../packages/bridge/src/sessiond-server.js";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

const ignoreTermAgent = fileURLToPath(new URL("./fixtures/ignore-term-acp-agent.mjs", import.meta.url));
const slowExitAgent = fileURLToPath(new URL("./fixtures/slow-exit-acp-agent.mjs", import.meta.url));

async function running(options: Pick<NonNullable<Parameters<typeof savedSessionHost>[0]>, "agentFixture" | "writerLock"> = {}) {
  const h = await savedSessionHost({ ...executables, ...options });
  cleanups.push(() => h.close());
  const runtime = await h.makeRouter().getOrStartRuntime(h.record);
  const child = (runtime as any).child;
  const exit = vi.fn();
  child.on("exit", exit);
  return { h, runtime, child, exit };
}

describe("disposing a bridge-hosted runtime", () => {
  it("ends when the bridge says the child is gone, without raising an exit", async () => {
    const { runtime, exit } = await running();

    expect(await runtime.disposeWithOutcome()).toBe("sigterm");

    expect(exit).not.toHaveBeenCalled();
  });

  it("returns only once a slow agent's process is gone", async () => {
    const { h, runtime } = await running({ agentFixture: slowExitAgent });
    const pid = Number((await fs.readFile(path.join(h.root, "agent.pids"), "utf8")).trim().split("\n").at(-1));

    expect(await runtime.disposeWithOutcome()).toBe("sigterm");

    expect(await fs.readFile(path.join(h.root, "agent.pids.saved"), "utf8")).toBe("session saved");
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  }, 20_000);

  it("force-stops a TERM-ignoring process before restarting the saved session", async () => {
    const { h, runtime, child } = await running({ agentFixture: ignoreTermAgent });
    const pidFile = path.join(h.root, "agent.pids");
    const pid = Number((await fs.readFile(pidFile, "utf8")).trim());
    const owner = readSessiondProcessIdentity(pid);
    try {
      const started = Date.now();
      const outcome = await runtime.disposeWithOutcome();
      const stopMs = Date.now() - started;
      const replacement = await h.makeRouter().getOrStartRuntime(h.record);
      const rows = (await h.client.listSlots()).health;
      expect(await fs.readFile(pidFile + ".term", "utf8")).toContain(String(pid));
      expect({ oldAlive: rows.find(row => row.slot === child.slot)?.alive, reattached: replacement.getSlot() === child.slot })
        .toEqual({ oldAlive: false, reattached: false });
      expect(outcome).toBe("sigkill");
      expect(stopMs).toBeLessThan(12_000);
      expect(readSessiondProcessIdentity(pid)).toBeUndefined();
    } finally {
      if (owner && readSessiondProcessIdentity(pid)?.started === owner.started) process.kill(pid, "SIGKILL");
    }
  }, 25_000);

  it("waits for a stopping writer even after a fresh controller and bridge bind", async () => {
    const { h, runtime, child } = await running({ agentFixture: slowExitAgent, writerLock: true });
    const stop = runtime.dispose();
    // Once the stop is recorded, replace both control-plane bindings.
    await vi.waitFor(async () => {
      expect((await h.client.listSlots()).health.find(row => row.slot === child.slot))
        .toMatchObject({ alive: true, stopping: true });
    });
    h.reconnectController(true);
    await h.restartBridge();
    const replacement = await h.makeRouter().getOrStartRuntime(h.record);
    expect(replacement.getSlot()).not.toBe(child.slot);
    expect(await fs.readFile(path.join(h.root, "agent.pids.saved"), "utf8")).toBe("session saved");
    expect((await h.requests()).filter(row => row.method === "session/load")).toHaveLength(2);
    await stop;
  }, 25_000);

  it("still waits out the limit when the bridge can't answer", async () => {
    const { h, runtime } = await running();
    h.disconnectBridge();
    const started = Date.now();

    expect(await runtime.disposeWithOutcome()).toBe("unconfirmed");

    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
  }, 20_000);

  it("does not wait for a child that had already exited", async () => {
    const { h, runtime, exit } = await running();
    const pids = (await fs.readFile(path.join(h.root, "agent.pids"), "utf8")).trim().split("\n");
    process.kill(Number(pids.at(-1)), "SIGKILL");
    await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 10_000 });
    const started = Date.now();

    await runtime.disposeWithOutcome();

    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("raises no exit for a slot killed under a handle that is still bound", async () => {
    const { h, child, exit } = await running();
    const killed = vi.fn();
    child.onKilled(killed);

    h.mux.sendFrame({ slot: child.slot, type: "kill" });
    await vi.waitFor(() => expect(killed).toHaveBeenCalled(), { timeout: 10_000 });

    expect(exit).not.toHaveBeenCalled();
  });
});
