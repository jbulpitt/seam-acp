/** A redeploy while an unsent prompt waits for its bridge sends the original, once (#1407). */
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

/** A host whose bridge drops as the first recovery arm reaches it.
 * `landed`: the child got that arm before the reply was lost. */
async function host(landed = false) {
  const h = await savedSessionHost({ ...executables, promptGate: true });
  cleanups.push(() => h.close());
  // The fixture agent finishes a turn only once its gate is open.
  await h.releasePrompt();
  // Both controllers run in this process; the first must count as exited.
  simulateRetiredOwnerProcess();
  const arm = h.slots.armRecovery.bind(h.slots);
  vi.spyOn(h.slots, "armRecovery").mockImplementationOnce(async (slot, input) => {
    const armed = landed ? await arm(slot, input) : undefined;
    h.disconnectBridge();
    return armed as never;
  });
  const prompts = async () => (await h.requests().catch(() => []))
    .filter(row => row.method === "session/prompt").map(row => row.params.prompt[0].text as string);

  /** One controller lifetime. */
  async function boot() {
    const router = h.makeRouter();
    const orch = h.makeOrchestrator(router, {
      sendPanel: async (channel: unknown) => ({ channel, id: "working-card" }),
      findMessageByNonce: async () => ({ status: "absent" }),
    });
    (orch as any).config.SEAM_TURN_RESUME_ENABLED = true;
    orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
      markSessionBridge: () => {} } as any);
    await orch.loadPlugins();
    const watcher = createRuntimeDispatchWatcher({ attempts: h.store.turnAttempts, dataDir: h.root,
      logger: pino({ level: "silent" }) as any, resumeEnabled: true, pollMs: 200, runtime: orch as any });
    orch.setDispatchWatcher(watcher);
    cleanups.push(() => watcher.stop());
    return { router, orch, watcher };
  }

  const waiting = (id: string) => vi.waitFor(() => expect(h.store.turnAttempts.get(id)?.submissions?.at(-1))
    .toMatchObject({ outcome: "not_sent" }), { timeout: 10_000 });

  /** What `index.ts` does on SIGTERM, then the next controller's bridge socket. */
  async function redeploy(old: Awaited<ReturnType<typeof boot>>, id: string) {
    old.watcher.stop();
    old.orch.suspendForRestart();
    await old.router.disposeAll();
    expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", promptStarted: false });
    expect(await prompts()).toEqual([]);
    h.reconnectController(true);
    return boot();
  }

  async function sentOnce(id: string) {
    await vi.waitFor(() => expect(h.store.turnAttempts.get(id)?.state).toBe("completed"), { timeout: 15_000 });
    const sent = await prompts();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("ORIGINAL-WORK");
    expect(sent[0]).not.toMatch(/^continue\b/);
  }

  return { h, boot, waiting, redeploy, sentOnce };
}

describe.each([false, true])("a redeploy during the wait for the bridge (arm had landed: %s)", landed => {
  it("sends a typed message once", async () => {
    const t = await host(landed);
    const first = await t.boot();
    const message = { messageId: "1407-typed", channel: { platform: "discord", id: t.h.record.channelRef },
      authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: "ORIGINAL-WORK" };
    const now = new Date().toISOString();
    t.h.store.admitInbound({ ...message, platform: "discord", channelRef: t.h.record.channelRef,
      parentRef: null, sessionRecordId: t.h.record.id, attachments: [], createdUtc: now });
    t.h.store.claimInbound(message.messageId, 0, now);
    const id = `inbound-${message.messageId}`;
    const run = ((first.orch as any).handleIncomingMessageInner(message) as Promise<void>).catch(() => {});
    await t.waiting(id);
    const next = await t.redeploy(first, id);
    await run;
    await next.orch.recoverInterruptedTurns();
    await t.sentOnce(id);
  }, 40_000);

  it("sends a dispatch once", async () => {
    const t = await host(landed);
    const first = await t.boot();
    const id = "1407-dispatch";
    await enqueueDispatchSpec(t.h.root, { id, target: t.h.record.channelRef, prompt: "ORIGINAL-WORK",
      session: "live", kind: "handoff", stream: false, createdUtc: new Date().toISOString() },
    t.h.store.turnAttempts);
    await first.watcher.start({ waitForInitialDispatches: false });
    await t.waiting(id);
    const next = await t.redeploy(first, id);
    // Its admission barrier runs the boot recovery.
    await next.watcher.start({ waitForInitialDispatches: false });
    await t.sentOnce(id);
  }, 40_000);
});
