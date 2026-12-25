// A setting saved while a turn waits for sign-in, then the sign-in click. Real
// router, sessiond and adapter-child; the provider is a fixture.
import { promises as fs } from "node:fs";
import path from "node:path";
import { pino } from "pino";
import { afterAll, beforeAll, expect, vi } from "vitest";
import { savedSessionHost, SAVED_SESSION } from "./saved-session-recovery.js";
import { prepareSessionExecutables } from "./saved-session-executables.js";
import { createRuntimeDispatchWatcher } from "../../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../../packages/core/src/core/dispatch/types.js";
import { ScheduledPromptManager } from "../../packages/core/src/core/scheduled-prompts/manager.js";
import { makeChoiceCustomId } from "../../packages/core/src/core/choice/types.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
/** Bundles the bridge's processes once per file; run from source, each start compiles them again. */
export function useSessionExecutables(): void {
  beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
  afterAll(async () => { await executables?.close(); });
}

const WAKE_ID = "44444444-4444-4444-8444-444444444444";
// A click right after a restart, and one after the boot sweep has reattached the kept process.
// "rolled": the bridge restarted too, as in a release, and reports what its kept processes retain.
export const RESTARTS = ["restarted", "swept", "rolled", "rolled-swept"] as const;

export async function parkThenSave(source: "message" | "wake" | "schedule" | "handoff",
  saved: "nothing" | "folder" | "model" | "effort" | "agent" | "newSessionModel",
  apply = saved !== "agent", restart?: typeof RESTARTS[number], broken?: "load" | "host", keptLink = false, toolRan = false, autoResume = false) {
  const h = await savedSessionHost({ ...executables, authFailure: true, metaEffort: true, otherAgent: true, models: ["newer"],
    promptGate: true, authToolFirst: toolRan });
  // Released up front: the fixture answers any prompt it is sent after sign-in.
  await h.releasePrompt();
  const cards: string[] = [];
  // The fixture gives a codex model change a new session; on claude it keeps the conversation.
  if (saved === "model" && !apply && !restart) throw new Error("model cases apply");
  if (saved === "model") h.store.upsert({ ...h.record, agentId: "claude" });
  // As the real hub: a bridge with no socket is not ready.
  let away = false;
  const readyListeners = new Set<(id: string) => void>();
  const hostAway = () => { h.disconnectBridge(); away = true; };
  const hostBack = (reconnect = true) => {
    away = false;
    if (reconnect) h.reconnectController();
    for (const listener of [...readyListeners]) listener("fixture");
  };
  const boot = () => {
  const router = h.makeRouter();
  const orch = h.makeOrchestrator(router, {
    sendChoiceCard: async (channel: unknown, card: { panel: unknown }) => {
      cards.push(JSON.stringify(card.panel));
      return { channel, id: `card-${cards.length}` };
    },
    editChoiceCard: async () => {},
  });
  const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
    dataDir: h.root, logger: pino({ level: "silent" }), pollMs: 1_000_000 });
  orch.setDispatchWatcher(watcher);
  orch.setBridgeHub({ isBridgeReady: () => !away, muxFor: () => h.mux, markSessionBridge: () => {},
    onBridgeReady: (listener: (id: string) => void) => { readyListeners.add(listener); return () => readyListeners.delete(listener); } } as any);
  (orch as any).config.bridgePresets = new Map([["fixture", {}]]);
  (orch as any).config.SEAM_TURN_RESUME_ENABLED = autoResume;
  return { router, orch, watcher };
  };
  let { router, orch, watcher } = boot();
  const sweep = async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    orch.sweepUnownedSlots("fixture");
    await vi.advanceTimersByTimeAsync(90_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(router.hasRuntime(h.record.id)).toBe(true), { timeout: 10_000 });
  };
  if (keptLink) {
    // The bridge does not answer the disarm, so the park keeps the attempt's link to its process.
    const sendCmd = h.mux.sendCmd.bind(h.mux);
    vi.spyOn(h.mux, "sendCmd").mockImplementation(async (action, payload, timeout) =>
      action === "disarmRung1Recovery" ? { disarmed: false } : sendCmd(action, payload, timeout));
  }
  await watcher.start();
  if (source === "schedule") {
    const now = new Date().toISOString();
    h.store.upsertScheduled({ id: "signin-schedule", platform: "discord", channelRef: h.record.channelRef,
      parentRef: null, name: "fixture", promptText: "ORIGINAL-SIGNIN", cron: "0 * * * *", timezone: "UTC",
      model: null, cwd: null, targetChannel: null, outputType: "messages", sessionMode: "live", enabled: true,
      catchupSeconds: 0, legacyAttachmentCount: 0, createdBy: "fixture-user", createdUtc: now, updatedUtc: now,
      lastRunUtc: null, lastStatus: null, nextRunUtc: null });
    await orch.runScheduledPrompt("signin-schedule").catch(() => {});
  } else if (source === "message") {
    await (orch as any).handleIncomingMessage({ messageId: "signin-message",
      channel: { platform: "discord", id: h.record.channelRef },
      authorId: "fixture-user", authorIsBot: false, text: "ORIGINAL-SIGNIN" }).catch(() => {});
  } else {
    // The handoff tool records this row, and a report is only routed for a recorded dispatch.
    if (source === "handoff") h.store.recordDelegation({ id: WAKE_ID, kind: "handoff",
      sourceRef: "caller-thread", targetRef: h.record.channelRef });
    await enqueueDispatchSpec(h.root, { id: WAKE_ID, target: h.record.channelRef, session: "live", location: "fixture",
      prompt: "ORIGINAL-SIGNIN", createdUtc: new Date().toISOString(),
      ...(source === "handoff" ? { kind: "handoff", returnTo: "caller-thread" } : { kind: "wake", reportBack: false }) },
    h.store.turnAttempts);
    await watcher.tick();
  }
  await watcher.drain();
  const id = source === "wake" || source === "handoff" ? WAKE_ID : h.store.turnAttempts.list("suspended")[0]!.id;
  expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", acpSessionId: SAVED_SESSION,
    stalledReason: expect.stringMatching(/^reauth-waiting:/) });
  expect(!!h.store.turnAttempts.get(id)!.remoteRecovery).toBe(keptLink);
  if (keptLink) vi.mocked(h.mux.sendCmd).mockRestore();

  const moved = path.join(h.root, "moved");
  await fs.mkdir(moved);
  const record = h.store.get(h.record.id)!;
  const before = router.describeConfig(record);
  if (saved === "folder") h.store.upsert({ ...record, repoPath: moved });
  else if (saved === "nothing") {}
  else if (saved === "agent") h.store.upsert({ ...record, agentId: "claude" });
  else h.store.upsert({ ...record, configJson: h.store.writeConfig({ ...h.store.readConfig(record),
    ...(saved === "effort" ? { reasoningEffort: "high" } : { model: "newer" }) }) });
  // Not applying leaves the change saved only, as after a restart.
  if (apply) await router.applySavedRuntimeSelection(h.store.get(record.id)!, before, true);
  // So that the process kept across the restart is one with the saved settings.
  if (apply && restart) await router.getOrStartRuntime(h.store.get(record.id)!);
  // As a release does: the agent process stays, the change queued for it is dropped.
  let scheduler: ScheduledPromptManager | undefined;
  const reboot = async (opts: { rolled?: boolean; away?: boolean } = {}) => {
    // Its listeners stay on the shared store, but an exited process posts nothing.
    (orch as any).adapter.sendMessage = async (channel: unknown) => ({ channel, id: "exited-boot" });
    watcher.stop();
    scheduler?.stop();
    readyListeners.clear();
    await router.disposeAll();
    h.reconnectController(true);
    away = false;
    if (opts.rolled) await h.restartBridge();
    if (opts.away) hostAway();
    // Every boot is this process, so record the earlier ones as exited.
    const db = (h.store as unknown as { db: import("better-sqlite3").Database }).db;
    for (const row of db.prepare("SELECT id, process_json FROM turn_attempt_owners").all() as Array<{ id: string; process_json: string }>) {
      db.prepare("UPDATE turn_attempt_owners SET process_json=? WHERE id=?")
        .run(JSON.stringify({ ...JSON.parse(row.process_json), start: "0" }), row.id);
    }
    ({ router, orch, watcher } = boot());
  };
  // In the order index.ts starts them. Boot recovery waits for an absent host, so don't block on it.
  let closed = false;
  const start = async () => {
    const booted = orch;
    const started = watcher.start();
    const scheduled = () => {
      scheduler = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }),
        resolveExecution: row => orch.scheduleExecution(row),
        reconcileOverlap: (pending, next, row) => orch.reconcileScheduledOverlap(pending, next, row),
        onFire: (scheduleId, occurrence) => orch.runScheduledPrompt(scheduleId, occurrence) });
      orch.setScheduledManager(scheduler);
      scheduler.start();
    };
    return { started: started.then(async () => {
      // A replaced boot is a dead process; it must not act when its wait settles late.
      if (closed || orch !== booted) return;
      await booted.reconcileRemoteRecoveries();
      if (source === "schedule") scheduled();
    }) };
  };
  // A restart keeps the agent process and drops the change that was queued for it.
  if (restart) {
    await reboot({ rolled: restart.startsWith("rolled") });
    await watcher.start();
    await orch.reconcileRemoteRecoveries();
    // 90s after the bridge is ready.
    if (restart.endsWith("swept")) await sweep();
  }
  await fs.rm(path.join(h.root, "auth.failure"), { force: true });
  if (broken === "load") await fs.writeFile(path.join(h.root, "load.failure"), "fixture outage");
  if (broken === "host") hostAway();
  const sent = (await h.requests()).length;
  const parkedCards = cards.length;

  const replies: string[] = [];
  const signIn = h.store.listOpenChoiceCards("discord", h.record.channelRef)[0]!;
  // A change that starts a new session has already closed the card.
  if (signIn) await (orch as any).handleChoiceCardInteraction({ kind: "button",
    channel: { platform: "discord", id: h.record.channelRef }, customId: makeChoiceCustomId(signIn.id, 0),
    messageId: "card-1", userId: "fixture-user", userName: "Fixture", deferUpdate: async () => {},
    replyEphemeral: async () => {}, followUpEphemeral: async (text: string) => { replies.push(text); },
    showModal: async () => {} });
  await watcher.tick();
  await watcher.drain();
  await (orch as any).settleTrackedContinuations();

  const rows = (await h.requests()).slice(sent);
  const prompts = rows.filter(row => row.method === "session/prompt" && JSON.stringify(row).includes("ORIGINAL-SIGNIN"));
  return { h, orch, sweep, sent, watcher, id, moved, rows, prompts, replies, newCards: cards.slice(parkedCards),
    hostBack, reboot, start, now: () => ({ orch, router, watcher }),
    attempt: h.store.turnAttempts.get(id)!,
    async close() { closed = true; watcher.stop(); scheduler?.stop(); await h.close(); } };
}
