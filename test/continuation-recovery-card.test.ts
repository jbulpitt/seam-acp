import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { dispatchDirs } from "../packages/core/src/core/dispatch/types.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { makeChoiceCustomId, type ChoiceCard } from "../packages/core/src/core/choice/types.js";
import type { TurnAttempt } from "../packages/core/src/core/dispatch/attempt-store.js";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";
import { parkedTurnChoiceSpec } from "../packages/core/src/core/parked-turn-card.js";

let dir: string;
let store: SessionStore;
const watchers: DispatchWatcher[] = [];
const id = "refused-continuation";
const reason = "session/load rejected: recorded conversation is unavailable";

function controller(platform = "discord") {
  const orch = Object.create(Orchestrator.prototype) as any;
  const watcher = new DispatchWatcher({ dataDir: dir, logger: pino({ level: "silent" }),
    attempts: store.turnAttempts, onDispatch: async () => ({ output: "NEXT-ONLY", stopReason: "end_turn" }) });
  watchers.push(watcher);
  Object.assign(orch, {
    store, dispatchWatcher: watcher, logger: pino({ level: "silent" }),
    config: { DATA_DIR: dir, REPOS_ROOT: dir, DISCORD_ALLOWED_USER_IDS: new Set(["operator"]),
      SEAM_CONFIG_ADMIN_USER_IDS: new Set(["operator"]), channelPresets: new Map(), threadPresets: new Map() },
    router: { ensureSessionRecord: ({ channelRef }: any) => store.getByChannel(platform, channelRef) },
    remoteAdoptionWaiters: new Map(), remoteAdoptionFinishers: new Map(),
    adapter: { isAllowedUser: (_platform: string, user: string) => user === "operator",
      sendMessage: vi.fn(async () => ({ id: "plain-notice" })),
      sendChoiceCard: vi.fn(async (channel: unknown) => ({ channel, id: "recovery-message" })),
      editChoiceCard: vi.fn(async () => {}),
      getThreadLiveState: async () => ({ locked: false, archived: false }) },
    liveTurnInventory: vi.fn(async () => []),
    stopLingeringSlot: vi.fn(async () => true),
  });
  return orch;
}

function parked(platform = "discord"): TurnAttempt {
  const now = new Date().toISOString();
  store.upsert({ id: `${platform}:worker`, platform, channelRef: "worker", parentRef: "parent",
    agentId: "codex", acpSessionId: "recorded-acp", createdUtc: now, updatedUtc: now,
    repoPath: dir, configJson: "{}" });
  store.turnAttempts.registerOwner("fixture-boot");
  const a = store.turnAttempts.claim({ id, target: "worker", targetPlatform: platform,
    session: "live", kind: "handoff", prompt: "ORIGINAL-NOT-REPLAYED", createdUtc: now },
  executionIdentity({ agent: "codex", location: "fixture", session: "live", model: "synthetic", cwd: dir }), "fixture-boot");
  store.turnAttempts.bind(a, "recorded-acp");
  store.turnAttempts.startPrompt(a);
  store.turnAttempts.markStalled(id, reason);
  return store.turnAttempts.get(id)!;
}

async function refusal(orch: any, attempt: TurnAttempt) {
  const resume = vi.spyOn(orch, "resumeTurnManually").mockResolvedValue(`Cannot resume \`${id}\` — ${reason}.`);
  try {
    await orch.requestLostRemoteContinuation(attempt, { version: 1, location: "fixture", slot: 1,
      submissionId: "original-submission", acpSessionId: "recorded-acp", delegatedUtc: attempt.updatedUtc });
  } finally { resume.mockRestore(); }
  orch.stopLingeringSlot.mockClear();
  return store.listOpenChoiceCards(attempt.spec.targetPlatform ?? "discord", "worker")[0]!;
}

function swapConversation(recordId: string, next: string): void {
  expect(store.compareAndSwapAcpSession(recordId, store.get(recordId)!.acpSessionId, next,
    { source: "test", cause: "synthetic conversation change" })).toBe(true);
}

function click(card: ChoiceCard, optionIndex: number) {
  return { kind: "button", channel: { platform: card.platform, id: card.channelRef, parentId: "parent" },
    customId: makeChoiceCustomId(card.id, optionIndex), messageId: card.messageId,
    userId: "operator", userName: "Operator", deferUpdate: vi.fn(async () => {}),
    replyEphemeral: vi.fn(async () => {}), followUpEphemeral: vi.fn(async () => {}) };
}

