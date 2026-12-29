/** Disposing a bridge-hosted runtime ends when its child is gone, not after the whole 3s.
 *  Real router, sessiond and adapter-child; the provider is a fixture. */
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

const slowExitAgent = fileURLToPath(new URL("./fixtures/slow-exit-acp-agent.mjs", import.meta.url));

async function running(options: { agentFixture?: string } = {}) {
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
    const started = Date.now();

    // "sigterm": the bridge said it was gone before the 3s limit.
    expect(await runtime.disposeWithOutcome()).toBe("sigterm");

    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  });

  it("reports an unconfirmed stop when the bridge can't answer and sends no second kill", async () => {
    const { h, runtime, child } = await running();
    const kill = vi.spyOn(child, "kill");
    h.disconnectBridge();
    const started = Date.now();

    expect(await runtime.disposeWithOutcome()).toBe("unconfirmed");

    expect(Date.now() - started).toBeGreaterThanOrEqual(3_000);
    expect(kill.mock.calls).toEqual([["SIGTERM"]]);
  }, 15_000);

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
