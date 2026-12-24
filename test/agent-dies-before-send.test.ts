/** A turn whose agent exits before its prompt is sent recovers instead of staying active (#1430). */
import { promises as fs } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

describe("an agent that exits before its prompt is sent", () => {
  it.each(["before the arm is answered", "as the prompt arrives"] as const)("gets the original sent again (%s)", async when => {
    const h = await savedSessionHost({ ...executables, promptGate: true, recoverySleep: async () => {} });
    cleanups.push(() => h.close());
    simulateRetiredOwnerProcess();
    const slots = h.slots as any;
    let killed = false;
    /** Kills the agent once, and returns after its exit has reached the controller. */
    const kill = async () => {
      killed = true;
      const pid = Number((await fs.readFile(`${h.root}/agent.pids`, "utf8")).trim().split("\n").at(-1));
      process.kill(pid, "SIGKILL");
      await new Promise(resolve => setTimeout(resolve, 1_000));
    };
    const arm = slots.armRecovery.bind(slots);
    const write = slots.writeInput.bind(slots);
    if (when === "before the arm is answered") slots.armRecovery = async (...args: unknown[]) => {
      const result = await arm(...args);
      if (!killed) await kill();
      return result;
    };
    else slots.writeInput = async (slot: number, data: string) => {
      if (!killed && data.includes('"session/prompt"')) await kill();
      return write(slot, data);
    };

    const router = h.makeRouter();
    const orch = h.makeOrchestrator(router, {
      sendPanel: async (channel: unknown) => ({ channel, id: "working-card" }),
      findMessageByNonce: async () => ({ status: "absent" }),
      editMessage: async () => {},
    });
    (orch as any).config.SEAM_TURN_RESUME_ENABLED = true;
    orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
      markSessionBridge: () => {} } as any);
    await orch.loadPlugins();
    const watcher = createRuntimeDispatchWatcher({ attempts: h.store.turnAttempts, dataDir: h.root,
      logger: pino({ level: "silent" }) as any, resumeEnabled: true, pollMs: 200, runtime: orch as any });
    orch.setDispatchWatcher(watcher);
    cleanups.push(() => { watcher.stop(); orch.suspendForRestart(); });
    const run = (orch.handleIncomingMessage({ messageId: "1430-typed",
      channel: { platform: "discord", id: h.record.channelRef }, authorId: "fixture-user",
      authorName: "Fixture", authorIsBot: false, text: "ORIGINAL-WORK" } as any) as Promise<void>).catch(() => {});

    const prompts = async () => (await h.requests().catch(() => []))
      .filter(row => row.method === "session/prompt").map(row => row.params.prompt[0].text as string);
    await vi.waitFor(async () => expect(await prompts()).toHaveLength(1), { timeout: 20_000 });
    await h.releasePrompt();
    await vi.waitFor(() => expect(h.store.turnAttempts.get("inbound-1430-typed")?.outcome)
      .toMatchObject({ status: "completed" }), { timeout: 20_000 });
    await run;
    expect(await prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK")]);
  }, 60_000);
});
