import { testSessionRouter } from "./helpers/session-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { attachErrorClassification } from "@seam/adapters";
import { classifyAgyError } from "../packages/adapters/src/profiles/agy.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { withHarnessPreamble } from "../packages/core/src/core/agent-conventions.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";
import { scheduledOccurrenceKey } from "../packages/core/src/core/scheduled-prompts/occurrence-store.js";
import { ScheduledPromptManager } from "../packages/core/src/core/scheduled-prompts/manager.js";
import type { DeliveryNonceLookup } from "../packages/core/src/platforms/chat-adapter.js";
import { attachLocalBridge } from "./local-bridge-fixture.js";
import { DispatchSuspendedError } from "../packages/core/src/core/dispatch/attempt-store.js";
import { acceptReauthWait, ReauthParked, REAUTH_WAITING_TEXT } from "../packages/core/src/core/reauth-negotiation.js";
import { newSubmissionEvidence, observeClaudeSubmission } from "../packages/core/src/agents/submission-evidence.js";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";

const transport = vi.hoisted(() => ({ prompt: vi.fn(), load: vi.fn(), loadOptions: vi.fn(), fresh: vi.fn(), delete: vi.fn(), dispose: vi.fn() }));
const RIDERS = ["SCHEDULE_CHANNEL_RIDER", "SCHEDULE_THREAD_RIDER"];
vi.mock("../packages/core/src/agents/agent-runtime.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../packages/core/src/agents/agent-runtime.js")>();
  return { ...actual, AgentRuntime: class {
    private sessionId = "new-disposable-session";
    async start() {} supportsSessionLoad() { return true; }
    async newSession() { transport.fresh(); return { sessionId: this.sessionId }; }
    async loadSession(p: { sessionId: string }) {
      await transport.load(p.sessionId); transport.loadOptions(p); this.sessionId = p.sessionId;
      return { sessionId: p.sessionId };
    }
    onEvent() {} async prompt(p: string) { return transport.prompt(p); } async idle() {}
    getSessionInfo() { return { sessionId: this.sessionId }; }
    getProviderIdentity() { return "synthetic-codex"; } getProcessId() { return undefined; }
    async dispose() { await transport.dispose(); }
  } };
});
const cleanups: (() => void)[] = [];
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); vi.clearAllMocks(); vi.restoreAllMocks(); });
/** Sends of the request itself. A sign-in "continue" only quotes it (#1213). */
const unquotedSends = (prompt: { mock: { calls: unknown[][] } }) =>
  JSON.stringify(prompt.mock.calls).match(/(?<!> )ORIGINAL DISPOSABLE SCHEDULE/g)?.length ?? 0;
function setup(mode: "live" | "isolated" = "isolated", agentId = "codex", platform = "discord") {
  transport.prompt.mockReset();
  transport.load.mockReset();
  transport.delete.mockResolvedValue(undefined);
  transport.dispose.mockResolvedValue(undefined);
  const dir = mkdtempSync(path.join(tmpdir(), "seam-252-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(path.join(dir, "test.db")); cleanups.push(() => store.close());
  const now = new Date().toISOString();
  const record = { id: `${platform}:worker`, platform, channelRef: "worker", parentRef: "parent",
    agentId, acpSessionId: "live-session", repoPath: "/synthetic", configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  const row: ScheduledPrompt = { id: "schedule-1", platform, channelRef: "worker", parentRef: "parent",
    name: "Disposable schedule", promptText: "ORIGINAL DISPOSABLE SCHEDULE", cron: "* * * * *", timezone: "UTC",
    model: null, cwd: null, targetChannel: null, outputType: "messages", sessionMode: mode,
    catchupSeconds: 0, enabled: true, legacyAttachmentCount: 0, createdBy: "user", createdUtc: now, updatedUtc: now,
    lastRunUtc: null, lastStatus: null, nextRunUtc: null, pinnedSessionId: null };
  store.upsertScheduled(row);
  const profile = { id: agentId, defaultModel: "test", displayName: agentId, sessionManager: { deleteSession: transport.delete } } as any;
  const router = testSessionRouter({ permissionOptions: () => ({}), ensureSessionRecord: () => ({ ...record }), listProfiles: () => [profile], getProfile: () => profile,
    resolveProfileForChannel: () => profile,
    assertAgentAllowedForChannel: () => {},
    assertAgentAllowedForRecord: () => {},
    isBusy: () => false,
    getOrStartRuntime: vi.fn(async (_record: unknown, _resume?: unknown) => ({
      getSessionInfo: () => ({ sessionId: record.acpSessionId }), getProcessId: () => undefined,
      getProviderIdentity: () => "synthetic-codex", getFastModeOutcome: () => undefined,
      getPromptCapabilities: () => ({}), onEvent() {}, idle: async () => {},
      prompt: (text: string) => transport.prompt(text),
    })),
    reuseMcpServers: () => [], describeConfig: () => ({ agent: { value: agentId }, model: { value: "test" },
      cwd: { value: "/synthetic" }, effort: { value: null }, location: { value: "local" }, fastMode: { value: false } }) });
  const adapter = { sendPanel: vi.fn(async (channel: any, _panel?: unknown, _delivery?: unknown) => ({ channel, id: "panel" })),
    sendMessage: vi.fn(async (channel: any, _text: string, _delivery?: unknown) => ({ channel, id: "message" })),
    findMessageByNonce: vi.fn(async (): Promise<DeliveryNonceLookup> => ({ status: "absent" })),
    editPanel: vi.fn(async () => {}), editMessage: vi.fn(async () => {}) };
  const make = () => attachLocalBridge(new Orchestrator({ logger: pino({ level: "silent" }) as any, store, router: router as any,
    adapter: adapter as any, renderer: discordRenderer as any, modelCatalog: fixtureModelCatalog([profile]),
    config: { DATA_DIR: dir, REPOS_ROOT: "/synthetic", REPO_EMOJIS: new Map(), TURN_TIMEOUT_SECONDS: 60,
      SEAM_TURN_RESUME_ENABLED: true,
      channelPresets: new Map([["parent", { rider: { value: RIDERS[0] } }]]),
      threadPresets: new Map([["worker", { rider: { value: RIDERS[1] } }]]) } as any }), [profile], dir);
  return { dir, store, make, adapter, row, router };
}

function rewriteAsLegacy(store: SessionStore, id: string, legacy = "a".repeat(64)): void {
  const db = (store as unknown as { db: import("better-sqlite3").Database }).db;
  const occurrence = store.scheduledOccurrences.get(id);
  if (!occurrence?.execution) throw new Error("expected prepared scheduled occurrence");
  db.prepare("UPDATE turn_attempts SET identity=? WHERE id=?").run(legacy, id);
  db.prepare("UPDATE scheduled_occurrences SET execution_json=? WHERE id=?")
    .run(JSON.stringify({ ...occurrence.execution, fingerprint: legacy }), id);
}

function retireFixtureBoot(store: SessionStore, id: string): void {
  const db = (store as unknown as { db: import("better-sqlite3").Database }).db;
  const row = db.prepare("SELECT process_json FROM turn_attempt_owners WHERE id=?").get(id) as { process_json: string };
  // Synthetic PID reuse of this fixture's former boot; no process is touched.
  db.prepare("UPDATE turn_attempt_owners SET process_json=? WHERE id=?")
    .run(JSON.stringify({ ...JSON.parse(row.process_json), start: "0" }), id);
}

describe("scheduled continuation after a supervisor restart", () => {
  it.each(["recover", "next tick", "expire"] as const)(
    "handles a pre-prompt session/load timeout: %s", async check => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.parse("2026-12-01T12:00:00.000Z");
      vi.setSystemTime(start);
      const h = setup("isolated", "agy");
      const orch = h.make();
      const first = scheduledOccurrenceKey(h.row.id, new Date(start).toISOString());
      const next = scheduledOccurrenceKey(h.row.id,
        new Date(start + (check === "expire" ? 15 : 1) * 60_000).toISOString());
      const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
        resolveExecution: row => orch.scheduleExecution(row),
        reconcileOverlap: (pending, incoming, row) => orch.reconcileScheduledOverlap(pending, incoming, row),
        onFire: (id, key) => orch.runScheduledPrompt(id, key) });
      try {
        const hub = orch["bridgeHub"]!;
        const mux = hub.get("local")!.mux;
        Object.assign(mux, { sendCmd: async (action: string) => {
          expect(action).toBe("listSlots");
          return { health: [{ slot: 7, alive: false, orphanReason: "supervisor_restarted" }] };
        }, isBound: () => false });
        Object.assign(hub, { muxFor: () => mux });
        Object.assign(h.adapter, { getThreadLiveState: async () => ({ locked: false, archived: false }) });
        const loadError = () => {
          const error = Object.assign(new Error("Internal error"), {
            code: -32603, data: { details: "spawnSync /bin/ps ETIMEDOUT" },
          });
          attachErrorClassification(error, classifyAgyError(error));
          return error;
        };
        if (check === "recover") transport.load.mockRejectedValueOnce(loadError());
        else transport.load.mockImplementation(async () => { throw loadError(); });
        transport.prompt.mockImplementationOnce(async () => {
          const attempt = h.store.turnAttempts.get(first.id)!;
          const acpSessionId = attempt.acpSessionId!;
          const receipt = { ...newSubmissionEvidence(acpSessionId), phase: "local_write_completed" as const,
            outcome: "failed" as const, finishedUtc: new Date().toISOString(), failure: { kind: "agent_exit" as const } };
          expect(h.store.turnAttempts.recordSubmission(attempt, receipt)).toBe(true);
          expect(h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "local", slot: 7,
            submissionId: receipt.id, acpSessionId, delegatedUtc: new Date().toISOString() })).toBe(true);
          const exit = new Error("adapter exited");
          attachErrorClassification(exit, { agentId: "agy", errorKind: "agent_exit", exitCode: 1, signal: null });
          throw exit;
        }).mockResolvedValue({ stopReason: "end_turn" });
        const run = vi.spyOn(orch, "runScheduledPrompt");
        await orch.runScheduledPrompt(h.row.id, first);
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
        await run.mock.results[1]!.value;
        expect(transport.load).toHaveBeenCalledExactlyOnceWith("new-disposable-session");
        expect(transport.prompt).toHaveBeenCalledOnce();
        const failure = h.store.turnAttempts.get(first.id)?.resumeLookupFailure;
        const failedAt = failure ? Date.parse(failure.firstFailedUtc) : start;
        if (check === "next tick") {
          vi.setSystemTime(failedAt + 60_000);
          await manager["fire"](h.row.id, next);
          expect(h.store.turnAttempts.get(first.id)?.state).toBe("suspended");
          expect(h.store.turnAttempts.get(next.id)).toBeNull();
          expect(transport.prompt).toHaveBeenCalledOnce();
        } else if (check === "recover") {
          vi.setSystemTime(failedAt + 60_000);
          await orch.reconcileRemoteRecoveries();
          await orch["settleTrackedContinuations"]();
          expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "completed", generation: 3,
            acpSessionId: "new-disposable-session", deliveryDone: true });
          expect(transport.prompt).toHaveBeenCalledTimes(2);
          expect(transport.prompt.mock.calls[1]![0]).toMatch(/^continue\n/);
          expect(transport.prompt.mock.calls[1]![0]).not.toContain(h.row.promptText);
          expect(transport.load.mock.calls).toEqual([["new-disposable-session"], ["new-disposable-session"]]);
          expect(transport.fresh).toHaveBeenCalledOnce();
          await orch.reconcileRemoteRecoveries();
          await orch["settleTrackedContinuations"]();
          expect(transport.prompt).toHaveBeenCalledTimes(2);
        } else {
          for (let minute = 1; minute < 15; minute++) {
            vi.setSystemTime(failedAt + minute * 60_000);
            await orch.reconcileRemoteRecoveries();
            await orch["settleTrackedContinuations"]();
          }
          expect(transport.load).toHaveBeenCalledTimes(15);
          vi.setSystemTime(failedAt + 15 * 60_000);
          await orch.reconcileRemoteRecoveries();
          await orch["settleTrackedContinuations"]();
          await manager["fire"](h.row.id, next);
          expect(transport.load).toHaveBeenCalledTimes(15);
          expect(h.store.turnAttempts.get(first.id)?.state).toBe("cancelled");
          expect(h.store.turnAttempts.get(next.id)?.state).toBe("completed");
          expect(transport.prompt).toHaveBeenCalledTimes(2);
          expect(transport.prompt.mock.calls[1]![0]).not.toMatch(/^continue\n/);
        }
      } finally {
        manager.stop();
        await orch["settleTrackedContinuations"]();
        vi.useRealTimers();
      }
    });
});

