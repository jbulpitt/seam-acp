import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { parkedTurnAction } from "../packages/core/src/core/parked-turn-card.js";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";

let dir: string, store: SessionStore;
const watchers: DispatchWatcher[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-lookup-1243-")); store = new SessionStore(path.join(dir, "seam.db")); });
afterEach(() => { for (const watcher of watchers.splice(0)) watcher.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

function setup(platform: string, source: "dispatch" | "schedule" | "inbound") {
  const now = new Date().toISOString(), id = source === "inbound" ? "inbound-message" : `${source}-lookup`;
  const record = { id: `${platform}:worker`, platform, channelRef: "worker", parentRef: "parent", agentId: "codex",
    acpSessionId: "original-acp", repoPath: dir, configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  if (source === "inbound") store.admitInbound({ messageId: "message", platform, channelRef: "worker",
    sessionRecordId: record.id, authorId: "operator", text: "ORIGINAL-NOT-REPLAYED", createdUtc: now });
  if (source === "schedule") {
    const row: ScheduledPrompt = { id: "schedule", platform, channelRef: "worker", parentRef: "parent", name: "Synthetic lookup",
      promptText: "ORIGINAL-NOT-REPLAYED", cron: "0 9 * * *", timezone: "UTC", model: null, cwd: null,
      targetChannel: null, outputType: "messages", sessionMode: "live", catchupSeconds: 0, enabled: false,
      legacyAttachmentCount: 0, createdBy: "operator", createdUtc: now, updatedUtc: now, lastRunUtc: null,
      lastStatus: null, nextRunUtc: null, pinnedSessionId: null };
    store.upsertScheduled(row); store.scheduledOccurrences.reserve({ id, scheduledFor: now }, row);
  }
  store.turnAttempts.registerOwner("fixture-boot");
  const attempt = store.turnAttempts.claim({ id, target: "worker", targetPlatform: platform, session: "live",
    kind: source === "schedule" ? "scheduled" : "wake", prompt: "ORIGINAL-NOT-REPLAYED", createdUtc: now },
  executionIdentity({ agent: "codex", location: "local", session: "live", model: "synthetic", cwd: dir }), "fixture-boot", source);
  store.turnAttempts.bind(attempt, "original-acp"); store.turnAttempts.startPrompt(attempt);
  store.turnAttempts.markStalled(id, "original runtime refusal");
  const logger = pino({ level: "silent" });
  const watcher = new DispatchWatcher({ dataDir: dir, attempts: store.turnAttempts, logger,
    onDispatch: async () => ({ output: "SYNTHETIC", stopReason: "end_turn" }) });
  watchers.push(watcher);
  const orch = Object.create(Orchestrator.prototype) as any;
  Object.assign(orch, { store, dispatchWatcher: watcher, logger, reauthChecks: new Map(),
    config: { DATA_DIR: dir, REPOS_ROOT: dir, DISCORD_ALLOWED_USER_IDS: new Set(["operator"]), channelPresets: new Map(), threadPresets: new Map() },
    router: { ensureSessionRecord: () => record },
    adapter: { isAllowedUser: () => true, sendMessage: vi.fn(async () => ({ id: "notice" })),
      sendChoiceCard: vi.fn(async () => ({ id: "notice" })), editChoiceCard: vi.fn(async () => {}),
      getThreadLiveState: vi.fn(async () => ({ locked: false, archived: false })) } });
  return { id, orch, watcher, logger, attempt: store.turnAttempts.get(id)! };
}

describe.each(["discord", "google-chat"])("%s temporary platform lookup", platform => {
  it.each(["dispatch", "schedule", "inbound"] as const)("retains %s, shows the real cause and permits existing Resume after recovery", async source => {
    const { id, orch, watcher, logger, attempt } = setup(platform, source);
    const error = new Error(`${platform} lookup: synthetic rate limit with Retry-After`);
    const warn = vi.spyOn(logger, "warn");
    orch.adapter.getThreadLiveState.mockRejectedValue(error);
    await orch.postParkedTurnNotice("worker", attempt, "original runtime refusal");
    expect(store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: attempt.generation,
      acpSessionId: "original-acp", promptStarted: true });
    if (source === "schedule") expect(store.scheduledOccurrences.get(id)?.settled).toBe(false);
    if (source === "inbound") expect(store.getInbound("message")?.state).not.toBe("completed");
    const card = store.listOpenChoiceCards(platform, "worker")[0]!;
    expect(card).toBeDefined();
    expect(card.body).toContain(error.message);
    expect(card.options.map(option => parkedTurnAction(option.payload)?.action)).toEqual(["resume", "cancel"]);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: error }), expect.any(String));
    const click = { kind: "button", channel: { platform, id: "worker", parentId: "parent" },
      customId: makeChoiceCustomId(card.id, 0), messageId: card.messageId, userId: "operator", userName: "Operator",
      replyEphemeral: vi.fn(async () => {}), followUpEphemeral: vi.fn(async () => {}) };
    await orch.handleChoiceCardInteraction(click);
    expect(click.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining(error.message));
    expect(store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
    orch.adapter.getThreadLiveState.mockResolvedValue({ locked: false, archived: false });
    const requeue = vi.spyOn(watcher, "requeueStale");
    const schedule = vi.spyOn(orch, "runScheduledPrompt").mockResolvedValue(undefined);
    const inbound = vi.spyOn(orch, "startRecoveredInbound").mockResolvedValue(undefined);
    await orch.handleChoiceCardInteraction(click);
    expect(click.followUpEphemeral).toHaveBeenLastCalledWith(expect.stringMatching(/continuation requested/i));
    if (source === "dispatch") expect(requeue).toHaveBeenCalledWith(id, true);
    if (source === "schedule") expect(schedule).toHaveBeenCalledWith("schedule", expect.objectContaining({ id }), true, undefined);
    if (source === "inbound") expect(inbound).toHaveBeenCalledWith(expect.objectContaining({ messageId: "message", platform }), true, undefined);
    expect(store.turnAttempts.get(id)?.generation).toBe(attempt.generation);
    expect(orch.adapter.getThreadLiveState.mock.calls.every(([channel]: any) => channel.platform === platform)).toBe(true);
  });

  describe.each(["deleted", "locked", "archived"])("confirmed %s target", state => {
    it.each(["dispatch", "schedule", "inbound"] as const)("preserves existing automatic %s settlement", async source => {
      const { id, orch, attempt } = setup(platform, source);
      orch.adapter.getThreadLiveState.mockResolvedValue(state === "deleted" ? undefined : { locked: state === "locked", archived: state === "archived" });
      await orch.postParkedTurnNotice("worker", attempt, "original runtime refusal");
      expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
      expect(orch.adapter.sendChoiceCard).not.toHaveBeenCalled();
      if (source === "schedule") expect(store.scheduledOccurrences.get(id)?.settled).toBe(true);
      if (source === "inbound") expect(store.getInbound("message")?.state).toBe("completed");
    });
  });
});