function otherActive(attempt: TurnAttempt): TurnAttempt {
  const other = store.turnAttempts.claim({ ...attempt.spec, id: "unrelated-current-work", prompt: "CURRENT_ONLY" },
    attempt.identity, attempt.ownerBoot);
  store.turnAttempts.bind(other, store.getByChannel(attempt.spec.targetPlatform ?? "discord", attempt.spec.target)!.acpSessionId);
  store.turnAttempts.startPrompt(other);
  return store.turnAttempts.get(other.id)!;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-recovery-card-"));
  store = new SessionStore(path.join(dir, "seam.db"));
});
afterEach(() => {
  for (const watcher of watchers.splice(0)) watcher.stop();
  store.close(); fs.rmSync(dir, { recursive: true, force: true }); vi.useRealTimers();
});

describe("refused automatic continuation controls", () => {
  it.each(["discord", "google-chat"])("keeps a saved legacy Resume/Cancel card usable on %s", async platform => {
    const orch = controller(platform), attempt = parked(platform);
    const posted = await orch.publishChoiceCard(store.get(`${platform}:worker`),
      parkedTurnChoiceSpec(attempt.id, reason, { resume: "Resume", cancel: "Cancel" }));
    expect(posted.ok).toBe(true);
    const card = store.getChoiceCard(posted.choiceId)!;
    store.close(); store = new SessionStore(path.join(dir, "seam.db"));
    const next = controller(platform);
    await next.handleChoiceCardInteraction(click(card, 1));
    expect(store.turnAttempts.get(attempt.id)?.state).toBe("cancelled");
    expect(store.get(`${platform}:worker`)?.acpSessionId).toBe("recorded-acp");
    expect(store.getChoiceCard(card.id)?.status).not.toBe("open");
  });

  it.each(["deleted", "locked"])("settles a target that becomes %s during the real boot bridge wait without a click", async state => {
    const attempt = parked(), orch = controller();
    const origin = "1543323221439414374";
    store.upsert({ ...store.get("discord:worker")!, id: `discord:${origin}`, channelRef: origin, acpSessionId: "origin-acp" });
    const spec = { ...attempt.spec, returnTo: origin, reportBack: true, location: "fixture" };
    store.turnAttempts.claim(spec, attempt.identity, attempt.ownerBoot, "dispatch", true);
    store.turnAttempts.markStalled(id, "bridge detached");
    store.recordDelegation({ id, kind: "handoff", sourceRef: origin, targetRef: "worker", worker: null,
      promptPreview: "ORIGINAL-NOT-REPLAYED", correlationId: null, status: "interrupted" });
    for (const directory of Object.values(dispatchDirs(dir))) fs.mkdirSync(directory, { recursive: true });
    Object.assign(orch.config, { SEAM_TURN_RESUME_ENABLED: true });
    orch.recoverScheduledOutput = async () => {};
    orch.recoverInboundOutput = async () => {};
    let ready = false, changed = false;
    let announce!: (location: string) => void, entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    orch.bridgeHub = { isBridgeReady: () => ready, markSessionBridge: () => {},
      onBridgeReady: (listener: (location: string) => void) => { announce = listener; entered(); return () => {}; } };
    orch.adapter.getThreadLiveState = async (channel: { id: string }) => channel.id === "worker" && changed
      ? state === "deleted" ? undefined : { locked: true, archived: false }
      : { locked: false, archived: false };
    const recovery = orch.recoverInterruptedTurns();
    await waiting;
    changed = true; ready = true; announce("fixture");
    await recovery;
    expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
    expect(orch.adapter.sendChoiceCard).not.toHaveBeenCalled();
    const report = store.getReportBackByCorrelation(id);
    expect(report).toMatchObject({ kind: "report_back", targetRef: origin });
    expect(store.turnAttempts.get(report!.id)?.spec.prompt).toContain(state);
    expect(store.listRecentDelegations(20).filter(row => row.kind === "report_back")).toHaveLength(1);
  });

  it.each(["discord", "google-chat"])("replaces the plain warning with one durable %s card", async platform => {
    const attempt = parked(platform), orch = controller(platform);
    const card = await refusal(orch, attempt);
    expect(card).toBeDefined();
    expect(card.options.map(option => option.label)).toEqual(["Resume", "Rebuild", "Stop"]);
    expect(card.body).toContain(reason);
    expect(card.body).toContain("Resume continues this interrupted attempt in its existing conversation");
    expect(card.body).toContain("Rebuild starts a new conversation from this thread's history and stops this interrupted attempt");
    expect(card.body).toContain("Anything only the old session knew is lost");
    expect(card.body).toContain("Stop cancels only this interrupted attempt");
    expect(orch.adapter.sendMessage).not.toHaveBeenCalled();
    await Promise.all([orch.postContinuationRecoveryCard(attempt, reason), orch.postContinuationRecoveryCard(attempt, reason)]);
    expect(orch.adapter.sendChoiceCard).toHaveBeenCalledOnce();
    expect(orch.adapter.sendChoiceCard.mock.calls[0][0]).toMatchObject({ platform, id: "worker" });
    expect(orch.choiceNeedsHuman(card)).toBe(true);
  });

  it("Resume authorizes only the recorded suspended dispatch without a new prompt", async () => {
    const orch = controller(), card = await refusal(orch, parked());
    const requeue = vi.spyOn(orch.dispatchWatcher, "requeueStale");
    const evt = click(card, 0);
    await orch.handleChoiceCardInteraction(evt);
    expect(requeue).toHaveBeenCalledOnce();
    expect(requeue.mock.calls[0].slice(0, 2)).toEqual([id, true]);
    expect(store.turnAttempts.get(id)).toMatchObject({ acpSessionId: "recorded-acp", generation: 1,
      spec: { prompt: "ORIGINAL-NOT-REPLAYED" } });
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringMatching(/continu/i));
    expect(store.getChoiceCard(card.id)?.status).not.toBe("open");
  });

  it.each(["discord", "google-chat"])("keeps #1243's concrete lookup cause on the %s recovery card", async platform => {
    const orch = controller(platform), attempt = parked(platform);
    const exact = vi.spyOn(orch, "interruptedRow");
    const actions = vi.spyOn(orch, "resolveInterruptedRowActions");
    vi.spyOn(orch, "collectInterruptedRows").mockRejectedValue(new Error("unrelated history must not be loaded"));
    const error = new Error("synthetic platform lookup failed temporarily");
    orch.adapter.getThreadLiveState = async () => { throw error; };
    await orch.postContinuationRecoveryCard(attempt, reason);
    const card = store.listOpenChoiceCards(platform, "worker")[0]!;
    expect(card?.body).toContain(error.message);
    expect(card?.options.map(option => option.label)).toEqual(["Resume", "Rebuild", "Stop"]);
    expect(store.turnAttempts.get(id)?.state).toBe("suspended");
    expect(exact).toHaveBeenCalledWith(id, attempt.spec.target);
    expect(actions).toHaveBeenCalledOnce();
  });

  it.each(["discord", "google-chat"])("Rebuild uses the shared history path on %s, then retires this attempt", async platform => {
    const orch = controller(platform), card = await refusal(orch, parked(platform));
    const rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord").mockImplementation(async (...args: any[]) => {
      args[0].assertCurrent();
      const record = store.get(`${platform}:worker`)!;
      swapConversation(record.id, "rebuilt-acp");
      return { newSessionId: "rebuilt-acp", attachment: { attached: true, reason: "swapped" } };
    });
    const evt = click(card, 1);
    await orch.handleChoiceCardInteraction(evt);
    expect(rebuild).toHaveBeenCalledOnce();
    expect(rebuild.mock.calls[0][0]).toMatchObject({ channel: { platform, id: "worker" },
      observedAtStart: "recorded-acp", attachIntent: "attach" });
    expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
    expect(store.get(`${platform}:worker`)?.acpSessionId).toBe("rebuilt-acp");
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringMatching(/rebuilt/i));
    expect(store.getChoiceCard(card.id)?.status).not.toBe("open");
  });

  it("Stop uses existing cancellation and does not alter the bound conversation", async () => {
    const orch = controller(), card = await refusal(orch, parked());
    const cancel = vi.spyOn(orch, "cancelTurnManually");
    await orch.handleChoiceCardInteraction(click(card, 2));
    expect(cancel).toHaveBeenCalledOnce();
    expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
    expect(store.get("discord:worker")?.acpSessionId).toBe("recorded-acp");
    expect(orch.adapter.editChoiceCard.mock.calls.at(-1)?.[1]).toMatchObject({ disabled: true, hideButtons: true });
  });

  it.each([true, false])("Stop settles the exact handoff and respects reportBack=%s", async reportBack => {
    const attempt = parked(), orch = controller(), origin = "1543323221439414374";
    store.upsert({ ...store.get("discord:worker")!, id: `discord:${origin}`, channelRef: origin, acpSessionId: "caller-acp" });
    const spec = { ...attempt.spec, returnTo: origin, reportBack };
    store.turnAttempts.claim(spec, attempt.identity, attempt.ownerBoot, "dispatch", true);
    store.turnAttempts.markStalled(id, reason);
    store.recordDelegation({ id, kind: "handoff", sourceRef: origin, targetRef: "worker", worker: null,
      promptPreview: "ORIGINAL-NOT-REPLAYED", correlationId: null, status: "interrupted" });
    for (const directory of Object.values(dispatchDirs(dir))) fs.mkdirSync(directory, { recursive: true });
    const card = await refusal(orch, store.turnAttempts.get(id)!);
    await orch.handleChoiceCardInteraction(click(card, 2));
    await orch.handleChoiceCardInteraction(click(card, 2));
    const stopped = store.turnAttempts.get(id)!;
    expect(stopped.state).toBe("cancelled");
    expect(stopped.outcome?.error).toContain("stopped by operator");
    const report = store.getReportBackByCorrelation(id);
    if (reportBack) {
      expect(report).toMatchObject({ kind: "report_back", targetRef: origin });
      expect(store.turnAttempts.get(report!.id)?.spec.prompt).toContain("stopped by operator");
      expect(store.turnAttempts.get(report!.id)?.spec.prompt).not.toContain("ORIGINAL-NOT-REPLAYED");
      expect(store.listRecentDelegations(20).filter(row => row.kind === "report_back")).toHaveLength(1);
    } else expect(report).toBeNull();
    expect(store.getDelegation(id)?.status).toBe("failed");
    // The ordinary watcher can admit the next item after this exact park is settled.
    store.turnAttempts.admit({ ...spec, id: "next-work", prompt: "NEXT-ONLY", reportBack: false });
    await orch.dispatchWatcher.start();
    orch.dispatchWatcher.stop();
    expect(store.turnAttempts.get("next-work")?.state).toBe("completed");
  });

  it("Stop settles a scheduled occurrence through the existing live-marker path", async () => {
    const prior = parked(), orch = controller(), now = new Date().toISOString();
    const row: ScheduledPrompt = { id: "schedule", platform: "discord", channelRef: "worker", parentRef: "parent",
      name: "Synthetic recovery", promptText: "ORIGINAL-NOT-REPLAYED", cron: "0 9 * * *", timezone: "UTC", model: null,
      cwd: null, targetChannel: null, outputType: "messages", sessionMode: "live", catchupSeconds: 0,
      enabled: false, legacyAttachmentCount: 0, createdBy: "operator", createdUtc: now, updatedUtc: now,
      lastRunUtc: null, lastStatus: null, nextRunUtc: null, pinnedSessionId: null };
    store.upsertScheduled(row);
    store.scheduledOccurrences.reserve({ id: "scheduled-park", scheduledFor: now }, row);
    const attempt = store.turnAttempts.claim({ ...prior.spec, id: "scheduled-park", kind: "scheduled" },
      prior.identity, prior.ownerBoot, "schedule");
    store.turnAttempts.bind(attempt, "recorded-acp");
    store.turnAttempts.startPrompt(attempt);
    store.turnAttempts.markStalled(attempt.id, reason);
    store.turnAttempts.cancel(prior.id);
    delete orch.liveTurnInventory;
    await orch.postContinuationRecoveryCard(store.turnAttempts.get(attempt.id)!, reason);
    const card = store.listOpenChoiceCards("discord", "worker")[0]!;
    await orch.handleChoiceCardInteraction(click(card, 2));
    expect(store.turnAttempts.get(attempt.id)?.state).toBe("cancelled");
    expect(store.scheduledOccurrences.get(attempt.id)?.settled).toBe(true);
    expect(store.get("discord:worker")?.acpSessionId).toBe("recorded-acp");
  });

  it.each([0, 1, 2])("a concurrent double click of action %s has only one effect", async index => {
    const orch = controller(), card = await refusal(orch, parked());
    const resume = vi.spyOn(orch, "continueSuspendedTurn").mockResolvedValue(null);
    const rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord").mockResolvedValue({
      newSessionId: "new", attachment: { attached: true, reason: "swapped" } });
    const cancel = vi.spyOn(orch, "cancelTurnManually");
    await Promise.all([orch.handleChoiceCardInteraction(click(card, index)), orch.handleChoiceCardInteraction(click(card, index))]);
    expect([resume.mock.calls.length, rebuild.mock.calls.length, cancel.mock.calls.length][index]).toBe(1);
    expect(store.getChoiceCard(card.id)?.clickCount).toBe(1);
  });

  it.each(["recovered", "cancelled", "new-generation"])("a %s binding makes an old click inert", async change => {
    const orch = controller(), attempt = parked(), card = await refusal(orch, attempt);
    if (change === "cancelled") store.turnAttempts.cancel(id);
    if (change === "recovered" || change === "new-generation") {
      store.turnAttempts.claim(attempt.spec, attempt.identity, attempt.ownerBoot, "dispatch", true);
      if (change === "new-generation") store.turnAttempts.markStalled(id, reason);
    }
    const before = store.turnAttempts.get(id);
    const resume = vi.spyOn(orch, "continueSuspendedTurn"), cancel = vi.spyOn(orch, "cancelTurnManually");
    const rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord");
    const evt = click(card, 2);
    await orch.handleChoiceCardInteraction(evt);
    expect(resume).not.toHaveBeenCalled(); expect(cancel).not.toHaveBeenCalled(); expect(rebuild).not.toHaveBeenCalled();
    expect(store.turnAttempts.get(id)).toEqual(before);
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringMatching(/already|changed|no longer|replaced/i));
    expect(store.getChoiceCard(card.id)?.status).not.toBe("open");
  });

  describe.each(["discord", "google-chat"])("%s temporary recovery refusals", platform => {
    it.each([0, 1])("action %s leaves controls unused while busy and works after the other turn finishes", async action => {
      const orch = controller(platform), attempt = parked(platform), card = await refusal(orch, attempt);
      const before = store.turnAttempts.get(id);
      const other = otherActive(attempt);
      const resume = vi.spyOn(orch, "continueSuspendedTurn").mockResolvedValue(null);
      const rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord").mockImplementation(async (...args: any[]) => {
        args[0].assertCurrent();
        swapConversation(`${platform}:worker`, "rebuilt-acp");
        return { newSessionId: "rebuilt-acp", attachment: { attached: true, reason: "swapped" } };
      });
      const busy = click(card, action);
      await orch.handleChoiceCardInteraction(busy);
      expect(busy.followUpEphemeral).toHaveBeenCalledWith(expect.stringMatching(/another turn is running/i));
      expect(store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
      expect(resume).not.toHaveBeenCalled(); expect(rebuild).not.toHaveBeenCalled();
      expect(store.turnAttempts.get(id)).toEqual(before);
      expect(store.turnAttempts.get(other.id)).toEqual(other);
      store.turnAttempts.complete(other, { id: other.id, target: "worker", status: "completed", output: "CURRENT_DONE" });
      await orch.handleChoiceCardInteraction(click(card, action));
      expect(action === 0 ? resume : rebuild).toHaveBeenCalledOnce();
      expect(store.getChoiceCard(card.id)?.clickCount).toBe(1);
    });

    it("Stop cancels only the suspended attempt while another turn is active", async () => {
      const orch = controller(platform), attempt = parked(platform), card = await refusal(orch, attempt);
      const other = otherActive(attempt);
      const resume = vi.spyOn(orch, "continueSuspendedTurn"), rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord");
      await orch.handleChoiceCardInteraction(click(card, 2));
      expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
      expect(store.turnAttempts.get(other.id)).toEqual(other);
      expect(store.get(`${platform}:worker`)?.acpSessionId).toBe("recorded-acp");
      expect(resume).not.toHaveBeenCalled(); expect(rebuild).not.toHaveBeenCalled();
      expect(orch.stopLingeringSlot).not.toHaveBeenCalled();
    });

    it("a changed conversation keeps Resume/Rebuild refused but Stop available", async () => {
      const orch = controller(platform), attempt = parked(platform), card = await refusal(orch, attempt);
      swapConversation(`${platform}:worker`, "new-conversation");
      const other = otherActive(attempt);
      const resume = vi.spyOn(orch, "continueSuspendedTurn"), rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord");
      for (const action of [0, 1]) {
        const evt = click(card, action);
        await orch.handleChoiceCardInteraction(evt);
        expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringMatching(/conversation has changed/i));
        expect(store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
      }
      await orch.handleChoiceCardInteraction(click(card, 2));
      expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
      expect(store.turnAttempts.get(other.id)).toEqual(other);
      expect(store.get(`${platform}:worker`)?.acpSessionId).toBe("new-conversation");
      expect(resume).not.toHaveBeenCalled(); expect(rebuild).not.toHaveBeenCalled();
    });

    it("boot refresh keeps a busy card open and a later click works", async () => {
      const first = controller(platform), attempt = parked(platform), card = await refusal(first, attempt);
      const other = otherActive(attempt);
      store.close(); store = new SessionStore(path.join(dir, "seam.db"));
      const next = controller(platform);
      await next.refreshContinuationRecoveryCards();
      expect(store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
      expect(next.adapter.sendChoiceCard).not.toHaveBeenCalled();
      const resume = vi.spyOn(next, "continueSuspendedTurn").mockResolvedValue(null);
      await next.handleChoiceCardInteraction(click(card, 0));
      expect(resume).not.toHaveBeenCalled();
      expect(store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
      store.turnAttempts.complete(other, { id: other.id, target: "worker", status: "completed", output: "CURRENT_DONE" });
      await next.handleChoiceCardInteraction(click(card, 0));
      expect(resume).toHaveBeenCalledOnce();
    });

    it("a later sign-in park keeps pointing to its separate sign-in card", async () => {
      const orch = controller(platform), card = await refusal(orch, parked(platform));
      store.turnAttempts.markStalled(id, "reauth-waiting: provider authentication expired");
      const before = store.turnAttempts.get(id), cancel = vi.spyOn(orch, "cancelTurnManually");
      await orch.refreshContinuationRecoveryCards();
      const evt = click(card, 2);
      await orch.handleChoiceCardInteraction(evt);
      expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining("Use its sign-in card"));
      expect(store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
      expect(store.turnAttempts.get(id)).toEqual(before);
      expect(cancel).not.toHaveBeenCalled();
    });
  });

  it("deduplicates the refusal and handles Stop after reopening the database", async () => {
    const first = controller(), attempt = parked(), card = await refusal(first, attempt);
    store.close(); store = new SessionStore(path.join(dir, "seam.db"));
    const next = controller();
    await refusal(next, store.turnAttempts.get(id)!);
    expect(next.adapter.sendChoiceCard).not.toHaveBeenCalled();
    await next.handleChoiceCardInteraction(click(card, 2));
    expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
  });

  it("keeps a refused Resume open and shows its concrete cause", async () => {
    const orch = controller(), card = await refusal(orch, parked());
    orch.adapter.getThreadLiveState = async () => ({ locked: true, archived: false });
    const evt = click(card, 0);
    await orch.handleChoiceCardInteraction(evt);
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining("locked"));
    expect(store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
    expect(store.getChoiceCard(card.id)?.body).toContain("locked");
  });

  it("does not replace provider sign-in cards", async () => {
    const orch = controller(), attempt = parked();
    store.turnAttempts.markStalled(id, "reauth-waiting: provider authentication expired");
    await refusal(orch, { ...attempt, stalledReason: "reauth-waiting: provider authentication expired" });
    expect(orch.adapter.sendChoiceCard).not.toHaveBeenCalled();
    expect(orch.adapter.sendMessage).not.toHaveBeenCalled();
  });

  it("the existing 15-minute timer posts the same recovery controls only once", async () => {
    vi.useFakeTimers();
    const orch = controller(), attempt = parked();
    const binding = { version: 1 as const, location: "fixture", slot: 1, acpSessionId: "recorded-acp",
      submissionId: "remote-original", delegatedUtc: attempt.updatedUtc };
    const active = store.turnAttempts.claim(attempt.spec, attempt.identity, attempt.ownerBoot);
    store.turnAttempts.recordRemoteRecovery(active, binding);
    store.turnAttempts.markStalled(id, "bridge disconnected");
    orch.bridgeHub = { onBridgeReady: () => () => {} };
    orch.deferRemoteRecoveryAdoption(store.turnAttempts.get(id));
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    const card = store.listOpenChoiceCards("discord", "worker")[0]!;
    expect(card.options.map(option => option.label)).toEqual(["Resume", "Rebuild", "Stop"]);
    expect(card.body).toContain("15 minutes");
    expect(orch.adapter.sendMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(orch.adapter.sendChoiceCard).toHaveBeenCalledOnce();
    orch.remoteAdoptionWaiters.get(id)?.();
  });

  it("rechecks the generation inside the dispatch publication lock", async () => {
    const orch = controller(), attempt = parked(), card = await refusal(orch, attempt);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const enteredGate = new Promise<void>(resolve => { entered = resolve; });
    orch.dispatchWatcher.beforeRecoveryPublish = async () => { entered(); await gate; };
    const evt = click(card, 0);
    const pending = orch.handleChoiceCardInteraction(evt);
    await enteredGate;
    store.turnAttempts.claim(attempt.spec, attempt.identity, attempt.ownerBoot);
    store.turnAttempts.markStalled(id, "a later generation stopped");
    const newer = store.turnAttempts.get(id);
    release(); await pending;
    expect(store.turnAttempts.get(id)).toEqual(newer);
    expect(orch.dispatchWatcher.recoveryReady.has(id)).toBe(false);
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringMatching(/changed/i));
  });

  it("Stop cannot cancel a generation that changed during the inventory read", async () => {
    const orch = controller(), attempt = parked(), card = await refusal(orch, attempt);
    orch.liveTurnInventory.mockImplementationOnce(async () => {
      store.turnAttempts.claim(attempt.spec, attempt.identity, attempt.ownerBoot);
      return [];
    });
    const evt = click(card, 2);
    await orch.handleChoiceCardInteraction(evt);
    expect(store.turnAttempts.get(id)).toMatchObject({ state: "active", generation: 2 });
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringMatching(/changed/i));
  });

  it("an already settled card is retired on boot without another notice", async () => {
    const orch = controller(), card = await refusal(orch, parked());
    store.turnAttempts.cancel(id);
    store.close(); store = new SessionStore(path.join(dir, "seam.db"));
    const next = controller();
    await next.refreshContinuationRecoveryCards();
    expect(store.getChoiceCard(card.id)?.status).not.toBe("open");
    expect(next.adapter.sendChoiceCard).not.toHaveBeenCalled();
    expect(next.adapter.editChoiceCard).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ hideButtons: true }));
  });

  it("a consumed Resume card updates when its continuation completes", async () => {
    const orch = controller(), attempt = parked(), card = await refusal(orch, attempt);
    await orch.handleChoiceCardInteraction(click(card, 0));
    const resumed = store.turnAttempts.claim(attempt.spec, attempt.identity, attempt.ownerBoot);
    store.turnAttempts.complete(resumed, { id, target: "worker", status: "completed", output: "synthetic result" });
    await orch.retireParkedTurnCards(id);
    expect(store.getChoiceCard(card.id)?.body).toContain("Recovery settled: Completed");
    expect(orch.adapter.editChoiceCard.mock.calls.at(-1)?.[1]).toMatchObject({ disabled: true,
      hideButtons: true, panel: { footer: "Completed" } });
    const edits = orch.adapter.editChoiceCard.mock.calls.length;
    await orch.refreshContinuationRecoveryCards();
    expect(orch.adapter.editChoiceCard.mock.calls).toHaveLength(edits);
  });

  it("keeps Rebuild's existing admin authority", async () => {
    const orch = controller(), card = await refusal(orch, parked());
    orch.config.SEAM_CONFIG_ADMIN_USER_IDS = new Set(["another-admin"]);
    const rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord");
    const evt = click(card, 1);
    await orch.handleChoiceCardInteraction(evt);
    expect(rebuild).not.toHaveBeenCalled();
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining("admin-only"));
    expect(store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
  });

  it("shows the real rebuild failure without invoking a replacement prompt", async () => {
    const orch = controller(), card = await refusal(orch, parked());
    vi.spyOn(orch, "reconstructSessionFromDiscord").mockRejectedValue(new Error("Chat history scope is not approved"));
    const evt = click(card, 1);
    await orch.handleChoiceCardInteraction(evt);
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining("Chat history scope is not approved"));
    expect(store.getChoiceCard(card.id)?.body).toContain("Chat history scope is not approved");
    expect(store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: 1 });
    const retry = store.listOpenChoiceCards("discord", "worker")[0]!;
    expect(retry).toMatchObject({ messageId: card.messageId, clickCount: 0 });
    expect(retry.id).not.toBe(card.id);
    expect(retry.body).toContain("Chat history scope is not approved");
    await orch.handleChoiceCardInteraction(click(retry, 2));
    expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
  });

  it("keeps old and concurrent duplicate clicks consumed after an action fails", async () => {
    const orch = controller(), card = await refusal(orch, parked());
    orch.adapter.isAllowedUser = () => true;
    orch.config.SEAM_CONFIG_ADMIN_USER_IDS.add("second-operator");
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord").mockImplementation(async () => {
      entered(); await gate; throw new Error("synthetic history fetch failed");
    });
    const first = orch.handleChoiceCardInteraction(click(card, 1));
    await started;
    await Promise.all([orch.handleChoiceCardInteraction(click(card, 1)),
      orch.handleChoiceCardInteraction({ ...click(card, 1), userId: "second-operator" })]);
    release(); await first;
    await orch.handleChoiceCardInteraction(click(card, 1));
    expect(rebuild).toHaveBeenCalledOnce();
    const [retry] = store.listOpenChoiceCards("discord", "worker");
    expect(retry?.messageId).toBe(card.messageId);
    expect(orch.adapter.sendChoiceCard).toHaveBeenCalledOnce();
    await orch.handleChoiceCardInteraction(click(retry!, 2));
    expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
  });

  it.each(["discord", "google-chat"])("keeps failed-action controls usable after a %s restart", async platform => {
    const orch = controller(platform), card = await refusal(orch, parked(platform));
    vi.spyOn(orch, "continueSuspendedTurn").mockResolvedValue("synthetic session/load refusal");
    await orch.handleChoiceCardInteraction(click(card, 0));
    const retry = store.listOpenChoiceCards(platform, "worker")[0]!;
    expect(retry?.body).toContain("synthetic session/load refusal");
    store.close(); store = new SessionStore(path.join(dir, "seam.db"));
    const next = controller(platform);
    await next.postContinuationRecoveryCard(store.turnAttempts.get(id)!, reason);
    expect(next.adapter.sendChoiceCard).not.toHaveBeenCalled();
    expect(store.getChoiceCard(retry.id)?.body).toContain("synthetic session/load refusal");
    await next.handleChoiceCardInteraction(click(retry, 2));
    expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
  });

  describe.each(["discord", "google-chat"])("%s renewed controls after a failed edit", platform => {
    it.each(["boot", "repost"])("repairs the same message through %s without replaying a consumed click", async refresh => {
      const orch = controller(platform), card = await refusal(orch, parked(platform));
      const rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord").mockRejectedValue(new Error("synthetic history unavailable"));
      const editFailure = new Error("synthetic choice PATCH rate limit");
      orch.adapter.editChoiceCard.mockRejectedValueOnce(editFailure);
      const warn = vi.spyOn(orch.logger, "warn");
      await orch.handleChoiceCardInteraction(click(card, 1));
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: editFailure }), "choice: card edit failed");
      const renewed = store.listOpenChoiceCards(platform, "worker")[0]!;
      expect(renewed.id).not.toBe(card.id);
      expect(renewed.messageId).toBe(card.messageId);
      expect(store.getChoiceCard(card.id)?.status).not.toBe("open");
      let next = orch;
      if (refresh === "boot") {
        store.close(); store = new SessionStore(path.join(dir, "seam.db"));
        next = controller(platform);
        await next.refreshContinuationRecoveryCards();
      } else await next.postContinuationRecoveryCard(store.turnAttempts.get(id)!, reason);
      expect(next.adapter.editChoiceCard).toHaveBeenLastCalledWith(
        { channel: { platform, id: "worker" }, id: card.messageId },
        expect.objectContaining({ choiceId: renewed.id, disabled: false, hideButtons: false }));
      const old = click(card, 1);
      await next.handleChoiceCardInteraction(old);
      expect(old.replyEphemeral).toHaveBeenCalledWith("This card is closed.");
      expect(rebuild).toHaveBeenCalledOnce();
      await next.handleChoiceCardInteraction(click(renewed, 2));
      expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
      expect(orch.adapter.sendChoiceCard).toHaveBeenCalledOnce();
      if (next !== orch) expect(next.adapter.sendChoiceCard).not.toHaveBeenCalled();
    });
  });

  it("restores Stop after a failed action changes the thread conversation", async () => {
    const orch = controller(), card = await refusal(orch, parked());
    vi.spyOn(orch, "reconstructSessionFromDiscord").mockImplementation(async () => {
      swapConversation("discord:worker", "a-newer-conversation");
      throw new Error("synthetic attach failed after another binding won");
    });
    await orch.handleChoiceCardInteraction(click(card, 1));
    const retry = store.listOpenChoiceCards("discord", "worker")[0]!;
    expect(retry).toMatchObject({ status: "open", clickCount: 0, messageId: card.messageId });
    await orch.handleChoiceCardInteraction(click(retry, 2));
    expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
    expect(store.get("discord:worker")?.acpSessionId).toBe("a-newer-conversation");
  });
});
