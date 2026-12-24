/** A reset ends a running handoff: done record, card and one report to the caller (#1445). */
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

const ID = "1445-handoff";
const CALLER = "caller-thread";

async function host() {
  const h = await savedSessionHost({ ...executables, promptGate: true });
  cleanups.push(() => h.close());
  simulateRetiredOwnerProcess();
  /** Every state the handoff's card has shown. */
  const cards: string[] = [];
  const card = (channel: any, panel: any) => {
    if (channel.id === h.record.channelRef) cards.push(`${panel.title} ${JSON.stringify(panel.fields)}`);
  };

  async function boot() {
    const router = h.makeRouter([CALLER]);
    const orch = h.makeOrchestrator(router, {
      sendPanel: async (channel: any, panel: any) => { card(channel, panel); return { channel, id: "working-card" }; },
      editPanel: async (ref: any, panel: any) => { card(ref.channel, panel); },
      findMessageByNonce: async () => ({ status: "absent" }),
      editMessage: async () => {},
    });
    (orch as any).config.SEAM_TURN_RESUME_ENABLED = true;
    let connected = true;
    const ready = new Set<(location: string) => void>();
    orch.setBridgeHub({ isBridgeReady: () => connected, muxFor: () => connected ? h.mux : undefined,
      onBridgeReady: (listener: (location: string) => void) => { ready.add(listener); return () => ready.delete(listener); },
      markSessionBridge: () => {} } as any);
    await orch.loadPlugins();
    const watcher = createRuntimeDispatchWatcher({ attempts: h.store.turnAttempts, dataDir: h.root,
      logger: pino({ level: "silent" }) as any, resumeEnabled: true, pollMs: 100, runtime: orch as any });
    orch.setDispatchWatcher(watcher);
    cleanups.push(() => { watcher.stop(); orch.suspendForRestart(); });
    return { router, orch, watcher,
      disconnect() { connected = false; },
      connect() { connected = true; for (const listener of [...ready]) listener("fixture"); } };
  }

  const prompts = async () => (await h.requests().catch(() => []))
    .filter(row => row.method === "session/prompt").map(row => row.params.prompt[0].text as string);
  const reports = async () => (await prompts()).filter(text => text.includes("<seam-report-back"));
  const done = () => fs.readFile(path.join(h.root, "dispatch", "done", `${ID}.json`), "utf8")
    .then(text => JSON.parse(text)).catch(() => undefined);

  /** A handoff running and held at its prompt. */
  async function running(overrides: Record<string, unknown> = {}) {
    const controller = await boot();
    controller.watcher.start();
    await enqueueDispatchSpec(h.root, { id: ID, target: h.record.channelRef, prompt: "HANDOFF-WORK",
      session: "live", kind: "handoff", returnTo: CALLER, reportBack: true, stream: true,
      correlationId: "1445-correlation", createdUtc: new Date().toISOString(), ...overrides }, h.store.turnAttempts);
    await vi.waitFor(async () => expect(await prompts()).toHaveLength(1), { timeout: 30_000 });
    await vi.waitFor(() => expect(h.store.turnAttempts.get(ID)?.remoteRecovery).toBeTruthy());
    return controller;
  }

  async function restart(controller: Awaited<ReturnType<typeof boot>>) {
    controller.watcher.stop();
    controller.orch.suspendForRestart();
    await controller.router.disposeAll();
    // A real restart ends the process, so nothing it registered hears what follows.
    (h.store.turnAttempts as any).settledListeners.clear();
    h.reconnectController(true);
    return boot();
  }

  const reset = (controller: Awaited<ReturnType<typeof boot>>) =>
    controller.orch.resetChannel({ platform: "discord", id: h.record.channelRef });

  return { h, boot, running, restart, reset, prompts, reports, done, cards,
    release: () => h.releasePrompt() };
}

const quiet = () => new Promise(resolve => setTimeout(resolve, 2_000));

