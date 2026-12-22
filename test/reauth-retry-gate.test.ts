import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { pino } from "pino";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { acceptReauthWait, REAUTH_CHECKING_TEXT } from "../packages/core/src/core/reauth-negotiation.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { provenDead } from "../packages/core/src/core/dispatch/process-owner.js";

afterEach(() => vi.restoreAllMocks());

const ttl = 8 * 60 * 60 * 1000;
async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const checking = `${REAUTH_CHECKING_TEXT} since=2026-12-18T00:00:00.000Z`;

describe("auth confirmation survives runtime lifecycle", () => {
  it.each([false, true])("keeps eight historical checking tasks held after idle loss (retained=%s)", async retained => {
    const h = await savedSessionHost({ authExpired: true, authOutputFirst: true,
      oldAuthDisarm: retained, runtimeIdleTtlMs: ttl });
    const router = h.makeRouter();
    let cardOrdinal = 0;
    const orch = h.makeOrchestrator(router, {
      sendChoiceCard: async (channel: unknown) => ({ channel, id: `auth-card-${++cardOrdinal}` }),
      editChoiceCard: async () => {},
    });
    const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
      dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
    orch.setDispatchWatcher(watcher);
    const requeue = vi.spyOn(watcher, "requeueStale");
    const ids = Array.from({ length: 8 }, (_, i) => `auth-held-${i}`);
    try {
      await watcher.start();
      for (const [i, id] of ids.entries()) {
        await fs.writeFile(path.join(h.root, "auth.failure"), "fixture auth expiry");
        await enqueueDispatchSpec(h.root, { id, target: h.record.channelRef, session: "live",
          location: "fixture", prompt: `DISTINCT-ORIGINAL-${i}`, correlationId: `auth-task-${i}`,
          createdUtc: new Date(Date.now() - 1000 + i).toISOString(), kind: "wake", reportBack: false }, h.store.turnAttempts);
        await watcher.tick();
        expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: 1,
          promptStarted: true, acpSessionId: SAVED_SESSION });
      }
      for (const id of ids) h.store.turnAttempts.markStalled(id, checking);
      const before = ids.map(id => h.store.turnAttempts.get(id)!);
      const arms = h.commands.filter(frame => frame.type === "cmd" && frame.action === "armRung1Recovery");
      const ownedSubmissions = new Map(arms.map(frame => [frame.payload.submissionId, frame.payload]));
      expect(ownedSubmissions.size).toBe(8);
      expect(arms.every(frame => frame.payload.acpSessionId === SAVED_SESSION)).toBe(true);
      expect((await h.requests()).filter(r => r.method === "session/prompt")).toHaveLength(8);
      for (const attempt of before) {
        const arm = ownedSubmissions.get(attempt.submissions![0]!.id)!;
        expect(arm).toBeDefined();
        if (attempt.remoteRecovery) expect(attempt.remoteRecovery).toMatchObject({
          slot: arm.slot, submissionId: arm.submissionId, acpSessionId: SAVED_SESSION });
      }
      expect(before.every(a => a.submissions?.[0]?.failure?.kind === "auth_expired")).toBe(true);
      const runtime = router.getRuntime(h.record.id);
      // An old child cannot disarm a terminal auth failure, so its slot is retired with the ended prompt.
      if (retained) expect(runtime).toBeUndefined();
      else expect(await router.sweepIdleRuntimes(runtime!.lastActivityAtMs + ttl + 1)).toBe(1);
      await orch.reconcileRemoteRecoveries();
      await (orch as any).settleTrackedContinuations();
      await orch.recoverWaitingTurns("fixture");
      expect(requeue).not.toHaveBeenCalled();
      await watcher.tick();
      const restarted = h.makeOrchestrator(router);
      restarted.setDispatchWatcher(watcher);
      await restarted.reconcileRemoteRecoveries();
      await (restarted as any).settleTrackedContinuations();
      expect(requeue).not.toHaveBeenCalled();
      expect((await h.requests()).filter(r => r.method === "session/prompt")).toHaveLength(8);
      for (const [i, id] of ids.entries()) {
        expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: 1,
          stalledReason: checking,
          submissions: before[i]!.submissions, outcome: null, deliveryDone: false });
        expect(h.store.turnAttempts.get(id)?.remoteRecovery).toEqual(before[i]!.remoteRecovery);
      }

      // Sign-in confirmation does not identify an older task in shared history.
      const card = h.store.listOpenChoiceCards("discord", h.record.channelRef)
        .find(card => card.options.some(option => option.payload === `reauth-accept:${ids[0]}`))!;
      expect(card).toBeDefined();
      const replies: string[] = [];
      await (restarted as any).handleChoiceCardInteraction({ kind: "button",
        channel: { platform: "discord", id: h.record.channelRef }, customId: makeChoiceCustomId(card.id, 0),
        messageId: card.messageId, userId: "fixture-user", userName: "Fixture",
        deferUpdate: async () => {}, replyEphemeral: async () => {},
        followUpEphemeral: async (text: string) => { replies.push(text); } });
      expect(replies.join(" ")).toMatch(/shared.*task/i);
      expect(h.store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
      expect(acceptReauthWait(h.store.turnAttempts, ids[0]!)).toBeNull();
      const confirmed = h.store.turnAttempts.get(ids[0]!)!;
      await restarted.reconcileRemoteRecoveries();
      await (restarted as any).settleTrackedContinuations();
      const refusal = await (restarted as any).continueSuspendedTurn(ids[0]!, true);
      expect(refusal).toMatch(/multiple unfinished tasks|shared.*task/i);
      await watcher.tick();
      expect(requeue).not.toHaveBeenCalled();
      expect((await h.requests()).filter(r => r.method === "session/prompt")).toHaveLength(8);
      expect(h.store.turnAttempts.get(ids[0]!)).toMatchObject({ state: "suspended", generation: 1,
        stalledReason: confirmed.stalledReason,
        submissions: before[0]!.submissions, outcome: null, deliveryDone: false });
      expect(h.store.turnAttempts.get(ids[0]!)?.remoteRecovery).toEqual(before[0]!.remoteRecovery);
      for (const id of ids.slice(1, -1)) h.store.turnAttempts.cancel(id, "fixture peer cancelled");
      await restarted.reconcileRemoteRecoveries();
      await watcher.tick();
      expect(requeue).not.toHaveBeenCalled();
      expect(acceptReauthWait(h.store.turnAttempts, ids[0]!)).toBeNull();
      expect(h.store.turnAttempts.get(ids[0]!)).toMatchObject({ state: "suspended", generation: 1,
        stalledReason: checking, submissions: before[0]!.submissions });
      expect(h.store.turnAttempts.get(ids[0]!)?.remoteRecovery).toEqual(before[0]!.remoteRecovery);
      expect((await h.requests()).filter(r => r.method === "session/prompt")).toHaveLength(8);

      // The newest task is still blocked by the one remaining unsettled peer.
      expect(h.store.turnAttempts.canConfirmReauth(ids[7]!)).toBe(false);
      expect(acceptReauthWait(h.store.turnAttempts, ids[7]!)).toBeNull();
      h.store.turnAttempts.cancel(ids[0]!, "fixture peer cancelled");
      expect(h.store.turnAttempts.canConfirmReauth(ids[0]!)).toBe(false);
      expect(h.store.turnAttempts.canConfirmReauth(ids[7]!)).toBe(true);
      expect(acceptReauthWait(h.store.turnAttempts, ids[7]!)).not.toBeNull();
      expect(await (orch as any).continueSuspendedTurn(ids[7]!, true)).toBeNull();
      await watcher.tick();
      await until(() => h.store.turnAttempts.get(ids[7]!)?.state === "completed", "newest shared task did not complete");
      expect(h.store.turnAttempts.get(ids[7]!)).toMatchObject({ state: "completed", generation: 2,
        acpSessionId: SAVED_SESSION });
      const prompts = (await h.requests()).filter(r => r.method === "session/prompt");
      expect(prompts).toHaveLength(9);
      expect(prompts[8].params.sessionId).toBe(SAVED_SESSION);
      expect(prompts[8].params.prompt[0].text).toMatch(/^continue\n/);
      expect(prompts[8].params.prompt[0].text).not.toContain("DISTINCT-ORIGINAL-");
      expect(h.store.turnAttempts.canConfirmReauth(ids[0]!)).toBe(false);
    } finally { watcher.stop(); requeue.mockRestore(); await h.close(); }
  }, 60_000);

  it.each([false, true])("does not probe sign-in with native prompts across timer, reconnect and boot (old checking=%s)", async oldChecking => {
    simulateRetiredOwnerProcess();
    const h = await savedSessionHost({ authFailure: true, authExpired: true, authOutputFirst: true });
    const router = h.makeRouter();
    let orch = h.makeOrchestrator(router);
    let watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
      dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
    orch.setDispatchWatcher(watcher);
    const id = "explicit-auth-after-boot";
    const authFile = path.join(h.root, "auth.failure");
    try {
      await watcher.start();
      await enqueueDispatchSpec(h.root, { id, target: h.record.channelRef, session: "live",
        location: "fixture", prompt: "ORIGINAL-CONTEXT-ONLY-ONCE", createdUtc: new Date().toISOString(),
        kind: "wake", reportBack: false }, h.store.turnAttempts);
      await watcher.tick();
      const held = h.store.turnAttempts.get(id)!;
      expect(held).toMatchObject({ state: "suspended", generation: 1, promptStarted: true, acpSessionId: SAVED_SESSION });
      const reason = oldChecking ? checking : "reauth-waiting: provider authentication expired since=2000-01-01T00:00:00Z";
      h.store.turnAttempts.markStalled(id, reason);
      await fs.writeFile(authFile, "sign-in still fails");
      await orch.reconcileRemoteRecoveries();
      await orch.recoverWaitingTurns("fixture");
      await (orch as any).settleTrackedContinuations();
      watcher.stop(); await watcher.drain(); orch.suspendForRestart();
      h.reconnectController();
      orch = h.makeOrchestrator(router);
      watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
        dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
      orch.setDispatchWatcher(watcher);
      await watcher.start();
      await orch.recoverWaitingTurns("fixture");
      await watcher.tick();
      await (orch as any).settleTrackedContinuations();
      expect(await fs.readFile(authFile, "utf8")).toBe("sign-in still fails");
      expect((await h.requests()).filter(r => r.method === "session/prompt")).toHaveLength(1);
      expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: held.generation,
        stalledReason: reason, remoteRecovery: held.remoteRecovery, submissions: held.submissions, outcome: null });
      const db = (h.store as any).db;
      const owner = JSON.parse(db.prepare("SELECT process_json FROM turn_attempt_owners WHERE id=?").get(held.ownerBoot).process_json);
      expect(provenDead(owner)).toBe(true);

      await fs.rm(authFile);
      expect(acceptReauthWait(h.store.turnAttempts, id)).not.toBeNull();
      expect(await (orch as any).continueSuspendedTurn(id, true)).toBeNull();
      await (orch as any).settleTrackedContinuations();
      await watcher.tick();
      await until(() => h.store.turnAttempts.get(id)?.state === "completed", "explicit post-boot resume did not complete");
      const prompts = (await h.requests()).filter(r => r.method === "session/prompt");
      expect(prompts).toHaveLength(2);
      expect(prompts.map(r => r.params.sessionId)).toEqual([SAVED_SESSION, SAVED_SESSION]);
      expect(prompts[0].params.prompt[0].text).toContain("ORIGINAL-CONTEXT-ONLY-ONCE");
      expect(prompts[1].params.prompt[0].text).toMatch(/^continue\n/);
      expect(prompts[1].params.prompt[0].text).not.toContain("ORIGINAL-CONTEXT-ONLY-ONCE");
      expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "completed", generation: 2, acpSessionId: SAVED_SESSION });
    } finally { watcher.stop(); await watcher.drain(); orch.suspendForRestart(); await h.close(); }
  }, 30_000);

  it("coalesces explicit confirmation for a single exact auth-required owner", async () => {
    const h = await savedSessionHost({ authFailure: true, authOutputFirst: true });
    const orch = h.makeOrchestrator(h.makeRouter());
    const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
      dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
    orch.setDispatchWatcher(watcher);
    const id = "one-explicit-auth-owner";
    try {
      await watcher.start();
      await enqueueDispatchSpec(h.root, { id, target: h.record.channelRef, session: "live",
        location: "fixture", prompt: "ORIGINAL-EXACT-OWNER", createdUtc: new Date().toISOString(),
        kind: "wake", reportBack: false }, h.store.turnAttempts);
      await watcher.tick();
      expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: 1 });
      expect(acceptReauthWait(h.store.turnAttempts, id)).not.toBeNull();
      expect(acceptReauthWait(h.store.turnAttempts, id)).toBeNull();
      expect(await (orch as any).continueSuspendedTurn(id, true)).toBeNull();
      await Promise.all([orch.reconcileRemoteRecoveries(), orch.recoverWaitingTurns("fixture")]);
      await (orch as any).settleTrackedContinuations();
      await watcher.tick();
      await until(() => h.store.turnAttempts.get(id)?.state === "completed", `single owner did not finish: ${JSON.stringify(h.store.turnAttempts.get(id)?.stalledReason)}`);
      expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "completed", generation: 2,
        acpSessionId: SAVED_SESSION, outcome: { status: "completed" } });
      const prompts = (await h.requests()).filter(r => r.method === "session/prompt");
      expect(prompts).toHaveLength(2);
      expect(prompts[0].params.prompt[0].text).toContain("ORIGINAL-EXACT-OWNER");
      expect(prompts[1].params.prompt[0].text).toMatch(/^continue\n/);
      expect(prompts[1].params.prompt[0].text).not.toContain("ORIGINAL-EXACT-OWNER");
      await orch.reconcileRemoteRecoveries();
      await watcher.tick();
      expect((await h.requests()).filter(r => r.method === "session/prompt")).toHaveLength(2);
    } finally { watcher.stop(); await h.close(); }
  }, 30_000);

  it("does not transfer a confirmed task from a controller whose registered process is still alive", async () => {
    const h = await savedSessionHost({ authFailure: true, authExpired: true, authOutputFirst: true });
    const router = h.makeRouter();
    let orch = h.makeOrchestrator(router);
    let watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
      dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
    orch.setDispatchWatcher(watcher);
    const id = "auth-owner-still-live";
    try {
      await watcher.start();
      await enqueueDispatchSpec(h.root, { id, target: h.record.channelRef, session: "live", location: "fixture",
        prompt: "ORIGINAL-LIVE-OWNER", createdUtc: new Date().toISOString(), kind: "wake", reportBack: false }, h.store.turnAttempts);
      await watcher.tick();
      const held = h.store.turnAttempts.get(id)!;
      const owner = JSON.parse((h.store as any).db.prepare("SELECT process_json FROM turn_attempt_owners WHERE id=?").get(held.ownerBoot).process_json);
      expect(provenDead(owner)).toBe(false);
      watcher.stop(); await watcher.drain(); orch.suspendForRestart();
      orch = h.makeOrchestrator(router);
      watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
        dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
      orch.setDispatchWatcher(watcher); await watcher.start();
      expect(acceptReauthWait(h.store.turnAttempts, id)).not.toBeNull();
      expect(await (orch as any).continueSuspendedTurn(id, true)).toBeNull();
      await watcher.tick();
      expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: held.generation,
        ownerBoot: held.ownerBoot, submissions: held.submissions });
      expect((await h.requests()).filter(r => r.method === "session/prompt")).toHaveLength(1);
    } finally { watcher.stop(); await watcher.drain(); orch.suspendForRestart(); await h.close(); }
  }, 30_000);

  it("does not let a stale loss callback release a same-generation auth hold", async () => {
    const h = await savedSessionHost({ authExpired: true, authFailure: true, authOutputFirst: true });
    const orch = h.makeOrchestrator(h.makeRouter());
    const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
      dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
    orch.setDispatchWatcher(watcher);
    const request = vi.spyOn(orch as any, "requestLostRemoteContinuation").mockResolvedValue(undefined);
    try {
      await watcher.start();
      const id = "late-loss-auth";
      await enqueueDispatchSpec(h.root, { id, target: h.record.channelRef, session: "live",
        location: "fixture", prompt: "LATE-LOSS-ORIGINAL", createdUtc: new Date().toISOString(),
        kind: "wake", reportBack: false }, h.store.turnAttempts);
      await watcher.tick();
      h.store.turnAttempts.markStalled(id, "bridge owner was detached");
      const stale = h.store.turnAttempts.get(id)!;
      h.store.turnAttempts.markStalled(id, checking);
      const held = h.store.turnAttempts.get(id)!;
      (orch as any).continueLostRemoteTurn(stale, "late exit callback");
      expect(request).not.toHaveBeenCalled();
      expect(h.store.turnAttempts.get(id)).toMatchObject({ generation: held.generation,
        stalledReason: checking, remoteRecovery: held.remoteRecovery, submissions: held.submissions });
    } finally { watcher.stop(); request.mockRestore(); await h.close(); }
  }, 30_000);
});
