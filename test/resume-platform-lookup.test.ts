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
afterEach(() => { for (const watcher of watchers.splice(0)) watcher.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); vi.restoreAllMocks(); });

function setup(platform: string, source: "dispatch" | "schedule" | "inbound", overrides: Partial<ScheduledPrompt> = {}) {
  const now = new Date().toISOString(), id = source === "inbound" ? "inbound-message" : `${source}-lookup`;
  const record = { id: `${platform}:worker`, platform, channelRef: "worker", parentRef: "parent", agentId: "codex",
    acpSessionId: "original-acp", repoPath: dir, configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  if (source === "inbound") store.admitInbound({ messageId: "message", platform, channelRef: "worker",
    sessionRecordId: record.id, authorId: "operator", text: "ORIGINAL-NOT-REPLAYED", createdUtc: now });
  const model = overrides.model ?? "synthetic", cwd = overrides.cwd ?? dir;
  const identity = executionIdentity({ agent: "codex", location: "local", session: "live", model, cwd });
  if (source === "schedule") {
    const row: ScheduledPrompt = { id: "schedule", platform, channelRef: "worker", parentRef: "parent", name: "Synthetic lookup",
      promptText: "ORIGINAL-NOT-REPLAYED", cron: "0 9 * * *", timezone: "UTC", model: null, cwd: null,
      targetChannel: null, outputType: "messages", sessionMode: "live", catchupSeconds: 0, enabled: false,
      legacyAttachmentCount: 0, createdBy: "operator", createdUtc: now, updatedUtc: now, lastRunUtc: null,
      lastStatus: null, nextRunUtc: null, pinnedSessionId: null, ...overrides };
    store.upsertScheduled(row); store.scheduledOccurrences.reserve({ id, scheduledFor: now }, row,
      { agentId: "codex", location: "local", model, cwd, effort: null, fingerprint: identity });
  }
  store.turnAttempts.registerOwner("fixture-boot");
  const attempt = store.turnAttempts.claim({ id, target: "worker", targetPlatform: platform, session: "live",
    kind: source === "schedule" ? "scheduled" : "wake", prompt: "ORIGINAL-NOT-REPLAYED", createdUtc: now },
  identity, "fixture-boot", source);
  store.turnAttempts.bind(attempt, "original-acp"); store.turnAttempts.startPrompt(attempt);
  store.turnAttempts.markStalled(id, "original runtime refusal");
  const logger = pino({ level: "silent" });
  const watcher = new DispatchWatcher({ dataDir: dir, attempts: store.turnAttempts, logger,
    onDispatch: async () => ({ output: "SYNTHETIC", stopReason: "end_turn" }) });
  watchers.push(watcher);
  const orch = Object.create(Orchestrator.prototype) as any;
  Object.assign(orch, { store, dispatchWatcher: watcher, logger, reauthChecks: new Map(), pendingContinuations: new Set(),
    adoptedDeliveryRetryAfter: new Map(), attemptBoot: "fixture-boot", resumeScheduler: { run: (fn: () => unknown) => fn() },
    config: { DATA_DIR: dir, REPOS_ROOT: dir, SEAM_TURN_RESUME_ENABLED: true,
      DISCORD_ALLOWED_USER_IDS: new Set(["operator"]), channelPresets: new Map(), threadPresets: new Map() },
    scheduleExecution: (row: ScheduledPrompt) => ({ agentId: "codex", location: "local",
      model: row.model ?? "synthetic", cwd: row.cwd ?? dir, effort: null, fingerprint: identity }),
    router: { ensureSessionRecord: () => record },
    adapter: { isAllowedUser: () => true, sendMessage: vi.fn(async () => ({ id: "notice" })),
      sendChoiceCard: vi.fn(async () => ({ id: "notice" })), editChoiceCard: vi.fn(async () => {}),
      getThreadLiveState: vi.fn(async () => ({ locked: false, archived: false })) } });
  vi.spyOn(orch, "observeRetainedDispatch").mockResolvedValue(undefined);
  return { id, orch, watcher, logger, attempt: store.turnAttempts.get(id)! };
}

async function automaticLookupFailure(orch: any, id: string): Promise<void> {
  const attempt = store.turnAttempts.get(id)!;
  if (attempt.source === "schedule") {
    await orch.runDurableScheduledPrompt(store.getScheduled("schedule"), store.scheduledOccurrences.get(id));
  } else {
    await orch.recoverInterruptedTurns();
  }
  const platform = attempt.spec.targetPlatform!;
  if (!store.listOpenChoiceCards(platform, "worker").length) {
    await orch.postParkedTurnNotice("worker", store.turnAttempts.get(id)!, "original runtime refusal");
  }
}

async function reconcileLookup(orch: any): Promise<void> {
  await orch.reconcileRemoteRecoveries();
  await orch.settleTrackedContinuations();
}

describe.each(["discord", "google-chat"])("%s temporary platform lookup", platform => {
  it.each(["dispatch", "schedule", "inbound"] as const)("listing, notice and failed Resume never enrol unrelated %s work, including after restart", async source => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-11-01T12:00:00.000Z"); vi.setSystemTime(start);
    const { id, orch } = setup(platform, source);
    const reason = source === "schedule" ? "model changed" : "this bridge does not offer agent";
    store.turnAttempts.markStalled(id, reason);
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("temporary lookup outage"));
    await orch.collectInterruptedRows("worker");
    await orch.postParkedTurnNotice("worker", store.turnAttempts.get(id)!, reason);
    const card = store.listOpenChoiceCards(platform, "worker")[0]!;
    const reply = vi.fn(async () => {});
    await orch.handleChoiceCardInteraction({ kind: "button", channel: { platform, id: "worker", parentId: "parent" },
      customId: makeChoiceCustomId(card.id, 0), messageId: card.messageId, userId: "operator", userName: "Operator",
      replyEphemeral: vi.fn(async () => {}), followUpEphemeral: reply });
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("temporary lookup outage"));
    expect(store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
    expect(store.turnAttempts.get(id)?.resumeLookupFailure).toBeUndefined();
    const restarted = Object.assign(Object.create(Orchestrator.prototype), orch,
      { resumeLookupRetries: undefined, resumeLookupRetriesLoaded: false, resumeLookupRetryRun: undefined });
    restarted.loadResumeLookupRetries();
    await restarted.collectInterruptedRows("worker");
    const resume = vi.spyOn(restarted, "continueSuspendedTurn").mockResolvedValue(null);
    orch.adapter.getThreadLiveState.mockResolvedValue({ locked: false, archived: false });
    for (const minute of [1, 2, 16]) { vi.setSystemTime(start + minute * 60_000); await reconcileLookup(restarted); }
    expect(resume).not.toHaveBeenCalled();
    expect(store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: 1, stalledReason: reason });
    expect(store.turnAttempts.get(id)?.resumeLookupFailure).toBeUndefined();
  });

  it("a slow lookup does not hold bridge/delivery reconciliation and only one lookup pass runs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
    const { id, orch } = setup(platform, "dispatch");
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("temporary failure"));
    await automaticLookupFailure(orch, id);
    let release!: (state: { locked: boolean; archived: boolean }) => void;
    const blocked = new Promise<{ locked: boolean; archived: boolean }>(resolve => { release = resolve; });
    orch.adapter.getThreadLiveState.mockClear().mockImplementation(() => blocked);
    const owners = vi.spyOn(orch, "reconcileRemoteRecoveriesInner"), delivery = vi.spyOn(orch, "retryAdoptedDeliveries");
    const resume = vi.spyOn(orch, "continueSuspendedTurn").mockResolvedValue(null);
    vi.setSystemTime(start + 60_000);
    const pass = orch.reconcileRemoteRecoveries();
    let completed = false; void pass.then(() => { completed = true; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(completed).toBe(true);
      const inFlight = orch.resumeLookupRetryRun;
      expect(inFlight).toBeDefined();
      vi.setSystemTime(start + 61_000); await orch.reconcileRemoteRecoveries();
      expect(owners).toHaveBeenCalledTimes(2); expect(delivery).toHaveBeenCalledTimes(2);
      expect(orch.adapter.getThreadLiveState).toHaveBeenCalledTimes(1);
      expect(orch.resumeLookupRetryRun).toBe(inFlight);
    } finally {
      release({ locked: false, archived: false }); await pass; await orch.settleTrackedContinuations();
    }
    expect(resume).toHaveBeenCalledExactlyOnceWith(id, false);
    expect(orch.resumeLookupRetryRun).toBeUndefined();
  });

  it.each(["another cause", "expired deadline"])("an in-flight lookup cannot continue after %s", async outcome => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
    const { id, orch } = setup(platform, "dispatch");
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("temporary failure"));
    await automaticLookupFailure(orch, id);
    let release!: () => void;
    orch.adapter.getThreadLiveState.mockImplementation(() => new Promise((resolve, reject) => {
      release = () => outcome === "another cause" ? reject(new Error("late lookup failure"))
        : resolve({ locked: false, archived: false });
    }));
    const resume = vi.spyOn(orch, "continueSuspendedTurn").mockResolvedValue(null);
    vi.setSystemTime(start + 60_000); await orch.reconcileRemoteRecoveries();
    if (outcome === "another cause") {
      store.turnAttempts.markStalled(id, "a different provider refusal");
      expect(store.turnAttempts.get(id)?.resumeLookupFailure?.waiting).toBe(false);
    } else vi.setSystemTime(start + 16 * 60_000);
    release(); await orch.settleTrackedContinuations();
    expect(resume).not.toHaveBeenCalled();
    if (outcome === "another cause") expect(store.turnAttempts.get(id)?.resumeLookupFailure?.waiting).toBe(false);
    const restarted = Object.assign(Object.create(Orchestrator.prototype), orch,
      { resumeLookupRetries: undefined, resumeLookupRetriesLoaded: false, resumeLookupRetryRun: undefined });
    restarted.loadResumeLookupRetries();
    expect(restarted.resumeLookupRetries?.size ?? 0).toBe(0);
  });

  it.each(["dispatch", "schedule", "inbound"] as const)("automatically rechecks only the failed %s lookup once per minute", async source => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
    const { id, orch, watcher, attempt } = setup(platform, source);
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("synthetic platform outage"));
    await automaticLookupFailure(orch, id);
    const first = store.turnAttempts.get(id)!.resumeLookupFailure!;
    expect(first).toMatchObject({ firstFailedUtc: new Date(start).toISOString(), waiting: true,
      cause: expect.stringContaining("synthetic platform outage") });
    const resume = vi.spyOn(orch, "continueSuspendedTurn");
    const requeue = vi.spyOn(watcher, "requeueStale").mockResolvedValue(true);
    const schedule = vi.spyOn(orch, "runScheduledPrompt").mockResolvedValue(undefined);
    const inbound = vi.spyOn(orch, "startRecoveredInbound").mockResolvedValue(undefined);
    orch.adapter.getThreadLiveState.mockClear();
    for (const elapsed of [0, 1_000, 30_000, 59_999]) {
      vi.setSystemTime(start + elapsed); await reconcileLookup(orch);
    }
    expect(orch.adapter.getThreadLiveState).not.toHaveBeenCalled();
    vi.setSystemTime(start + 60_000); await reconcileLookup(orch);
    expect(orch.adapter.getThreadLiveState).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    expect(store.turnAttempts.get(id)!.resumeLookupFailure?.firstFailedUtc).toBe(first.firstFailedUtc);
    orch.adapter.getThreadLiveState.mockResolvedValue({ locked: false, archived: false });
    vi.setSystemTime(start + 120_000); await reconcileLookup(orch);
    await orch.settleTrackedContinuations();
    expect(resume).toHaveBeenCalledExactlyOnceWith(id, false);
    if (source === "dispatch") expect(requeue).toHaveBeenCalledExactlyOnceWith(id, false);
    if (source === "schedule") expect(schedule).toHaveBeenCalledWith("schedule", expect.objectContaining({ id }), false);
    if (source === "inbound") expect(inbound).toHaveBeenCalledWith(expect.objectContaining({ messageId: "message", platform }));
    expect(store.turnAttempts.get(id)).toMatchObject({ promptStarted: true, acpSessionId: "original-acp",
      spec: { prompt: "ORIGINAL-NOT-REPLAYED" } });
    const calls = orch.adapter.getThreadLiveState.mock.calls.length;
    vi.setSystemTime(start + 180_000); await reconcileLookup(orch);
    expect(orch.adapter.getThreadLiveState).toHaveBeenCalledTimes(calls);
    expect(resume).toHaveBeenCalledOnce();
    expect(orch.adapter.getThreadLiveState.mock.calls.every(([target]: any) => target.platform === platform)).toBe(true);
  });

  it.each(["dispatch", "schedule", "inbound"] as const)("a healthy inventory view cannot strand the automatic %s retry", async source => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
    const { id, orch, watcher, attempt } = setup(platform, source);
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("temporary failure"));
    await automaticLookupFailure(orch, id);
    orch.adapter.getThreadLiveState.mockResolvedValue({ locked: false, archived: false });
    vi.setSystemTime(start + 30_000);
    const rows = await orch.collectInterruptedRows("worker");
    expect(rows.find((row: any) => row.id === id)?.actions).toContain("resume");
    expect(store.turnAttempts.get(id)?.resumeLookupFailure?.waiting).toBe(true);
    vi.spyOn(watcher, "requeueStale").mockResolvedValue(true);
    vi.spyOn(orch, "runScheduledPrompt").mockResolvedValue(undefined);
    vi.spyOn(orch, "startRecoveredInbound").mockResolvedValue(undefined);
    const resume = vi.spyOn(orch, "continueSuspendedTurn");
    vi.setSystemTime(start + 60_000); await reconcileLookup(orch); await orch.settleTrackedContinuations();
    expect(resume).toHaveBeenCalledExactlyOnceWith(id, false);
  });

  it.each(["dispatch", "schedule", "inbound"] as const)("stops %s checks at fifteen minutes but leaves human Resume usable", async source => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
    const { id, orch, watcher, attempt } = setup(platform, source);
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("still unavailable"));
    await automaticLookupFailure(orch, id);
    orch.adapter.getThreadLiveState.mockClear();
    const resume = vi.spyOn(orch, "continueSuspendedTurn");
    for (let minute = 1; minute < 15; minute++) {
      vi.setSystemTime(start + minute * 60_000); await reconcileLookup(orch);
    }
    expect(orch.adapter.getThreadLiveState).toHaveBeenCalledTimes(14);
    for (const minute of [15, 16, 30]) { vi.setSystemTime(start + minute * 60_000); await reconcileLookup(orch); }
    expect(orch.adapter.getThreadLiveState).toHaveBeenCalledTimes(14);
    expect(resume).not.toHaveBeenCalled();
    expect(store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: 1, acpSessionId: "original-acp" });
    const card = store.listOpenChoiceCards(platform, "worker")[0]!;
    expect(card.options.map(option => parkedTurnAction(option.payload)?.action)).toContain("resume");
    orch.config.SEAM_TURN_RESUME_ENABLED = false;
    orch.adapter.getThreadLiveState.mockResolvedValue({ locked: false, archived: false });
    const requeue = vi.spyOn(watcher, "requeueStale").mockResolvedValue(true);
    const schedule = vi.spyOn(orch, "runScheduledPrompt").mockResolvedValue(undefined);
    const inbound = vi.spyOn(orch, "startRecoveredInbound").mockResolvedValue(undefined);
    await orch.handleChoiceCardInteraction({ kind: "button", channel: { platform, id: "worker", parentId: "parent" },
      customId: makeChoiceCustomId(card.id, 0), messageId: card.messageId, userId: "operator", userName: "Operator",
      replyEphemeral: vi.fn(async () => {}), followUpEphemeral: vi.fn(async () => {}) });
    if (source === "dispatch") expect(requeue).toHaveBeenCalledWith(id, true);
    if (source === "schedule") expect(schedule).toHaveBeenCalledWith("schedule", expect.objectContaining({ id }), true, undefined);
    if (source === "inbound") expect(inbound).toHaveBeenCalledWith(expect.objectContaining({ messageId: "message", platform }), true, undefined);
  });

  it("hydrates the original failure deadline only at boot and respects disabled automatic resume", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
    const { id, orch, attempt } = setup(platform, "dispatch");
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("outage across boot"));
    await automaticLookupFailure(orch, id);
    const restarted = Object.assign(Object.create(Orchestrator.prototype), orch,
      { resumeLookupRetries: undefined, resumeLookupRetriesLoaded: false });
    vi.setSystemTime(start + 14 * 60_000);
    const load = vi.spyOn(store.turnAttempts, "listResumeLookupFailures");
    restarted.loadResumeLookupRetries(); restarted.loadResumeLookupRetries();
    expect(load).toHaveBeenCalledOnce();
    restarted.config.SEAM_TURN_RESUME_ENABLED = false;
    orch.adapter.getThreadLiveState.mockClear();
    await restarted.retryResumeLookups();
    expect(orch.adapter.getThreadLiveState).not.toHaveBeenCalled();
    restarted.config.SEAM_TURN_RESUME_ENABLED = true;
    vi.setSystemTime(start + 15 * 60_000); await restarted.retryResumeLookups();
    expect(orch.adapter.getThreadLiveState).not.toHaveBeenCalled();
    expect(store.turnAttempts.get(id)?.resumeLookupFailure?.firstFailedUtc).toBe(new Date(start).toISOString());
  });

  it("disabled automatic resume performs no minute check even inside the retry window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
    const { id, orch, attempt } = setup(platform, "dispatch");
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("temporary failure"));
    await automaticLookupFailure(orch, id);
    orch.config.SEAM_TURN_RESUME_ENABLED = false;
    orch.adapter.getThreadLiveState.mockClear();
    const get = vi.spyOn(store.turnAttempts, "get"), resume = vi.spyOn(orch, "continueSuspendedTurn");
    vi.setSystemTime(start + 60_000); await orch.retryResumeLookups();
    expect(get).not.toHaveBeenCalled(); expect(orch.adapter.getThreadLiveState).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  describe.each(["deleted", "locked", "archived"])("lookup later confirms %s", state => {
    it.each(["dispatch", "schedule", "inbound"] as const)("uses existing %s settlement", async source => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
      const { id, orch, attempt } = setup(platform, source);
      orch.adapter.getThreadLiveState.mockRejectedValue(new Error("temporary failure"));
      await automaticLookupFailure(orch, id);
      orch.adapter.getThreadLiveState.mockResolvedValue(state === "deleted" ? undefined
        : { locked: state === "locked", archived: state === "archived" });
      const resume = vi.spyOn(orch, "continueSuspendedTurn");
      vi.setSystemTime(start + 60_000); await reconcileLookup(orch);
      expect(resume).not.toHaveBeenCalled();
      expect(store.turnAttempts.get(id)?.state).toBe("cancelled");
      if (source === "schedule") expect(store.scheduledOccurrences.get(id)?.settled).toBe(true);
      if (source === "inbound") expect(store.getInbound("message")?.state).toBe("completed");
    });
  });

  it("does not scan history or call platforms on idle lookup-retry ticks, or retry another cause", async () => {
    const { id, orch, attempt } = setup(platform, "dispatch");
    const get = vi.spyOn(store.turnAttempts, "get"), list = vi.spyOn(store.turnAttempts, "list"),
      load = vi.spyOn(store.turnAttempts, "listResumeLookupFailures");
    for (let tick = 0; tick < 100; tick++) await orch.retryResumeLookups();
    expect(get).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled(); expect(load).not.toHaveBeenCalled();
    expect(orch.adapter.getThreadLiveState).not.toHaveBeenCalled();
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("temporary platform failure"));
    await automaticLookupFailure(orch, id);
    store.turnAttempts.markStalled(id, "a different provider refusal");
    expect(store.turnAttempts.get(id)?.resumeLookupFailure?.waiting).toBe(false);
    expect(store.turnAttempts.listResumeLookupFailures()).toEqual([]);
    orch.resumeLookupRetries.get(id).nextCheck = 0;
    orch.adapter.getThreadLiveState.mockClear();
    const resume = vi.spyOn(orch, "continueSuspendedTurn");
    await orch.retryResumeLookups();
    expect(orch.adapter.getThreadLiveState).not.toHaveBeenCalled(); expect(resume).not.toHaveBeenCalled();
  });

  it("a confirmed archived schedule target still reaches its existing executor", async () => {
    const { id, orch } = setup(platform, "schedule");
    orch.adapter.getThreadLiveState.mockResolvedValue({ locked: false, archived: true });
    const execute = vi.spyOn(orch, "runScheduledPromptInner").mockImplementation(async (_row: unknown, context: any) => {
      store.turnAttempts.complete(context.attempt, { id, target: "worker", status: "completed", finishedUtc: new Date().toISOString() });
    });
    await orch.runDurableScheduledPrompt(store.getScheduled("schedule"), store.scheduledOccurrences.get(id));
    expect(execute).toHaveBeenCalledOnce();
    expect(store.turnAttempts.get(id)).toMatchObject({ state: "completed", generation: 2 });
    expect(store.turnAttempts.get(id)?.resumeLookupFailure).toBeUndefined();
    expect(orch.adapter.sendChoiceCard).not.toHaveBeenCalled();
  });

  it("automatic scheduled recovery keeps the occurrence's own model and folder", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
    const { id, orch, attempt } = setup(platform, "schedule", { model: "saved-job-model", cwd: "/saved/job-folder" });
    orch.adapter.getThreadLiveState.mockRejectedValue(new Error("temporary platform failure"));
    await automaticLookupFailure(orch, id);
    orch.scheduleExecution = vi.fn((row: ScheduledPrompt) => ({ agentId: "codex", location: "local",
      model: row.model, cwd: row.cwd, effort: null, fingerprint: attempt.identity }));
    const execute = vi.spyOn(orch, "runScheduledPromptInner").mockImplementation(async (_row: unknown, context: any) => {
      expect(context.operatorResume).toBe(false);
      expect(context.stopped).toMatchObject({ promptStarted: true, acpSessionId: "original-acp" });
      store.turnAttempts.complete(context.attempt, { id, target: "worker", status: "completed", finishedUtc: new Date().toISOString() });
    });
    vi.spyOn(orch, "runScheduledPrompt").mockImplementation(async (_schedule: unknown, key: any, manual: any) =>
      orch.runDurableScheduledPrompt(store.getScheduled("schedule"), key, manual));
    orch.adapter.getThreadLiveState.mockResolvedValue({ locked: false, archived: false });
    vi.setSystemTime(start + 60_000); await reconcileLookup(orch); await orch.settleTrackedContinuations();
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: "saved-job-model", cwd: "/saved/job-folder" }), expect.anything());
    expect(store.turnAttempts.get(id)).toMatchObject({ state: "completed", generation: 2,
      acpSessionId: "original-acp", spec: { model: "saved-job-model", cwd: "/saved/job-folder" } });
  });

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