/** Cancelled everywhere it is shown or recorded. */
async function expectCancelled(t: Awaited<ReturnType<typeof host>>) {
  await vi.waitFor(async () => expect(await t.done()).toBeTruthy(), { timeout: 30_000 });
  await quiet();
  expect(t.h.store.turnAttempts.get(ID)?.state).toBe("cancelled");
  expect(await t.done()).toMatchObject({ status: "failed", returnTo: CALLER });
  expect(t.h.store.getDelegation(ID)?.status).toBe("failed");
  expect(t.cards.at(-1)).toContain("Cancelled");
  expect(t.cards.at(-1)).not.toContain("Working");
}

async function expectCancelledAndReportedOnce(t: Awaited<ReturnType<typeof host>>) {
  await vi.waitFor(async () => expect(await t.reports()).toHaveLength(1), { timeout: 30_000 });
  await expectCancelled(t);
  expect(await t.reports()).toEqual([expect.stringContaining("replaced the bound ACP session")]);
}

/** Restarted, with the thread reset while re-adoption still waits for the bridge. */
async function resetBeforeAdoption(t: Awaited<ReturnType<typeof host>>, overrides: Record<string, unknown> = {}) {
  const next = await t.restart(await t.running(overrides));
  next.disconnect();
  await next.orch.recoverInterruptedTurns();
  next.watcher.start();
  // Long enough for startup's own card repairs to be done, as it was on staging.
  await quiet();
  await t.reset(next);
  next.connect();
  return next;
}

describe("a reset of a thread running a handoff", () => {
  it("ends it, shows it and reports once, with no restart", async () => {
    const t = await host();
    await t.reset(await t.running());
    await expectCancelledAndReportedOnce(t);
  }, 90_000);

  it("does the same before a restarted controller has re-adopted it", async () => {
    const t = await host();
    const next = await resetBeforeAdoption(t);
    await expectCancelledAndReportedOnce(t);
    // Another restart sends nothing more.
    const last = await t.restart(next);
    await last.orch.recoverInterruptedTurns();
    last.watcher.start();
    await quiet();
    expect(await t.reports()).toHaveLength(1);
  }, 90_000);

  it("ends it and sends nothing when the caller asked for no report", async () => {
    const t = await host();
    await resetBeforeAdoption(t, { reportBack: false });
    await expectCancelled(t);
    expect(await t.reports()).toEqual([]);
  }, 90_000);

  it("breaks a chain at the reset hop and tells its origin once", async () => {
    const t = await host();
    t.h.store.createChain({ id: "1445-chain", hops: [], originRef: CALLER });
    await resetBeforeAdoption(t, { kind: "forward", chainId: "1445-chain", returnTo: undefined, reportBack: undefined });
    const results = async () => (await t.prompts()).filter(text => text.includes("<seam-chain-result"));
    await vi.waitFor(async () => expect(await results()).toHaveLength(1), { timeout: 30_000 });
    await quiet();
    expect(await results()).toEqual([expect.stringContaining("replaced the bound ACP session")]);
  }, 90_000);

  it("does the same after a restarted controller has re-adopted it", async () => {
    const t = await host();
    const next = await t.restart(await t.running());
    await next.orch.recoverInterruptedTurns();
    next.watcher.start();
    await vi.waitFor(() => expect((next.orch as any).remoteAdoptionFinishers.has(ID)).toBe(true), { timeout: 30_000 });
    await t.reset(next);
    await expectCancelledAndReportedOnce(t);
  }, 90_000);

  it("leaves a handoff nobody reset to finish, with its one report", async () => {
    const t = await host();
    const next = await t.restart(await t.running());
    await next.orch.recoverInterruptedTurns();
    next.watcher.start();
    await vi.waitFor(() => expect((next.orch as any).remoteAdoptionFinishers.has(ID)).toBe(true), { timeout: 30_000 });
    await quiet();
    expect(t.h.store.turnAttempts.get(ID)?.state).toBe("suspended");
    await t.release();
    await vi.waitFor(async () => expect(await t.reports()).toHaveLength(1), { timeout: 30_000 });
    expect(t.h.store.turnAttempts.get(ID)?.outcome).toMatchObject({ status: "completed" });
  }, 90_000);
});