describe("#252 actual isolated scheduler + injectTurn, synthetic transport", () => {
  it.each([
    "ownerless exit", "active continuation", "bridge-owned", "unclassified stop", "live mode",
    "automatic sign-in check", "explicit sign-in confirmation",
  ] as const)(
    "reconciles %s without resubmitting the earlier scheduled prompt", async (scenario) => {
      const mode = scenario === "live mode" ? "live" : "isolated";
      const h = setup(mode);
      const orch = h.make();
      const old = scheduledOccurrenceKey(h.row.id, "2026-12-18T15:24:00.000Z");
      const next = scheduledOccurrenceKey(h.row.id, "2026-12-21T18:42:00.000Z");
      const execution = orch.scheduleExecution(h.row);
      h.store.scheduledOccurrences.prepare(old, h.row, () => execution);
      const spec = { id: old.id, target: h.row.channelRef, prompt: "OLD SCHEDULED WORK",
        kind: "scheduled" as const, session: mode, createdUtc: old.scheduledFor! };
      h.store.turnAttempts.registerOwner("boot");
      const original = h.store.turnAttempts.claim(spec, execution.fingerprint, "boot", "schedule");
      h.store.turnAttempts.bind(original, "old-acp");
      h.store.turnAttempts.startPrompt(original);
      const evidence = { ...newSubmissionEvidence("old-acp"), phase: "local_write_completed" as const,
        localWriteCompletedUtc: "2026-12-18T15:24:03.407Z", outcome: "failed" as const,
        finishedUtc: "2026-12-18T15:38:02.454Z",
        failure: { kind: scenario === "unclassified stop" ? "unclassified" as const : "agent_exit" as const } };
      expect(h.store.turnAttempts.recordSubmission(original, evidence)).toBe(true);
      h.store.turnAttempts.suspend(old.id, "boot");
      const continuation = h.store.turnAttempts.claim(spec, execution.fingerprint, "boot", "schedule");
      expect(continuation.generation).toBe(2);
      if (scenario === "bridge-owned") {
        expect(h.store.turnAttempts.recordRemoteRecovery(continuation, {
          version: 1, location: "remote", slot: 1, submissionId: "bridge-submission",
          acpSessionId: "old-acp", delegatedUtc: new Date().toISOString(),
        })).toBe(true);
      }
      h.store.turnAttempts.suspend(old.id, "boot");
      const authRecovery = scenario === "automatic sign-in check" || scenario === "explicit sign-in confirmation";
      if (authRecovery) {
        expect(h.store.turnAttempts.markStalled(old.id, REAUTH_WAITING_TEXT)).toBe(true);
        expect(acceptReauthWait(h.store.turnAttempts, old.id, new Date(), scenario === "automatic sign-in check")).not.toBeNull();
      }
      const stalledReason = h.store.turnAttempts.get(old.id)?.stalledReason;
      const endActivity = scenario === "active continuation" ? orch["scheduledActivity"].begin({
        occurrenceId: old.id, scheduleId: h.row.id, name: h.row.name, platform: h.row.platform,
        channelRef: h.row.channelRef, parentRef: h.row.parentRef, mode,
      }) : undefined;
      transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
      const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
        resolveExecution: row => orch.scheduleExecution(row),
        reconcileOverlap: (pending, incoming, row) => orch.reconcileScheduledOverlap(pending, incoming, row),
        onFire: (id, occurrence) => orch.runScheduledPrompt(id, occurrence) });
      cleanups.push(() => { endActivity?.(); manager.stop(); });
      await manager["fire"](h.row.id, next);
      if (scenario === "ownerless exit") {
        expect(h.store.turnAttempts.get(old.id)).toMatchObject({ state: "cancelled", generation: 2, deliveryDone: false });
        expect(h.store.scheduledOccurrences.get(old.id)?.settled).toBe(true);
        expect(h.store.turnAttempts.get(next.id)?.state).toBe("completed");
        expect(transport.load).not.toHaveBeenCalled();
        expect(transport.prompt).toHaveBeenCalledTimes(1);
        expect(transport.prompt.mock.calls[0]?.[0]).toContain(h.row.promptText);
        expect(h.adapter.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "worker" }),
          expect.stringContaining("Its submission receipt was retained."), expect.objectContaining({ enforceNonce: true }));
      } else {
        expect(h.store.turnAttempts.get(old.id)?.state).toBe("suspended");
        expect(h.store.scheduledOccurrences.get(old.id)?.settled).toBe(false);
        expect(h.store.scheduledOccurrences.get(next.id)).toBeNull();
        expect(transport.prompt).not.toHaveBeenCalled();
        if (authRecovery) {
          expect(h.store.turnAttempts.get(old.id)?.stalledReason).toBe(stalledReason);
          expect(h.adapter.sendMessage).not.toHaveBeenCalled();
        } else if (scenario !== "active continuation") {
          await manager["fire"](h.row.id, scheduledOccurrenceKey(h.row.id, "2026-12-21T18:48:00.000Z"));
          expect(h.adapter.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "worker" }),
            expect.stringContaining("missed its scheduled run"), expect.objectContaining({ enforceNonce: true }));
        }
      }
      expect(h.store.turnAttempts.get(old.id)?.submissions).toEqual([{ ...evidence, generation: 1 }]);
    });

  it.each(["cancelled", "completed", "pending", "active", "suspended", "missing"] as const)(
    "a cron fire reconciles a prior %s attempt before deciding whether it is still running", async state => {
      const h = setup("live");
      const orch = h.make();
      const old = scheduledOccurrenceKey(h.row.id, "2026-10-19T22:30:00.000Z");
      const execution = orch.scheduleExecution(h.row);
      h.store.scheduledOccurrences.prepare(old, h.row, () => execution);
      const spec = { id: old.id, target: h.row.channelRef, prompt: h.row.promptText,
        kind: "scheduled" as const, session: "live" as const, createdUtc: old.scheduledFor! };
      if (state === "pending") h.store.turnAttempts.admit(spec);
      else if (state !== "missing") {
        const attempt = h.store.turnAttempts.claim(spec, execution.fingerprint, "old-boot", "schedule");
        h.store.turnAttempts.bind(attempt, "live-session");
        h.store.turnAttempts.startPrompt(attempt);
        if (state === "cancelled") h.store.turnAttempts.cancel(old.id);
        else if (state === "completed") h.store.turnAttempts.complete(attempt, {
          id: old.id, target: h.row.channelRef, status: "completed", output: "SAVED RESULT",
          finishedUtc: new Date().toISOString() });
        else if (state === "suspended") h.store.turnAttempts.suspend(old.id, "old-boot");
      }
      transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
      const onFire = vi.fn((id: string, key: ReturnType<typeof scheduledOccurrenceKey>) => orch.runScheduledPrompt(id, key));
      const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
        resolveExecution: row => orch.scheduleExecution(row), onFire });
      cleanups.push(() => manager.stop());
      const next = scheduledOccurrenceKey(h.row.id, "2026-10-20T12:00:00.000Z");
      const fire = () => manager["fire"](h.row.id, next);
      await fire();
      const terminal = state === "cancelled" || state === "completed";
      expect(h.store.scheduledOccurrences.get(old.id)?.settled).toBe(terminal);
      expect(transport.prompt).toHaveBeenCalledTimes(terminal ? 1 : 0);
      if (terminal) {
        expect(onFire).toHaveBeenCalledExactlyOnceWith(h.row.id, next);
        expect(h.store.turnAttempts.get(next.id)).toMatchObject({ state: "completed", promptStarted: true });
        await fire();
        expect(transport.prompt).toHaveBeenCalledTimes(1);
        expect(h.store.turnAttempts.get(old.id)?.deliveryDone).toBe(false);
      } else {
        expect(onFire).not.toHaveBeenCalled();
        expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe("skipped: still running");
      }
    });

  it("settles a live occurrence superseded by a human message and admits the next slot without replay", async () => {
    const h = setup("live");
    const orch = h.make();
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    let busy = true;
    Object.assign(h.router, { isBusy: () => busy, abortTurn: vi.fn(async () => { busy = false; release(); }) });
    transport.prompt.mockImplementationOnce(async () => { entered(); await gate; return { stopReason: "cancelled" }; })
      .mockResolvedValue({ stopReason: "end_turn" });
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
      resolveExecution: row => orch.scheduleExecution(row), onFire: (id, key) => orch.runScheduledPrompt(id, key) });
    cleanups.push(() => manager.stop());
    const fire = (key: ReturnType<typeof scheduledOccurrenceKey>) =>
      (manager as unknown as { fire(id: string, key: ReturnType<typeof scheduledOccurrenceKey>): Promise<void> }).fire(h.row.id, key);
    const first = scheduledOccurrenceKey(h.row.id, "2026-10-19T22:30:00.000Z");
    const running = fire(first);
    await started;
    await orch["handleIncomingMessage"]({ channel: { platform: "discord", id: "worker", parentId: "parent" },
      messageId: "interrupt", authorId: "user", authorIsBot: false, text: "HUMAN REPLACEMENT" });
    await running;
    expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "cancelled", promptStarted: true });
    expect(h.store.scheduledOccurrences.get(first.id)?.settled).toBe(true);
    const next = scheduledOccurrenceKey(h.row.id, "2026-10-20T12:00:00.000Z");
    await fire(next);
    expect(h.store.turnAttempts.get(next.id)).toMatchObject({ state: "completed", promptStarted: true });
    expect(transport.prompt).toHaveBeenCalledTimes(3);
    await orch.runScheduledPrompt(h.row.id, first);
    expect(transport.prompt).toHaveBeenCalledTimes(3);
  });

  it.each(["cancelled", "completed"] as const)("boot reconciles a %s scheduled attempt without replaying its prompt", async state => {
    const h = setup("live");
    const key = scheduledOccurrenceKey(h.row.id, "2026-10-19T22:30:00.000Z");
    const first = h.make();
    h.store.scheduledOccurrences.prepare(key, h.row, row => first.scheduleExecution(row));
    const attempt = h.store.turnAttempts.claim({ id: key.id, target: h.row.channelRef, prompt: h.row.promptText,
      kind: "scheduled", session: "live", createdUtc: new Date().toISOString() },
    first.scheduleExecution(h.row).fingerprint, "old-boot", "schedule");
    h.store.turnAttempts.bind(attempt, "live-session");
    h.store.turnAttempts.startPrompt(attempt);
    if (state === "cancelled") h.store.turnAttempts.cancel(key.id);
    else {
      h.store.turnAttempts.complete(attempt, { id: key.id, target: h.row.channelRef, status: "completed",
        output: "SAVED RESULT", finishedUtc: new Date().toISOString() });
      h.store.turnAttempts.markDeliveryDone(key.id);
    }
    await h.make().recoverInterruptedTurns();
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
    expect(transport.prompt).not.toHaveBeenCalled();
    transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
    await h.make().runScheduledPrompt(h.row.id, scheduledOccurrenceKey(h.row.id, "2026-10-20T12:00:00.000Z"));
    expect(transport.prompt).toHaveBeenCalledTimes(1);
    await h.make().runScheduledPrompt(h.row.id, key);
    expect(transport.prompt).toHaveBeenCalledTimes(1);
  });

  describe.each(["discord", "google-chat"])("lookup retries through the real %s scheduled executor", platform => {
    function retained(overrides: Partial<ScheduledPrompt> = {}) {
      const h = setup("isolated", "codex", platform);
      Object.assign(h.row, { model: "saved-job-model", cwd: "/synthetic/saved-job-folder" }, overrides);
      h.store.upsertScheduled(h.row);
      const orch = h.make();
      const key = scheduledOccurrenceKey(h.row.id);
      const execution = orch.scheduleExecution(h.row);
      h.store.scheduledOccurrences.prepare(key, h.row, () => execution);
      h.store.turnAttempts.registerOwner(orch["attemptBoot"]);
      const a = h.store.turnAttempts.claim({ id: key.id, target: h.row.channelRef,
        targetPlatform: platform, kind: "scheduled", session: "isolated", prompt: h.row.promptText,
        createdUtc: new Date().toISOString(), agentId: execution.agentId, location: execution.location,
        model: execution.model, cwd: execution.cwd }, execution.fingerprint, orch["attemptBoot"], "schedule");
      h.store.turnAttempts.bind(a, "retained-schedule-acp"); h.store.turnAttempts.startPrompt(a);
      h.store.turnAttempts.markStalled(a.id, "interrupted while submitted");
      transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
      return { ...h, orch, key };
    }

    it("ignores an unreachable binding thread when the actual output target is healthy", async () => {
      const h = retained({ targetChannel: "healthy-output" });
      const lookup = vi.fn(async (target: { id: string }) => {
        if (target.id === "worker") throw new Error("binding lookup must not be required");
        return { locked: false, archived: false };
      });
      Object.assign(h.adapter, { getThreadLiveState: lookup });
      await h.orch.runScheduledPrompt(h.row.id, h.key);
      expect(lookup).toHaveBeenCalledExactlyOnceWith({ platform, id: "healthy-output" });
      expect(transport.load).toHaveBeenCalledExactlyOnceWith("retained-schedule-acp");
      expect(transport.fresh).not.toHaveBeenCalled(); expect(transport.prompt).toHaveBeenCalledOnce();
      expect(transport.prompt.mock.calls[0]![0]).not.toContain(h.row.promptText);
      expect(h.store.turnAttempts.get(h.key.id)).toMatchObject({ state: "completed", deliveryDone: true });
      expect(h.store.scheduledOccurrences.get(h.key.id)?.settled).toBe(true);
      expect(h.store.turnAttempts.get(h.key.id)?.resumeLookupFailure).toBeUndefined();
    });

    it("recovers a failed lookup as archived/unlocked with its saved model/folder and one continuation", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
        const h = retained({ targetChannel: "output" });
        const lookup = vi.fn(async (): Promise<{ locked: boolean; archived: boolean }> => { throw new Error("synthetic output outage"); });
        Object.assign(h.adapter, { getThreadLiveState: lookup });
        const inner = vi.spyOn(h.orch as any, "runScheduledPromptInner");
        const run = vi.spyOn(h.orch as any, "runIsolatedScheduledJob");
        await h.orch.runScheduledPrompt(h.row.id, h.key);
        const first = h.store.turnAttempts.get(h.key.id)!;
        expect(first).toMatchObject({ state: "suspended", generation: 2, promptStarted: true,
          resumeLookupFailure: { firstFailedUtc: new Date(start).toISOString(), waiting: true } });
        expect(transport.prompt).not.toHaveBeenCalled();
        const listed = await h.orch["collectInterruptedRows"]("worker");
        expect(listed.find(row => row.id === h.key.id)?.actions).toContain("resume");
        const firstDeadline = first.resumeLookupFailure!.firstFailedUtc;
        vi.setSystemTime(start + 60_000); await h.orch.reconcileRemoteRecoveries();
        await h.orch["settleTrackedContinuations"]();
        expect(h.store.turnAttempts.get(h.key.id)).toMatchObject({ generation: 3,
          resumeLookupFailure: { firstFailedUtc: firstDeadline, waiting: true } });
        lookup.mockResolvedValue({ locked: false, archived: true });
        vi.setSystemTime(start + 120_000); await h.orch.reconcileRemoteRecoveries();
        await h.orch["settleTrackedContinuations"]();
        expect(inner).toHaveBeenCalledTimes(3); expect(lookup).toHaveBeenCalledTimes(3);
        expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: h.row.model, cwd: h.row.cwd,
          channel: { platform, id: "output" }, owned: expect.objectContaining({ operatorResume: false }) }));
        expect(transport.load).toHaveBeenCalledExactlyOnceWith("retained-schedule-acp");
        expect(transport.fresh).not.toHaveBeenCalled(); expect(transport.prompt).toHaveBeenCalledOnce();
        expect(transport.prompt.mock.calls[0]![0]).toContain("continue");
        expect(transport.prompt.mock.calls[0]![0]).not.toContain(h.row.promptText);
        expect(h.store.turnAttempts.get(h.key.id)).toMatchObject({ generation: 4, state: "completed", deliveryDone: true,
          spec: { model: h.row.model, cwd: h.row.cwd }, resumeLookupFailure: { firstFailedUtc: firstDeadline, waiting: false } });
        expect(h.store.scheduledOccurrences.get(h.key.id)?.settled).toBe(true);
        expect(h.adapter.sendMessage.mock.calls.some(([, text]) => text.includes("Cancelled"))).toBe(false);
      } finally { vi.useRealTimers(); }
    });

    it("keeps the first deadline over repeated claims, then leaves manual Resume available", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
        const h = retained();
        const lookup = vi.fn(async (): Promise<{ locked: boolean; archived: boolean }> => { throw new Error("persistent lookup outage"); });
        Object.assign(h.adapter, { getThreadLiveState: lookup });
        await h.orch.runScheduledPrompt(h.row.id, h.key);
        for (let minute = 1; minute <= 16; minute++) {
          vi.setSystemTime(start + minute * 60_000); await h.orch.reconcileRemoteRecoveries();
          await h.orch["settleTrackedContinuations"]();
        }
        expect(lookup).toHaveBeenCalledTimes(15);
        expect(transport.prompt).not.toHaveBeenCalled();
        expect(h.store.turnAttempts.get(h.key.id)).toMatchObject({ state: "suspended", generation: 16,
          resumeLookupFailure: { firstFailedUtc: new Date(start).toISOString(), waiting: true } });
        expect((await h.orch["collectInterruptedRows"]("worker")).find(row => row.id === h.key.id)?.actions).toContain("resume");
        lookup.mockResolvedValue({ locked: false, archived: true });
        const manualRun = vi.spyOn(h.orch, "runScheduledPrompt");
        await h.orch.resumeTurnManually(h.key.id);
        await manualRun.mock.results.at(-1)!.value;
        await h.orch["settleTrackedContinuations"]();
        expect(transport.prompt).toHaveBeenCalledOnce();
        expect(h.store.turnAttempts.get(h.key.id)?.state).toBe("completed");
      } finally { vi.useRealTimers(); }
    });

    it("expires a hung scheduled lookup without letting its late answer continue or alter the retained cause", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      let release!: (state: { locked: boolean; archived: boolean }) => void;
      try {
        const start = Date.parse("2026-12-22T12:00:00.000Z"); vi.setSystemTime(start);
        const h = retained();
        const lookup = vi.fn(async (): Promise<{ locked: boolean; archived: boolean }> => { throw new Error("original lookup outage"); });
        Object.assign(h.adapter, { getThreadLiveState: lookup });
        await h.orch.runScheduledPrompt(h.row.id, h.key);
        let entered!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        const blocked = new Promise<{ locked: boolean; archived: boolean }>(resolve => { release = resolve; });
        lookup.mockImplementation(() => { entered(); return blocked; });
        vi.setSystemTime(start + 60_000); await h.orch.reconcileRemoteRecoveries(); await started;
        vi.setSystemTime(start + 15 * 60_000); await h.orch.reconcileRemoteRecoveries();
        const expired = h.store.turnAttempts.get(h.key.id)!;
        expect(expired).toMatchObject({ state: "suspended", generation: 3,
          stalledReason: expect.stringContaining("original lookup outage") });
        release({ locked: false, archived: false }); await h.orch["settleTrackedContinuations"]();
        expect(h.store.turnAttempts.get(h.key.id)).toEqual(expired);
        expect(transport.prompt).not.toHaveBeenCalled(); expect(transport.load).not.toHaveBeenCalled();
        expect(h.orch["resumeLookupRetries"]?.size).toBe(0);
      } finally { release?.({ locked: false, archived: false }); vi.useRealTimers(); }
    });

    it("a never-started occurrence keeps skipped: target unreachable without enrolment", async () => {
      const h = setup("isolated", "codex", platform), orch = h.make();
      Object.assign(h.adapter, { getThreadLiveState: vi.fn(async () => { throw new Error("new target outage"); }) });
      const key = scheduledOccurrenceKey(h.row.id);
      await orch.runScheduledPrompt(h.row.id, key);
      expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe("skipped: target unreachable");
      expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", promptStarted: false });
      expect(h.store.turnAttempts.get(key.id)?.resumeLookupFailure).toBeUndefined();
      expect(transport.prompt).not.toHaveBeenCalled(); expect(transport.fresh).not.toHaveBeenCalled();
    });
  });

  it("a later schedule tick resumes its parked isolated ACP session, preserving the frozen cwd and original prompt", async () => {
    const h = setup("isolated", "claude");
    h.row.cwd = "/synthetic/frozen-schedule-cwd";
    h.store.upsertScheduled(h.row);
    const orch = h.make();
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
      resolveExecution: row => orch.scheduleExecution(row), onFire: (id, key) => orch.runScheduledPrompt(id, key) });
    cleanups.push(() => manager.stop());
    transport.prompt.mockRejectedValueOnce(new ReauthParked({ action: "park", reason: "Authentication required",
      park: { errorKind: "auth_required" } }, new Error("Authentication required")));
    const key = scheduledOccurrenceKey(h.row.id, "2026-10-14T11:30:00.000Z");
    await orch.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "suspended", promptStarted: true,
      acpSessionId: "new-disposable-session" });
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toContain("waiting for provider sign-in since");
    transport.prompt.mockResolvedValueOnce({ stopReason: "end_turn" });
    await (manager as unknown as { fire(id: string, key: ReturnType<typeof scheduledOccurrenceKey>): Promise<void> })
      .fire(h.row.id, scheduledOccurrenceKey(h.row.id, "2026-10-14T12:00:00.000Z"));
    await (orch as unknown as { settleTrackedContinuations(): Promise<void> }).settleTrackedContinuations();
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", generation: 2,
      acpSessionId: "new-disposable-session", spec: { cwd: h.row.cwd } });
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
    expect(h.store.scheduledOccurrences.pending()).toEqual([]);
    expect(transport.fresh).toHaveBeenCalledOnce();
    expect(transport.load).toHaveBeenCalledWith("new-disposable-session");
    expect(transport.prompt).toHaveBeenCalledTimes(2);
    expect(transport.prompt.mock.calls[1]![0]).toContain("continue");
    expect(unquotedSends(transport.prompt)).toBe(1);
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe("ok");
  });

  it.each([false, true])("a tick preserves job cwd/model through retained bridge handback; delayed=%s", async delayed => {
    const h = setup("isolated", "claude");
    h.row.cwd = "/synthetic/frozen-scheduled-folder";
    h.row.model = "frozen-job-model";
    h.store.upsertScheduled(h.row);
    const orch = h.make();
    const first = scheduledOccurrenceKey(h.row.id, "2026-12-22T01:00:00.000Z");
    const binding = { version: 1 as const, location: "local", slot: 19,
      submissionId: first.id, acpSessionId: "new-disposable-session", delegatedUtc: new Date().toISOString() };
    transport.prompt.mockImplementationOnce(async () => {
      expect(h.store.turnAttempts.recordRemoteRecovery(h.store.turnAttempts.get(first.id)!, binding)).toBe(true);
      throw new ReauthParked({ action: "park", reason: "Authentication required",
        park: { errorKind: "auth_required" } }, new Error("Authentication required"));
    }).mockResolvedValue({ stopReason: "end_turn" });
    await orch.runScheduledPrompt(h.row.id, first);
    expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "suspended", remoteRecovery: binding });
    let disarm = !delayed;
    const sendCmd = vi.fn(async (action: string) => {
      if (action === "listSlots") return { health: [{ slot: 19, alive: true, attached: true }] };
      if (action === "disarmRung1Recovery") return { disarmed: disarm };
      throw new Error(`unexpected retained-binding command: ${action}`);
    });
    const hub = orch["bridgeHub"]!;
    const mux = hub.get("local")!.mux;
    Object.assign(mux, { sendCmd });
    Object.assign(hub, { muxFor: () => mux });
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
      resolveExecution: row => orch.scheduleExecution(row), onFire: (id, key) => orch.runScheduledPrompt(id, key) });
    cleanups.push(() => manager.stop());
    await manager["fire"](h.row.id, scheduledOccurrenceKey(h.row.id, "2026-12-22T01:01:00.000Z"));
    await orch["settleTrackedContinuations"]();
    if (delayed) {
      expect(transport.prompt).toHaveBeenCalledTimes(1);
      expect(h.store.turnAttempts.get(first.id)?.remoteRecovery).toMatchObject(binding);
      disarm = true;
      await orch.reconcileRemoteRecoveries();
      await orch["settleTrackedContinuations"]();
    }
    expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "completed", generation: 2,
      acpSessionId: binding.acpSessionId, spec: { cwd: h.row.cwd, model: h.row.model } });
    expect(transport.loadOptions.mock.calls.at(-1)![0]).toMatchObject({ cwd: h.row.cwd, model: h.row.model });
    expect(transport.fresh).toHaveBeenCalledOnce();
    expect(transport.load).toHaveBeenCalledWith(binding.acpSessionId);
    expect(transport.prompt).toHaveBeenCalledTimes(2);
    expect(transport.prompt.mock.calls[1]![0]).toMatch(/^continue\n/);
    expect(unquotedSends(transport.prompt)).toBe(1);
  });

  it.each(["unbound", "immediate", "delayed"] as const)("a sign-in click preserves job model/folder through %s handback", async mode => {
    const h = setup("isolated", "claude");
    h.row.cwd = "/synthetic/signin-job-folder";
    h.row.model = "signin-job-model";
    h.store.upsertScheduled(h.row);
    Object.assign(h.adapter, { sendChoiceCard: vi.fn(async (channel: unknown) => ({ channel, id: "signin-card" })),
      editChoiceCard: vi.fn(async () => {}) });
    const orch = h.make();
    (orch as any).config.DISCORD_ALLOWED_USER_IDS = new Set(["user"]);
    const first = scheduledOccurrenceKey(h.row.id, "2026-12-22T01:30:00.000Z");
    const binding = { version: 1 as const, location: "local", slot: 23,
      submissionId: first.id, acpSessionId: "new-disposable-session", delegatedUtc: new Date().toISOString() };
    transport.prompt.mockImplementationOnce(async () => {
      if (mode !== "unbound") expect(h.store.turnAttempts.recordRemoteRecovery(h.store.turnAttempts.get(first.id)!, binding)).toBe(true);
      throw new ReauthParked({ action: "park", reason: "Authentication required",
        park: { errorKind: "auth_required" } }, new Error("Authentication required"));
    }).mockResolvedValue({ stopReason: "end_turn" });
    await orch.runScheduledPrompt(h.row.id, first);
    expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "suspended", promptStarted: true });
    let disarm = mode !== "delayed";
    const hub = orch["bridgeHub"]!;
    const mux = hub.get("local")!.mux;
    Object.assign(mux, { sendCmd: async (action: string) => {
      if (action === "listSlots") return { health: [{ slot: 23, alive: true, attached: true }] };
      if (action === "disarmRung1Recovery") return { disarmed: disarm };
      throw new Error(`unexpected retained-binding command: ${action}`);
    } });
    Object.assign(hub, { muxFor: () => mux });
    const card = h.store.listOpenChoiceCards("discord", h.row.channelRef)[0]!;
    expect(card).toBeDefined();
    await orch["handleChoiceCardInteraction"]({ kind: "button", channel: { platform: "discord", id: "worker" },
      customId: makeChoiceCustomId(card.id, 0), messageId: card.messageId!, userId: "user", userName: "Fixture",
      deferUpdate: async () => {}, replyEphemeral: async () => {}, followUpEphemeral: async () => {}, showModal: async () => {} });
    await orch["settleTrackedContinuations"]();
    if (mode === "delayed") {
      expect(transport.prompt).toHaveBeenCalledTimes(1);
      expect(h.store.turnAttempts.get(first.id)?.remoteRecovery).toMatchObject(binding);
      disarm = true;
      await orch.reconcileRemoteRecoveries();
      await orch["settleTrackedContinuations"]();
    }
    expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "completed", generation: 2,
      acpSessionId: binding.acpSessionId, spec: { cwd: h.row.cwd, model: h.row.model } });
    expect(transport.loadOptions.mock.calls.at(-1)![0]).toMatchObject({ cwd: h.row.cwd, model: h.row.model });
    expect(transport.fresh).toHaveBeenCalledOnce();
    expect(transport.load).toHaveBeenCalledWith(binding.acpSessionId);
    expect(transport.prompt).toHaveBeenCalledTimes(2);
    expect(transport.prompt.mock.calls[1]![0]).toMatch(/^continue\n/);
    expect(unquotedSends(transport.prompt)).toBe(1);
  });

  it.each([false, true])("confirms sign-in while the scheduled continuation is blocked; fails again=%s", async failsAgain => {
    const h = setup("isolated", "claude");
    h.row.cwd = "/synthetic/blocked-signin-folder";
    h.row.model = "blocked-signin-model";
    h.store.upsertScheduled(h.row);
    Object.assign(h.adapter, { sendChoiceCard: vi.fn(async (channel: unknown) => ({ channel, id: "signin-card" })),
      editChoiceCard: vi.fn(async () => {}) });
    const orch = h.make();
    (orch as any).config.DISCORD_ALLOWED_USER_IDS = new Set(["user"]);
    const first = scheduledOccurrenceKey(h.row.id);
    const authFailure = () => new ReauthParked({ action: "park", reason: "Authentication required",
      park: { errorKind: "auth_required" } }, new Error("Authentication required"));
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    transport.prompt.mockRejectedValueOnce(authFailure()).mockImplementationOnce(async () => {
      entered(); await gate;
      if (failsAgain) throw authFailure();
      return { stopReason: "end_turn" };
    });
    await orch.runScheduledPrompt(h.row.id, first);
    const card = h.store.listOpenChoiceCards("discord", h.row.channelRef)[0]!;
    const confirmation = vi.fn(async (_text: string) => {});
    const click = orch["handleChoiceCardInteraction"]({ kind: "button", channel: { platform: "discord", id: "worker" },
      customId: makeChoiceCustomId(card.id, 0), messageId: card.messageId!, userId: "user", userName: "Fixture",
      deferUpdate: async () => {}, replyEphemeral: async () => {}, followUpEphemeral: confirmation, showModal: async () => {} });
    try {
      await started;
      await vi.waitFor(() => expect(confirmation).toHaveBeenCalledExactlyOnceWith(
        "Continuing the parked turn. The original prompt is not sent again."));
      await click;
      expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "active", generation: 2,
        spec: { model: h.row.model, cwd: h.row.cwd } });
      expect(transport.loadOptions.mock.calls.at(-1)![0]).toMatchObject({ model: h.row.model, cwd: h.row.cwd });
      const drained = vi.fn();
      const drain = orch["settleTrackedContinuations"]().then(drained);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(drained).not.toHaveBeenCalled();
      release(); await drain;
      expect(h.store.turnAttempts.get(first.id)?.state).toBe(failsAgain ? "suspended" : "completed");
      expect(h.store.getScheduled(h.row.id)?.lastStatus).toContain(failsAgain ? "waiting for provider sign-in since" : "ok");
      expect(transport.prompt).toHaveBeenCalledTimes(2);
      expect(transport.prompt.mock.calls[1]![0]).toMatch(/^continue\n/);
      expect(unquotedSends(transport.prompt)).toBe(1);
    } finally { release(); await click; await orch["settleTrackedContinuations"](); }
  });

  it("Workflows Resume still selects the thread model/folder instead of the job overrides", async () => {
    const h = setup(); simulateRetiredOwnerProcess();
    h.row.cwd = "/synthetic/workflow-job-folder";
    h.row.model = "workflow-job-model";
    h.store.upsertScheduled(h.row);
    const orch = h.make();
    const first = scheduledOccurrenceKey(h.row.id);
    transport.prompt.mockImplementationOnce(async () => { orch.suspendForRestart(); throw new Error("cutoff"); });
    await orch.runScheduledPrompt(h.row.id, first);
    expect(h.store.turnAttempts.get(first.id)?.state).toBe("suspended");
    const fresh = h.make();
    transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
    const run = vi.spyOn(fresh, "runScheduledPrompt");
    expect(await fresh.resumeTurnManually(first.id)).toContain("Continuation requested");
    expect(run).toHaveBeenCalledWith(h.row.id, expect.objectContaining({ id: first.id }), true, undefined, undefined, false);
    await run.mock.results[0]!.value;
    expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "completed", generation: 2,
      spec: { cwd: "/synthetic", model: "test" } });
    expect(transport.loadOptions.mock.calls.at(-1)![0]).toMatchObject({ cwd: "/synthetic", model: "test" });
    expect(transport.prompt).toHaveBeenCalledTimes(2);
    expect(transport.prompt.mock.calls[1]![0]).toMatch(/^continue\n/);
  });

  it.each(["unbound", "immediate", "delayed"] as const)("proven sign-in preserves job model/folder through %s handback", async mode => {
    const h = setup("isolated", "claude");
    h.row.cwd = "/synthetic/proven-job-folder";
    h.row.model = "proven-job-model";
    h.store.upsertScheduled(h.row);
    const orch = h.make();
    const first = scheduledOccurrenceKey(h.row.id, "2026-12-22T02:00:00.000Z");
    const binding = { version: 1 as const, location: "local", slot: 29,
      submissionId: first.id, acpSessionId: "new-disposable-session", delegatedUtc: new Date().toISOString() };
    transport.prompt.mockImplementationOnce(async () => {
      if (mode !== "unbound") expect(h.store.turnAttempts.recordRemoteRecovery(h.store.turnAttempts.get(first.id)!, binding)).toBe(true);
      throw new ReauthParked({ action: "park", reason: "Authentication required",
        park: { errorKind: "auth_required" } }, new Error("Authentication required"));
    }).mockResolvedValue({ stopReason: "end_turn" });
    await orch.runScheduledPrompt(h.row.id, first);
    const held = h.store.turnAttempts.get(first.id)!;
    expect(held).toMatchObject({ state: "suspended", promptStarted: true });
    let disarm = mode !== "delayed";
    const hub = orch["bridgeHub"]!;
    const mux = hub.get("local")!.mux;
    Object.assign(mux, { sendCmd: async (action: string) => {
      if (action === "listSlots") return { health: [{ slot: 29, alive: true, attached: true }] };
      if (action === "disarmRung1Recovery") return { disarmed: disarm };
      throw new Error(`unexpected retained-binding command: ${action}`);
    } });
    Object.assign(hub, { muxFor: () => mux });
    const a = h.store.turnAttempts;
    a.registerOwner("proof-owner");
    const proof = a.claim({ id: "independent-real-reply", target: "proof-thread", session: "live",
      prompt: "SYNTHETIC INDEPENDENT REPLY", kind: "handoff", createdUtc: new Date().toISOString() }, held.identity, "proof-owner");
    a.bind(proof, "independent-proof-acp"); a.startPrompt(proof);
    const finished = new Date(Date.now() + 1).toISOString();
    const evidence = { ...newSubmissionEvidence("independent-proof-acp"), phase: "rpc_invoked" as const,
      outcome: "completed" as const, rpcInvokedUtc: finished, finishedUtc: finished };
    observeClaudeSubmission(evidence, { sessionId: "independent-proof-acp", message: { type: "stream_event",
      parent_tool_use_id: null, event: { type: "message_start", message: { id: "synthetic-provider-message", model: "claude-fixture" } } } });
    expect(a.recordSubmission(proof, evidence)).toBe(true);
    expect(a.complete(proof, { id: proof.id, target: proof.spec.target, status: "completed",
      output: "SYNTHETIC REPLY", finishedUtc: finished })).toBe(true);
    await orch["settleTrackedContinuations"]();
    if (mode === "delayed") {
      expect(transport.prompt).toHaveBeenCalledTimes(1);
      expect(a.get(first.id)?.remoteRecovery).toMatchObject(binding);
      disarm = true;
      await orch.reconcileRemoteRecoveries();
      await orch["settleTrackedContinuations"]();
    }
    expect(a.get(first.id)).toMatchObject({ state: "completed", generation: 2,
      automaticReauthProof: proof.id, spec: { cwd: h.row.cwd, model: h.row.model } });
    expect(transport.loadOptions.mock.calls.at(-1)![0]).toMatchObject({ cwd: h.row.cwd, model: h.row.model });
    expect(transport.fresh).toHaveBeenCalledOnce();
    expect(transport.load).toHaveBeenCalledWith(binding.acpSessionId);
    expect(transport.prompt).toHaveBeenCalledTimes(2);
    expect(transport.prompt.mock.calls[1]![0]).toMatch(/^continue\n/);
    expect(unquotedSends(transport.prompt)).toBe(1);
    for (let tick = 0; tick < 3; tick++) await orch.reconcileRemoteRecoveries();
    await orch["settleTrackedContinuations"]();
    expect(transport.prompt).toHaveBeenCalledTimes(2);
  });

  it.each(["scheduled tick", "provider reply"] as const)("a genuine cron retries accepted %s after a pre-claim refusal clears", async source => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-12-22T03:00:00.000Z"));
    const h = setup("isolated", "claude");
    h.row.cwd = "/synthetic/cron-owned-folder";
    h.row.model = "cron-owned-model";
    h.store.upsertScheduled(h.row);
    const old = h.make();
    const first = scheduledOccurrenceKey(h.row.id, new Date().toISOString());
    transport.prompt.mockRejectedValueOnce(new ReauthParked({ action: "park", reason: "Authentication required",
      park: { errorKind: "auth_required" } }, new Error("Authentication required")))
      .mockResolvedValue({ stopReason: "end_turn" });
    await old.runScheduledPrompt(h.row.id, first);
    const held = h.store.turnAttempts.get(first.id)!;
    old.suspendForRestart();
    const orch = h.make();
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
      resolveExecution: row => orch.scheduleExecution(row), onFire: (id, key) => orch.runScheduledPrompt(id, key),
      reconcileOverlap: (pending, next, row) => orch.reconcileScheduledOverlap(pending, next, row) });
    try {
      manager.start();
      await manager.drain();
      let proofId: string | null = null;
      if (source === "provider reply") {
        const a = h.store.turnAttempts;
        a.registerOwner("cadence-proof-owner");
        const proof = a.claim({ id: "cadence-proof", target: "proof-thread", session: "live",
          prompt: "SYNTHETIC INDEPENDENT REPLY", kind: "handoff", createdUtc: new Date().toISOString() }, held.identity, "cadence-proof-owner");
        a.bind(proof, "cadence-proof-acp"); a.startPrompt(proof);
        const finished = new Date(Date.now() + 1).toISOString();
        const evidence = { ...newSubmissionEvidence("cadence-proof-acp"), phase: "rpc_invoked" as const,
          outcome: "completed" as const, rpcInvokedUtc: finished, finishedUtc: finished };
        observeClaudeSubmission(evidence, { sessionId: "cadence-proof-acp", message: { type: "stream_event",
          parent_tool_use_id: null, event: { type: "message_start", message: { id: "synthetic-cadence-message", model: "claude-fixture" } } } });
        expect(a.recordSubmission(proof, evidence)).toBe(true);
        expect(a.complete(proof, { id: proof.id, target: proof.spec.target, status: "completed",
          output: "SYNTHETIC REPLY", finishedUtc: finished })).toBe(true);
        await orch["settleTrackedContinuations"]();
        proofId = proof.id;
        expect(a.get(first.id)).toMatchObject({ generation: held.generation, state: "suspended", automaticReauthProof: proofId });
      }
      await vi.advanceTimersByTimeAsync(60_000);
      await manager.drain(); await orch["settleTrackedContinuations"]();
      expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "suspended", generation: held.generation,
        stalledReason: expect.stringContaining(source === "provider reply" ? "provider reply confirmed" : "scheduled tick authorized") });
      expect(transport.prompt).toHaveBeenCalledTimes(1);
      retireFixtureBoot(h.store, held.ownerBoot);
      await orch.reconcileRemoteRecoveries(); await orch["settleTrackedContinuations"]();
      expect(transport.prompt).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await manager.drain(); await orch["settleTrackedContinuations"]();
      expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "completed", generation: 2,
        acpSessionId: held.acpSessionId, automaticReauthProof: proofId, spec: { cwd: h.row.cwd, model: h.row.model } });
      expect(transport.loadOptions.mock.calls.at(-1)![0]).toMatchObject({ cwd: h.row.cwd, model: h.row.model });
      expect(transport.prompt).toHaveBeenCalledTimes(2);
      expect(transport.prompt.mock.calls[1]![0]).toMatch(/^continue\n/);
      expect(unquotedSends(transport.prompt)).toBe(1);
      expect(h.store.scheduledOccurrences.get(first.id)?.settled).toBe(true);
    } finally { manager.stop(); orch.suspendForRestart(); vi.useRealTimers(); }
  });

  it("a live-session schedule retries once on its next tick after normally completed inbound history", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-22T01:00:00.000Z"));
    try {
      const h = setup("live", "claude");
      const orch = h.make();
      transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
      for (const messageId of ["history-1", "history-2", "history-3"]) {
        vi.setSystemTime(new Date(Date.now() + 60_000));
        await orch["handleIncomingMessage"]({ messageId, channel: { platform: "discord", id: "worker" },
          authorId: "user", authorIsBot: false, text: `SYNTHETIC ${messageId}` });
        await orch["channelQueues"].get("worker");
        expect(h.store.turnAttempts.get(`inbound-${messageId}`)).toMatchObject({ state: "completed",
          promptStarted: true, acpSessionId: "live-session" });
      }
      expect(transport.prompt).toHaveBeenCalledTimes(3);
      const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
        resolveExecution: row => orch.scheduleExecution(row), onFire: (id, key) => orch.runScheduledPrompt(id, key) });
      cleanups.push(() => manager.stop());
      vi.setSystemTime(new Date("2026-12-22T02:00:00.000Z"));
      transport.prompt.mockRejectedValueOnce(new ReauthParked({ action: "park", reason: "Authentication required",
        park: { errorKind: "auth_required" } }, new Error("Authentication required")));
      const first = scheduledOccurrenceKey(h.row.id, new Date().toISOString());
      await manager["fire"](h.row.id, first);
      const parked = h.store.turnAttempts.get(first.id)!;
      expect(parked).toMatchObject({ state: "suspended", promptStarted: true, acpSessionId: "live-session" });
      expect(h.store.turnAttempts.canConfirmReauth(first.id)).toBe(true);
      vi.setSystemTime(new Date("2026-12-22T02:01:00.000Z"));
      await manager["fire"](h.row.id, scheduledOccurrenceKey(h.row.id, new Date().toISOString()));
      await orch["settleTrackedContinuations"]();
      await orch.reconcileRemoteRecoveries();
      expect(transport.prompt).toHaveBeenCalledTimes(5);
      expect(transport.prompt.mock.calls[4]![0]).toMatch(/^continue\n/);
      expect(unquotedSends(transport.prompt)).toBe(1);
      expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "completed", generation: 2,
        acpSessionId: "live-session" });
      expect(h.store.scheduledOccurrences.get(first.id)?.settled).toBe(true);
      expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe("ok");
      expect(transport.fresh).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(["live", "isolated"] as const)("three signed-out %s ticks make three attempts; passive recovery adds none", async mode => {
    const h = setup(mode, "claude");
    const orch = h.make();
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
      resolveExecution: row => orch.scheduleExecution(row), onFire: (id, key) => orch.runScheduledPrompt(id, key) });
    cleanups.push(() => manager.stop());
    transport.prompt.mockRejectedValue(new ReauthParked({ action: "park", reason: "Authentication required",
      park: { errorKind: "auth_required" } }, new Error("Authentication required")));
    const first = scheduledOccurrenceKey(h.row.id, "2026-12-22T10:00:00.000Z");
    for (const [i, due] of ["2026-12-22T10:00:00.000Z", "2026-12-22T10:01:00.000Z", "2026-12-22T10:02:00.000Z"].entries()) {
      await manager["fire"](h.row.id, scheduledOccurrenceKey(h.row.id, due));
      await orch["settleTrackedContinuations"]();
      expect(transport.prompt).toHaveBeenCalledTimes(i + 1);
      expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "suspended", generation: i + 1 });
    }
    const held = h.store.turnAttempts.get(first.id)!;
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      for (const elapsed of [60_000, 15 * 60_000, 8 * 60 * 60_000]) {
        await vi.advanceTimersByTimeAsync(elapsed);
        await orch.recoverWaitingTurns("local");
        await orch.reconcileRemoteRecoveries();
        await orch["settleTrackedContinuations"]();
      }
      const restarted = h.make();
      await restarted.recoverInterruptedTurns();
      await restarted.runScheduledPrompt(h.row.id, first);
      await restarted["settleTrackedContinuations"]();
      expect(transport.prompt).toHaveBeenCalledTimes(3);
      expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "suspended", generation: held.generation,
        stalledReason: held.stalledReason, acpSessionId: held.acpSessionId });
      expect(unquotedSends(transport.prompt)).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("catch-up of many missed ticks grants only one retry of the parked occurrence", async () => {
    const h = setup("isolated", "claude");
    const orch = h.make();
    transport.prompt.mockRejectedValue(new ReauthParked({ action: "park", reason: "Authentication required",
      park: { errorKind: "auth_required" } }, new Error("Authentication required")));
    const first = scheduledOccurrenceKey(h.row.id, "2026-12-22T08:00:00.000Z");
    await orch.runScheduledPrompt(h.row.id, first);
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
      resolveExecution: row => orch.scheduleExecution(row), onFire: (id, key) => orch.runScheduledPrompt(id, key) });
    cleanups.push(() => manager.stop());
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-22T12:00:00.000Z"));
      h.store.upsertScheduled({ ...h.store.getScheduled(h.row.id)!, nextRunUtc: "2026-12-22T09:00:00.000Z" });
      manager.start();
      await manager.drain();
      await orch["settleTrackedContinuations"]();
      expect(transport.prompt).toHaveBeenCalledTimes(2);
      expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "suspended", generation: 2 });
      expect(h.store.scheduledOccurrences.pending()).toHaveLength(1);
      expect(h.store.getScheduled(h.row.id)?.nextRunUtc).toBe("2026-12-22T12:01:00.000Z");
    } finally { manager.stop(); vi.useRealTimers(); }
  });

  it.each(["click-first", "tick-first"] as const)("a concurrent card and genuine tick retry once: %s", async order => {
    const h = setup("isolated", "claude");
    Object.assign(h.adapter, { sendChoiceCard: vi.fn(async (channel: unknown) => ({ channel, id: "reauth-card" })),
      editChoiceCard: vi.fn(async () => {}) });
    const orch = h.make();
    (orch as any).config.DISCORD_ALLOWED_USER_IDS = new Set(["user"]);
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
      resolveExecution: row => orch.scheduleExecution(row), onFire: (id, key) => orch.runScheduledPrompt(id, key) });
    cleanups.push(() => manager.stop());
    transport.prompt.mockRejectedValueOnce(new ReauthParked({ action: "park", reason: "Authentication required",
      park: { errorKind: "auth_required" } }, new Error("Authentication required")));
    const first = scheduledOccurrenceKey(h.row.id, "2026-12-22T10:00:00.000Z");
    await orch.runScheduledPrompt(h.row.id, first);
    const card = h.store.listOpenChoiceCards("discord", h.row.channelRef)[0]!;
    expect(card).toBeDefined();
    transport.prompt.mockResolvedValueOnce({ stopReason: "end_turn" });
    const click = () => orch["handleChoiceCardInteraction"]({ kind: "button", channel: { platform: "discord", id: "worker" },
      customId: makeChoiceCustomId(card.id, 0), messageId: card.messageId!, userId: "user", userName: "Fixture",
      deferUpdate: async () => {}, replyEphemeral: async () => {}, followUpEphemeral: async () => {}, showModal: async () => {} });
    const tick = () => manager["fire"](h.row.id, scheduledOccurrenceKey(h.row.id, "2026-12-22T10:01:00.000Z"));
    await Promise.all(order === "click-first" ? [click(), tick()] : [tick(), click()]);
    await orch["settleTrackedContinuations"]();
    expect(transport.prompt).toHaveBeenCalledTimes(2);
    expect(h.store.turnAttempts.get(first.id)).toMatchObject({ state: "completed", generation: 2,
      acpSessionId: "new-disposable-session" });
    expect(transport.fresh).toHaveBeenCalledOnce();
    expect(transport.load).toHaveBeenCalledOnce();
    expect(unquotedSends(transport.prompt)).toBe(1);
  });

  it("retains the exact live schedule suspension from runtime binding", async () => {
    const h = setup("live");
    const orch = h.make();
    const key = scheduledOccurrenceKey(h.row.id);
    const reason = "scheduled runtime binding refused after successful acquisition";
    vi.spyOn(h.store.turnAttempts, "bindRuntime").mockImplementationOnce(() => {
      expect(h.router.getOrStartRuntime).toHaveBeenCalledOnce();
      throw DispatchSuspendedError.defect(key.id, reason);
    });
    const notice = vi.spyOn(orch as any, "notifyParkedTurn").mockResolvedValue(undefined);

    await orch.runScheduledPrompt(h.row.id, key);

    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "suspended", stalledReason: reason });
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toBe(`retained: ${reason}`);
    expect(notice.mock.calls.some(([attempt]) => (attempt as { stalledReason?: string }).stalledReason === reason)).toBe(true);
    expect(transport.prompt).not.toHaveBeenCalled();
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(false);
  });

  it("detaches a bridge-owned live schedule at restart cutoff without posting a parked notice", async () => {
    const h = setup("live"); const orch = h.make();
    const key = scheduledOccurrenceKey(h.row.id);
    const notice = vi.spyOn(orch as any, "notifyParkedTurn");
    const binding = { version: 1 as const, location: "local", slot: 19,
      submissionId: "scheduled-submission", acpSessionId: "live-session", delegatedUtc: new Date().toISOString() };
    transport.prompt.mockImplementationOnce(async () => {
      const attempt = h.store.turnAttempts.get(key.id)!;
      expect(attempt.promptStarted).toBe(true);
      expect(h.store.turnAttempts.recordRemoteRecovery(attempt, binding)).toBe(true);
      orch.suspendForRestart();
      throw new Error("ACP connection closed");
    });
    await orch.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "suspended", generation: 1,
      stalledUtc: null, stalledReason: null, stallNoticeUtc: null,
      remoteRecovery: { submissionId: binding.submissionId, acpSessionId: binding.acpSessionId } });
    expect(notice).not.toHaveBeenCalled();
    expect(h.store.listOpenChoiceCards("discord")).toEqual([]);
    expect(h.adapter.sendMessage.mock.calls.some(call => call[1].includes("parked"))).toBe(false);
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(false);
    expect(transport.prompt).toHaveBeenCalledOnce();
  });

  it("still parks a suspended-return defect when no restart cutoff occurred", async () => {
    const h = setup("live"); const orch = h.make();
    const key = scheduledOccurrenceKey(h.row.id);
    const notice = vi.spyOn(orch as any, "notifyParkedTurn").mockResolvedValue(undefined);
    vi.spyOn(orch as any, "handleIncomingMessageInner").mockImplementation(async () => {
      const attempt = h.store.turnAttempts.get(key.id)!;
      h.store.turnAttempts.suspend(attempt.id, attempt.ownerBoot);
    });
    await orch.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "suspended",
      stalledReason: "the scheduled turn returned without settling its attempt" });
    expect(notice).toHaveBeenCalledOnce();
    expect(transport.prompt).not.toHaveBeenCalled();
  });

  it.each((['live', 'isolated'] as const).flatMap(mode => (['manual', 'cron'] as const)
    .flatMap(trigger => (['record', 'config', 'read-config'] as const).map(stage => ({ mode, trigger, stage })))))
    ("admits $mode $trigger intent before $stage failure and recovers only its first submission", async ({ mode, trigger, stage }) => {
      const h = setup(mode); const orch = h.make();
      const failed = () => { throw new Error("synthetic snapshot failure"); };
      if (stage === 'record') vi.spyOn(h.router, 'ensureSessionRecord').mockImplementationOnce(failed);
      if (stage === 'config') vi.spyOn(h.router, 'describeConfig').mockImplementationOnce(failed);
      if (stage === 'read-config') vi.spyOn(h.store, 'readConfig').mockImplementationOnce(failed);
      const onFire = vi.fn((id: string, key: ReturnType<typeof scheduledOccurrenceKey>) => orch.runScheduledPrompt(id, key));
      const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: 'silent' }) as any,
        resolveExecution: row => orch.scheduleExecution(row), onFire });
      try {
        if (trigger === 'manual') await manager.runNow(h.row.id);
        else {
          vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
          vi.setSystemTime(new Date("2026-10-31T08:39:59.999Z"));
          manager.start();
          await vi.advanceTimersByTimeAsync(1);
          await manager.drain();
        }
      } finally { manager.stop(); if (trigger === 'cron') vi.useRealTimers(); }
      const pending = h.store.scheduledOccurrences.pending();
      expect(pending).toHaveLength(1);
      const occurrence = pending[0]!;
      expect(occurrence).toMatchObject({ execution: null, settled: false, row: { promptText: h.row.promptText } });
      expect(Boolean(occurrence.scheduledFor)).toBe(trigger === 'cron');
      expect(h.store.getScheduled(h.row.id)?.lastStatus).toContain('retained');
      expect(onFire).not.toHaveBeenCalled();
      expect(h.store.turnAttempts.get(occurrence.id)).toBeNull();
      expect(transport.prompt).not.toHaveBeenCalled();
      expect(h.adapter.sendPanel).not.toHaveBeenCalled();
      // Accepted snapshot survives deletion; no later schedule edit supplies a
      // new prompt. The unresolved identity is resolved before runnable onFire.
      h.store.deleteScheduled(h.row.id);
      const next = h.make();
      const recovery = new ScheduledPromptManager({ store: h.store, logger: pino({ level: 'silent' }) as any,
        resolveExecution: row => next.scheduleExecution(row), onFire: async (id, key) => {
          expect(h.store.scheduledOccurrences.get(key.id)?.execution).not.toBeNull();
          await next.runScheduledPrompt(id, key);
        } });
      transport.prompt.mockResolvedValue({ stopReason: 'end_turn' });
      try { recovery.start(); await recovery.drain(); } finally { recovery.stop(); }
      expect(transport.prompt).toHaveBeenCalledTimes(1);
      expect(transport.prompt.mock.calls[0]?.[0]).toContain(h.row.promptText);
      expect(h.store.scheduledOccurrences.get(occurrence.id)?.settled).toBe(true);
      await next.runScheduledPrompt(h.row.id, occurrence);
      expect(transport.prompt).toHaveBeenCalledTimes(1);
    });

  it.each(['live', 'isolated'] as const)("retains submitted %s work on lookup failure until the operator cancels", async mode => {
    const h = setup(mode); simulateRetiredOwnerProcess();
    const first = h.make(); const key = scheduledOccurrenceKey(h.row.id);
    transport.prompt.mockImplementationOnce(async () => { first.suspendForRestart(); throw new Error('cutoff'); });
    await first.runScheduledPrompt(h.row.id, key);
    const lookup = vi.fn(async () => { throw new Error('synthetic precondition outage'); });
    Object.assign(h.adapter, { getThreadLiveState: lookup });
    const recovery = h.make();
    await recovery.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: 'suspended', promptStarted: true,
      stalledReason: expect.stringContaining('synthetic precondition outage') });
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(false);
    expect(transport.prompt).toHaveBeenCalledTimes(1);
    expect(h.adapter.sendMessage.mock.calls.some(call => call[1].includes('Cancelled turn'))).toBe(false);
    lookup.mockClear();
    expect(await recovery['performWorkflowAction']('cancel', key.id, h.row.channelRef)).toContain('Cancelled');
    expect(lookup).not.toHaveBeenCalled();
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: 'cancelled', promptStarted: true });
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
    expect(transport.prompt).toHaveBeenCalledTimes(1);
    expect(h.store.turnAttempts.get(key.id)?.stalledReason).toContain('synthetic precondition outage');
    Object.assign(h.adapter, { getThreadLiveState: async () => ({ locked: false, archived: false }) });
    transport.prompt.mockResolvedValue({ stopReason: 'end_turn' });
    await h.make().runScheduledPrompt(h.row.id, key);
    expect(transport.prompt).toHaveBeenCalledTimes(1);
  });

  it("freezes identity before publication even if the later runner setup fails", async () => {
    const h = setup(); const orch = h.make(); const config = h.router.describeConfig();
    vi.spyOn(h.router, 'describeConfig').mockReturnValueOnce(config)
      .mockImplementationOnce(() => { throw new Error('synthetic post-publication setup failure'); });
    const onFire = vi.fn((id: string, key: ReturnType<typeof scheduledOccurrenceKey>) => {
      expect(h.store.scheduledOccurrences.get(key.id)?.execution).toMatchObject({ model: 'test' });
      return orch.runScheduledPrompt(id, key);
    });
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: 'silent' }) as any,
      resolveExecution: row => orch.scheduleExecution(row), onFire });
    try { await manager.runNow(h.row.id); } finally { manager.stop(); }
    expect(onFire).toHaveBeenCalledTimes(1);
    const saved = h.store.scheduledOccurrences.pending()[0]!;
    expect(saved.execution?.model).toBe('test');
    expect(h.store.turnAttempts.get(saved.id)).toBeNull();
    expect(transport.prompt).not.toHaveBeenCalled();
    Object.assign(h.router, { describeConfig: () => ({ ...config, model: { value: 'changed' } }) });
    await h.make().runScheduledPrompt(h.row.id, saved);
    expect(transport.prompt).not.toHaveBeenCalled();
    expect(h.store.scheduledOccurrences.get(saved.id)?.execution?.model).toBe('test');
  });

  it("persists occurrence/session/start before an isolated prompt can be interrupted", async () => {
    const h = setup(); const orch = h.make();
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    transport.prompt.mockImplementationOnce(async () => { entered(); await gate; throw new Error("ACP connection closed"); });
    const run = orch.runScheduledPrompt(h.row.id);
    await started;
    const active = h.store.turnAttempts.list("active");
    orch.suspendForRestart(); release(); await run;
    expect(active).toEqual([expect.objectContaining({ source: "schedule", acpSessionId: "new-disposable-session", promptStarted: true })]);
    expect(transport.delete).not.toHaveBeenCalled();
    expect(h.store.turnAttempts.list("suspended")).toHaveLength(1);
  });

  it.each(["live", "isolated"] as const)("continues the same %s occurrence/session after repeated cutoff without the original task", async mode => {
    const h = setup(mode);
    simulateRetiredOwnerProcess();
    const key = scheduledOccurrenceKey(h.row.id, "2026-09-09T00:00:00.000Z");
    for (let i = 0; i < 2; i++) {
      const orch = h.make();
      transport.prompt.mockImplementationOnce(async () => { orch.suspendForRestart(); throw new Error("ACP connection closed"); });
      await orch.runScheduledPrompt(h.row.id, key);
      expect(h.store.turnAttempts.get(key.id)?.state).toBe("suspended");
    }
    expect(transport.delete).not.toHaveBeenCalled();
    transport.prompt.mockResolvedValueOnce({ stopReason: "end_turn" });
    await h.make().runScheduledPrompt(h.row.id, key);
    expect(transport.prompt.mock.calls[0]?.[0]).toContain("ORIGINAL DISPOSABLE SCHEDULE");
    for (const text of transport.prompt.mock.calls.slice(1).map(c => String(c[0]))) {
      expect(text.startsWith("continue\n")).toBe(true);
      expect(text).toContain("The process restarted while the turn was in flight.");
      expect(text).not.toContain("ORIGINAL DISPOSABLE SCHEDULE");
    }
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ generation: 3, state: "completed", deliveryDone: true });
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
    if (mode === "isolated") {
      expect(transport.fresh).toHaveBeenCalledTimes(1);
      expect(transport.load).toHaveBeenCalledTimes(2);
      expect(transport.delete).toHaveBeenCalledTimes(1);
    } else expect(h.router.getOrStartRuntime.mock.calls.at(-1)?.[1]).toEqual({ resumeSessionId: "live-session" });
  });

  it("#421 automatically continues a submitted non-Codex scheduled occurrence", async () => {
    const h = setup("isolated", "grok"); simulateRetiredOwnerProcess();
    const first = h.make(); const key = scheduledOccurrenceKey(h.row.id);
    transport.prompt.mockImplementationOnce(async () => { first.suspendForRestart(); throw new Error("cutoff"); });
    await first.runScheduledPrompt(h.row.id, key);
    transport.prompt.mockResolvedValueOnce({ stopReason: "end_turn" });
    await h.make().runScheduledPrompt(h.row.id, key);
    expect(transport.load).toHaveBeenCalledWith("new-disposable-session");
    const resumed = String(transport.prompt.mock.calls[1]?.[0]);
    expect(String(transport.prompt.mock.calls[0]?.[0])).toContain(h.row.promptText);
    expect(resumed.startsWith("continue\n")).toBe(true);
    expect(resumed).toContain("The process restarted while the turn was in flight.");
    expect(resumed).not.toContain(h.row.promptText);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", generation: 2 });
  });

  it("reclaims a prompted scheduled attempt carrying a legacy digest", async () => {
    const h = setup("isolated"); simulateRetiredOwnerProcess();
    const first = h.make(); const key = scheduledOccurrenceKey(h.row.id);
    transport.prompt.mockImplementationOnce(async () => { first.suspendForRestart(); throw new Error("cutoff"); });
    await first.runScheduledPrompt(h.row.id, key);
    const recorded = h.store.turnAttempts.get(key.id)?.acpSessionId;
    expect(recorded).toBe("new-disposable-session");
    rewriteAsLegacy(h.store, key.id);

    transport.prompt.mockResolvedValueOnce({ stopReason: "end_turn" });
    await h.make().runScheduledPrompt(h.row.id, key);

    expect(transport.load).toHaveBeenLastCalledWith(recorded);
    const resumed = String(transport.prompt.mock.calls[1]?.[0]);
    expect(String(transport.prompt.mock.calls[0]?.[0])).toContain(h.row.promptText);
    expect(resumed.startsWith("continue\n")).toBe(true);
    expect(resumed).toContain("The process restarted while the turn was in flight.");
    expect(resumed).not.toContain(h.row.promptText);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", generation: 2 });
  });

  it("refuses a never-prompted scheduled legacy row by name and leaves it recoverably suspended", async () => {
    const h = setup("isolated"); simulateRetiredOwnerProcess();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    Object.assign(h.adapter, { getThreadLiveState: async () => { await gate; return { locked: false, archived: false }; } });
    const first = h.make(); const key = scheduledOccurrenceKey(h.row.id);
    const run = first.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ promptStarted: false, acpSessionId: null });
    first.suspendForRestart(); release(); await run;
    rewriteAsLegacy(h.store, key.id);
    Object.assign(h.adapter, { getThreadLiveState: async () => ({ locked: false, archived: false }) });

    await h.make().runScheduledPrompt(h.row.id, key);

    expect(transport.prompt).not.toHaveBeenCalled();
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({
      state: "suspended",
      promptStarted: false,
      stalledReason: expect.stringMatching(/never-prompted legacy attempt/i),
    });
    expect(h.store.getScheduled(h.row.id)?.lastStatus).toMatch(/retained: never-prompted legacy attempt/i);
  });

  it("deduplicates the same cron slot but admits a later slot and distinct manual runs", async () => {
    const h = setup(); transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
    const orch = h.make(); const key = scheduledOccurrenceKey(h.row.id, "2026-09-09T00:00:00.000Z");
    await orch.runScheduledPrompt(h.row.id, key);
    await orch.runScheduledPrompt(h.row.id, scheduledOccurrenceKey(h.row.id, key.scheduledFor!));
    expect(transport.prompt).toHaveBeenCalledTimes(1);
    await orch.runScheduledPrompt(h.row.id, scheduledOccurrenceKey(h.row.id, "2026-09-09T00:01:00.000Z"));
    await orch.runScheduledPrompt(h.row.id); await orch.runScheduledPrompt(h.row.id);
    expect(transport.prompt).toHaveBeenCalledTimes(4);
  });

  it("recovers saved output after failed delivery and does not recreate the deleted provider session", async () => {
    const h = setup(); transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
    const key = scheduledOccurrenceKey(h.row.id);
    h.adapter.sendPanel.mockRejectedValue(new Error("synthetic output outage"));
    await h.make().runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", deliveryDone: false });
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
    expect(transport.delete).toHaveBeenCalledTimes(1);
    h.adapter.sendPanel.mockImplementation(async channel => ({ channel, id: "recovered" }));
    await h.make().recoverInterruptedTurns();
    expect(transport.prompt).toHaveBeenCalledTimes(1);
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(true);
    const deliveryCalls = h.adapter.sendPanel.mock.calls.filter(call => call[2]);
    const firstDelivery = deliveryCalls[0]?.[2];
    const replayDelivery = deliveryCalls.at(-1)?.[2];
    // Protects scheduled-result dedup after an accepted/rejected ambiguity;
    // deleting it lets boot replay create a second result card.
    expect(replayDelivery).toEqual(firstDelivery);
    expect(replayDelivery).toMatchObject({ enforceNonce: true });
  });

  it("a durable cancellation never resumes, while disable/delete only stops future ticks", async () => {
    const h = setup(); simulateRetiredOwnerProcess();
    const orch = h.make(); const key = scheduledOccurrenceKey(h.row.id);
    transport.prompt.mockImplementationOnce(async () => { orch.suspendForRestart(); throw new Error("cutoff"); });
    await orch.runScheduledPrompt(h.row.id, key);
    h.store.upsertScheduled({ ...h.row, enabled: false });
    h.store.deleteScheduled(h.row.id);
    transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
    await h.make().runScheduledPrompt(h.row.id, key);
    expect(String(transport.prompt.mock.calls.at(-1)?.[0]).startsWith("continue\n")).toBe(true);
    expect(String(transport.prompt.mock.calls.at(-1)?.[0])).toContain("The process restarted while the turn was in flight.");
    expect(h.store.getScheduled(h.row.id)).toBeNull();
    h.store.upsertScheduled(h.row);
    const cancelledKey = scheduledOccurrenceKey(h.row.id);
    const second = h.make();
    transport.prompt.mockImplementationOnce(async () => { second.suspendForRestart(); throw new Error("cutoff"); });
    await second.runScheduledPrompt(h.row.id, cancelledKey);
    h.store.turnAttempts.cancel(cancelledKey.id);
    await h.make().runScheduledPrompt(h.row.id, cancelledKey);
    expect(transport.prompt).toHaveBeenCalledTimes(3);
  });

  it("boot recovery owns a due slot before catch-up and does not run it twice", async () => {
    const h = setup(); simulateRetiredOwnerProcess();
    const due = new Date(Date.now() - 120000).toISOString();
    const orch = h.make(); const key = scheduledOccurrenceKey(h.row.id, due);
    transport.prompt.mockImplementationOnce(async () => { orch.suspendForRestart(); throw new Error("cutoff"); });
    await orch.runScheduledPrompt(h.row.id, key);
    h.store.upsertScheduled({ ...h.row, nextRunUtc: due });
    transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
    const fresh = h.make();
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }) as any,
      resolveExecution: row => fresh.scheduleExecution(row),
      onFire: (id, occurrence) => fresh.runScheduledPrompt(id, occurrence) });
    manager.start(); await manager.drain(); manager.stop();
    expect(transport.prompt).toHaveBeenCalledTimes(2);
    expect(String(transport.prompt.mock.calls[1]?.[0]).startsWith("continue\n")).toBe(true);
    expect(String(transport.prompt.mock.calls[1]?.[0])).toContain("The process restarted while the turn was in flight.");
    expect(h.store.scheduledOccurrences.pending()).toEqual([]);
  });

  it("a cutoff during target preconditions retains an unstarted occurrence for its first prompt", async () => {
    const h = setup(); simulateRetiredOwnerProcess();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    Object.assign(h.adapter, { getThreadLiveState: async () => { await gate; return { locked: false, archived: false }; } });
    const orch = h.make(); const key = scheduledOccurrenceKey(h.row.id);
    const run = orch.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ promptStarted: false, acpSessionId: null });
    orch.suspendForRestart(); release(); await run;
    expect(transport.fresh).not.toHaveBeenCalled(); expect(transport.prompt).not.toHaveBeenCalled();
    transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
    await h.make().runScheduledPrompt(h.row.id, key);
    expect(transport.prompt.mock.calls[0]?.[0]).toBe(withHarnessPreamble(h.row.promptText, RIDERS));
    const submitted = String(transport.prompt.mock.calls[0]?.[0]);
    expect(submitted.indexOf(RIDERS[0]!)).toBeLessThan(submitted.indexOf(RIDERS[1]!));
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ generation: 2, state: "completed" });
  });

  it.each(['live', 'isolated'] as const)("blocks automatic %s drift recovery until an operator resumes under current configuration", async mode => {
    const h = setup(mode); simulateRetiredOwnerProcess();
    const orch = h.make(); const key = scheduledOccurrenceKey(h.row.id);
    transport.prompt.mockImplementationOnce(async () => { orch.suspendForRestart(); throw new Error("cutoff"); });
    await orch.runScheduledPrompt(h.row.id, key);
    const fresh = h.make();
    await fresh.runScheduledPrompt(h.row.id);
    expect(transport.prompt).toHaveBeenCalledTimes(1);
    const original = h.router.describeConfig();
    Object.assign(h.router, { describeConfig: () => ({ ...original, model: { value: "changed" } }) });
    await fresh.runScheduledPrompt(h.row.id, key);
    expect(transport.prompt).toHaveBeenCalledTimes(1);
    expect(h.store.turnAttempts.get(key.id)?.state).toBe("suspended");
    expect(h.store.turnAttempts.get(key.id)?.stalledReason).toContain("model");
    transport.prompt.mockResolvedValue({ stopReason: "end_turn" });
    await fresh.runScheduledPrompt(h.row.id, key, true);
    expect(transport.prompt).toHaveBeenCalledTimes(2);
    expect(String(transport.prompt.mock.calls[1]?.[0])).toMatch(/^continue\n/);
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: "completed", generation: 2, spec: { model: "changed" } });
  });

  it("strict session-load refusal retains provider material and never falls back to a new original turn", async () => {
    const h = setup(); simulateRetiredOwnerProcess();
    const orch = h.make(); const key = scheduledOccurrenceKey(h.row.id);
    transport.prompt.mockImplementationOnce(async () => { orch.suspendForRestart(); throw new Error("cutoff"); });
    await orch.runScheduledPrompt(h.row.id, key);
    transport.load.mockImplementationOnce(() => { throw new Error("synthetic session unavailable"); });
    await h.make().runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)?.state).toBe("suspended");
    expect(transport.fresh).toHaveBeenCalledTimes(1);
    expect(transport.prompt).toHaveBeenCalledTimes(1);
    expect(transport.delete).not.toHaveBeenCalled();
  });

  it("#253 identifies held isolated work while its live thread stays idle, without crossing channel scope", async () => {
    const h = setup(); const orch = h.make();
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    transport.prompt.mockImplementationOnce(async () => { entered(); await gate; return { stopReason: "end_turn" }; });
    const key = scheduledOccurrenceKey(h.row.id);
    const run = orch.runScheduledPrompt(h.row.id, key); await started;
    try {
      expect(orch.activeTurnCount()).toBe(1);
      expect(orch.isChannelBusy(h.row.channelRef)).toBe(false);
      const own = (orch as any).scheduledWorkForCaller(h.store.get("discord:worker"));
      expect(own).toMatchObject({ total: 1, entries: [{ occurrenceId: key.id, scheduleId: h.row.id,
        channelRef: "worker", mode: "isolated", phase: "provider" }] });
      const other = (orch as any).scheduledWorkForCaller({ platform: "discord", parentRef: "other-channel", channelRef: "other-thread" });
      expect(other).toEqual({ total: 1, entries: [] });
      expect(JSON.stringify(own)).not.toContain(h.row.promptText);
      expect(JSON.stringify(own)).not.toContain("/synthetic");
      const current = h.store.get("discord:worker")!;
      h.store.upsert({ ...current, parentRef: "moved-parent" });
      expect(orch.scheduledWorkForCaller(current).entries).toEqual([]);
      expect(orch.scheduledWorkForCaller({ ...current, parentRef: "moved-parent" }).entries).toEqual([]);
    } finally { release(); await run; }
    expect((orch as any).scheduledWorkForCaller(h.store.get("discord:worker"))).toEqual({ total: 0, entries: [] });
  });

  it("#253 remains attributed through isolated runtime cleanup and output delivery", async () => {
    const h = setup(); const orch = h.make();
    let releaseCleanup!: () => void; let enteredCleanup!: () => void;
    const cleanupStarted = new Promise<void>(r => { enteredCleanup = r; });
    const cleanupGate = new Promise<void>(r => { releaseCleanup = r; });
    let releaseOutput!: () => void; let enteredOutput!: () => void;
    const outputStarted = new Promise<void>(r => { enteredOutput = r; });
    const outputGate = new Promise<void>(r => { releaseOutput = r; });
    transport.prompt.mockResolvedValueOnce({ stopReason: "end_turn" });
    transport.dispose.mockImplementationOnce(async () => { enteredCleanup(); await cleanupGate; });
    h.adapter.sendPanel.mockImplementationOnce(async channel => ({ channel, id: "start" }))
      .mockImplementationOnce(async channel => { enteredOutput(); await outputGate; return { channel, id: "output" }; });
    const run = orch.runScheduledPrompt(h.row.id); await cleanupStarted;
    expect(orch.scheduledWorkForCaller(h.store.get("discord:worker")!).entries[0]?.phase).toBe("cleanup");
    expect(orch.activeTurnCount()).toBe(1);
    releaseCleanup(); await outputStarted;
    expect(orch.scheduledWorkForCaller(h.store.get("discord:worker")!).entries[0]?.phase).toBe("output");
    expect(orch.activeTurnCount()).toBe(1);
    releaseOutput(); await run;
    expect(orch.activeScheduledOccurrenceCount()).toBe(0); expect(orch.activeTurnCount()).toBe(0);
  });

  it("#253 counts a live schedule once even while it owns two turn tokens", async () => {
    const h = setup("live"); const orch = h.make();
    transport.prompt.mockImplementationOnce(async () => {
      expect(orch.activeTurnCount()).toBe(2);
      expect(orch.activeScheduledOccurrenceCount()).toBe(1);
      expect(orch.scheduledWorkForCaller(h.store.get("discord:worker")!).entries[0]?.phase).toBe("provider");
      return { stopReason: "end_turn" };
    });
    await orch.runScheduledPrompt(h.row.id);
    expect(orch.activeScheduledOccurrenceCount()).toBe(0); expect(orch.activeTurnCount()).toBe(0);
  });

  it("#253 attributes startup before async preconditions and releases after failure", async () => {
    const h = setup(); const orch = h.make();
    Object.assign(h.adapter, { getThreadLiveState: async () => {
      expect(orch.activeScheduledOccurrenceCount()).toBe(1);
      expect(orch.scheduledWorkForCaller(h.store.get("discord:worker")!).entries[0]?.phase).toBe("startup");
      throw new Error("synthetic precondition outage");
    } });
    await orch.runScheduledPrompt(h.row.id);
    expect(orch.activeScheduledOccurrenceCount()).toBe(0); expect(orch.activeTurnCount()).toBe(0);
  });

  it("#253 cannot leak a turn token when metadata registration fails", async () => {
    const h = setup(); const orch = h.make();
    vi.spyOn((orch as any).scheduledActivity, "begin").mockImplementation(() => { throw new Error("synthetic metadata failure"); });
    await expect(orch.runScheduledPrompt(h.row.id)).rejects.toThrow("synthetic metadata failure");
    expect(orch.activeTurnCount()).toBe(0);
    expect(h.store.scheduledOccurrences.pending()).toHaveLength(1);
    expect(h.store.scheduledOccurrences.pending()[0]?.execution).toBeNull();
  });

  it("does not invent identity for unresolved intent with any existing execution owner", async () => {
    const h = setup(); const key = scheduledOccurrenceKey(h.row.id);
    h.store.scheduledOccurrences.reserve(key, h.row);
    h.store.turnAttempts.registerOwner('synthetic-owner');
    h.store.turnAttempts.claim({ id: key.id, target: h.row.channelRef, session: 'isolated',
      prompt: 'never replay', kind: 'scheduled', createdUtc: new Date().toISOString() }, 'unknown-frozen-identity', 'synthetic-owner', 'schedule');
    const resolveExecution = vi.fn(() => h.make().scheduleExecution(h.row));
    const onFire = vi.fn(async () => {});
    const manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: 'silent' }) as any, resolveExecution, onFire });
    h.store.deleteScheduled(h.row.id);
    try { manager.start(); await manager.drain(); } finally { manager.stop(); }
    expect(resolveExecution).not.toHaveBeenCalled(); expect(onFire).not.toHaveBeenCalled();
    expect(h.store.scheduledOccurrences.get(key.id)?.execution).toBeNull();
    expect(h.store.turnAttempts.get(key.id)).toMatchObject({ state: 'active', generation: 1 });
  });
});
