import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { makeChoiceCustomId, type ChoiceCard } from "../packages/core/src/core/choice/types.js";
import type { TurnAttempt } from "../packages/core/src/core/dispatch/attempt-store.js";

let dir: string;
let store: SessionStore;
const watchers: DispatchWatcher[] = [];
const id = "refused-continuation";
const reason = "session/load rejected: recorded conversation is unavailable";

function controller(platform = "discord") {
  const orch = Object.create(Orchestrator.prototype) as any;
  const watcher = new DispatchWatcher({ dataDir: dir, logger: pino({ level: "silent" }),
    attempts: store.turnAttempts, onDispatch: async () => {} });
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
  return store.listOpenChoiceCards(attempt.spec.targetPlatform ?? "discord", "worker")[0]!;
}

function click(card: ChoiceCard, optionIndex: number) {
  return { kind: "button", channel: { platform: card.platform, id: card.channelRef, parentId: "parent" },
    customId: makeChoiceCustomId(card.id, optionIndex), messageId: card.messageId,
    userId: "operator", userName: "Operator", deferUpdate: vi.fn(async () => {}),
    replyEphemeral: vi.fn(async () => {}), followUpEphemeral: vi.fn(async () => {}) };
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
  it.each(["discord", "google-chat"])("replaces the plain warning with one durable %s card", async platform => {
    const attempt = parked(platform), orch = controller(platform);
    const card = await refusal(orch, attempt);
    expect(card).toBeDefined();
    expect(card.options.map(option => option.label)).toEqual(["Resume", "Rebuild", "Stop"]);
    expect(card.body).toContain(reason);
    expect(orch.adapter.sendMessage).not.toHaveBeenCalled();
    await Promise.all([refusal(orch, attempt), refusal(orch, attempt)]);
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

  it.each(["discord", "google-chat"])("Rebuild uses the shared history path on %s, then retires this attempt", async platform => {
    const orch = controller(platform), card = await refusal(orch, parked(platform));
    const rebuild = vi.spyOn(orch, "reconstructSessionFromDiscord").mockImplementation(async (...args: any[]) => {
      args[0].assertCurrent();
      const record = store.get(`${platform}:worker`)!;
      store.upsert({ ...record, acpSessionId: "rebuilt-acp" });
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

  it.each(["recovered", "cancelled", "rebound", "new-generation", "replacement-turn"])("a %s binding makes an old click inert", async change => {
    const orch = controller(), attempt = parked(), card = await refusal(orch, attempt);
    if (change === "cancelled") store.turnAttempts.cancel(id);
    if (change === "recovered" || change === "new-generation") {
      store.turnAttempts.claim(attempt.spec, attempt.identity, attempt.ownerBoot, "dispatch", true);
      if (change === "new-generation") store.turnAttempts.markStalled(id, reason);
    }
    if (change === "rebound") store.upsert({ ...store.get("discord:worker")!, acpSessionId: "other-conversation" });
    if (change === "replacement-turn") store.turnAttempts.claim({ ...attempt.spec, id: "newer-work" }, attempt.identity, attempt.ownerBoot);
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
  });

  it("does not replace provider sign-in cards", async () => {
    const orch = controller(), attempt = parked();
    store.turnAttempts.markStalled(id, "reauth-waiting: provider authentication expired");
    await refusal(orch, { ...attempt, stalledReason: "reauth-waiting: provider authentication expired" });
    expect(orch.adapter.sendChoiceCard).not.toHaveBeenCalled();
    expect(orch.adapter.sendMessage).not.toHaveBeenCalled();
  });
});
