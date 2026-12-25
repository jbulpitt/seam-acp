import { testSessionRouter } from "./helpers/session-fixture.js";
/**
 * #454 wire: a prompt that already started is suspended, not completed, and
 * a waiting attempt is not continued. A test that still passes when the park
 * is removed is not this file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RequestError } from "@agentclientprotocol/sdk";
import { attachErrorClassification, classifyClaudeError, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { pino } from "pino";
import { SnowflakeUtil } from "discord.js";
import { enqueueDispatchSpec, type DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { acceptReauthWait, REAUTH_WAITING_TEXT } from "../packages/core/src/core/reauth-negotiation.js";
import { DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";
import type { ChoiceInteraction } from "../packages/core/src/platforms/chat-adapter.js";
import type { MessageRef, StructuredPanel } from "../packages/core/src/core/types.js";
import type { AgentEvent } from "../packages/core/src/agents/agent-runtime.js";

const dirs: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const OAUTH = "Failed to authenticate: OAuth session expired and could not be refreshed https://device.example.com/start code ABCD-EFGH http://127.0.0.1:9/cb";

function harness(facts: () => { refreshTokenExpiresAt: number | null } | undefined, panels = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-454-park-"));
  dirs.push(dir);
  const store = new SessionStore(path.join(dir, "fixture.db"));
  const observations = vi.spyOn(store.turnAttempts, "saveStatusCardState");
  const profile = {
    id: "claude", defaultModel: "fixture-model", classifyError: classifyClaudeError,
    spawn() { throw new Error("provider spawn forbidden"); },
  } as unknown as AgentAdapter;
  const logger = pino({ level: "silent" });
  const runtime = new AgentRuntime({
    profile, logger: logger as never,
    claudeCredentialFacts: facts,
    spawnFn: profile.spawn.bind(profile),
  });
  const prompt = vi.fn(async () => {
    throw new RequestError(-32603, OAUTH, { errorKind: "authentication_failed" });
  });
  Object.assign(runtime, {
    connection: { prompt }, sessionId: "fixture-acp", promptCapabilities: {},
    sessionInfo: { sessionId: "fixture-acp", availableModels: [], currentModelId: "fixture-model" },
    supportsSessionLoad: () => true,
    loadSession: async () => ({ sessionId: "fixture-acp" }),
    idle: async () => {},
    getProcessId: () => undefined,
    getProviderIdentity: () => undefined,
  });
  const record = {
    id: "discord:fixture-thread", platform: "discord", channelRef: "fixture-thread",
    parentRef: null, agentId: "claude", acpSessionId: "fixture-acp", repoPath: dir, configJson: "{}",
    createdUtc: new Date().toISOString(), updatedUtc: new Date().toISOString(),
  };
  store.upsert(record);
  const messages: string[] = [];
  const cards = new Map<string, StructuredPanel>();
  const edits: { ref: MessageRef; panel: StructuredPanel }[] = [];
  const choiceEdits: StructuredPanel[] = [];
  let panelOrdinal = 0;
  let unavailableCard: string | undefined;
  const described = {
    agent: { value: "claude" }, location: { value: "local" }, model: { value: "fixture-model" },
    effort: { value: null }, cwd: { value: dir }, fastMode: { value: false },
  };
  const orch = new Orchestrator({
    logger: logger as never, store, renderer: discordRenderer,
    modelCatalog: fixtureModelCatalog([profile]),
    config: {
      DATA_DIR: dir, REPOS_ROOT: dir, TURN_TIMEOUT_SECONDS: 60, REPO_EMOJIS: new Map(),
      DEFAULT_MODEL: "fixture-model", channelPresets: new Map(), threadPresets: new Map(),
      DISCORD_ALLOWED_USER_IDS: new Set(["fixture-user"]),
      SEAM_DISPATCH_STATUS_PANEL: panels, SEAM_DISPATCH_OUTPUT_STYLE: "messages",
    } as never,
    router: testSessionRouter({
      listProfiles: () => [profile],
      ensureSessionRecord: () => record,
      getProfile: () => profile,
      resolveProfileForChannel: () => profile,
      assertAgentAllowedForChannel() {},
      assertAgentAllowedForRecord() {},
      isBusy: () => false,
      getOrStartRuntime: async () => { runtime.markActivity(); return runtime; },
      describeConfig: () => described,
    }) as never,
    adapter: {
      async sendPanel(channel: unknown, panel: StructuredPanel) {
        const id = `panel-${++panelOrdinal}`; cards.set(id, panel); return { channel, id };
      },
      async editPanel(ref: MessageRef, panel: StructuredPanel) {
        if (ref.id === unavailableCard) throw new Error("Unknown Message");
        cards.set(ref.id, panel); edits.push({ ref, panel });
      },
      async deleteMessage(ref: MessageRef) { cards.delete(ref.id); },
      async sendChoiceCard(channel: unknown) { return { channel, id: "reauth-choice" }; },
      async editChoiceCard(_ref: MessageRef, view: { panel: StructuredPanel }) { choiceEdits.push(view.panel); },
      async sendMessage(_channel: unknown, text: string) { messages.push(text); return { channel: _channel, id: "message" }; },
      async editMessage() {},
      async sendFile() {},
    } as never,
  });
  cleanups.push(() => {
    for (const panel of (orch as unknown as { attemptStatusPanels: Map<string, { stop(): void }> }).attemptStatusPanels.values()) panel.stop();
  });
  const watcher = new DispatchWatcher({ dataDir: dir, logger: logger as never,
    attempts: store.turnAttempts, onDispatch: (spec, operatorResume) => orch.dispatchInjectTurn(spec, operatorResume), pollMs: 1_000_000 });
  orch.setDispatchWatcher(watcher);
  cleanups.push(() => watcher.stop());
  return { dir, store, orch, runtime, prompt, messages, record, described, cards, edits, choiceEdits, observations, watcher,
    removeCard: (id: string) => { unavailableCard = id; cards.delete(id); } };
}

async function clickReauth(h: ReturnType<typeof harness>, card = h.store.listOpenChoiceCards("discord", h.record.channelRef)[0]!) {
  expect(card).toBeDefined();
  const event: ChoiceInteraction = {
    customId: makeChoiceCustomId(card.id, 0), kind: "button", userId: "fixture-user", userName: "Fixture",
    channel: { platform: "discord", id: h.record.channelRef }, messageId: "reauth-choice",
    async deferUpdate() {}, async followUpEphemeral() {}, async replyEphemeral() {}, async showModal() {},
  };
  await (h.orch as unknown as { handleChoiceCardInteraction(evt: ChoiceInteraction): Promise<void> })
    .handleChoiceCardInteraction(event);
}

function resumeOutcome(h: ReturnType<typeof harness>, failed: boolean) {
  h.prompt.mockImplementationOnce(async () => {
    if (failed) throw new RequestError(-32602, "provider refused the resumed turn", { errorKind: "invalid_request" });
    await (h.runtime as unknown as { emit(event: AgentEvent): Promise<void> })
      .emit({ kind: "agent-text", text: "RESUMED-ONCE" });
    return { stopReason: "end_turn" } as never;
  });
}

/** A submission that runs a tool and then loses sign-in. */
function failAfterTool(h: ReturnType<typeof harness>) {
  h.prompt.mockImplementationOnce(async () => {
    await (h.runtime as unknown as { handleSessionUpdate(update: unknown): Promise<void> })
      .handleSessionUpdate({ sessionUpdate: "tool_call", toolCallId: "fixture-tool", title: "Fixture tool" });
    throw new RequestError(-32603, OAUTH, { errorKind: "authentication_failed" });
  });
}

async function parkMessage(h: ReturnType<typeof harness>) {
  const messageId = "reauth-message";
  h.store.admitInbound({ messageId, platform: "discord", channelRef: h.record.channelRef,
    parentRef: null, sessionRecordId: h.record.id, authorId: "fixture-user", authorName: "Fixture",
    text: "ORIGINAL-ONCE", attachments: [], createdUtc: h.record.createdUtc });
  h.store.claimInbound(messageId, 0, h.record.createdUtc);
  await (h.orch as unknown as { executeIncomingMessage(message: unknown): Promise<void> }).executeIncomingMessage({
    channel: { platform: "discord", id: h.record.channelRef }, authorId: "fixture-user",
    authorIsBot: false, text: "ORIGINAL-ONCE", messageId,
  });
  return `inbound-${messageId}`;
}

async function settleContinuations(h: ReturnType<typeof harness>) {
  await (h.orch as unknown as { settleTrackedContinuations(): Promise<void> }).settleTrackedContinuations();
}

describe("sign-in confirmation authorizes recovery", () => {
  it.each(["auth_expired", "auth_required"])("timer and inventory events cannot authorize another %s submission", async kind => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const h = harness(() => undefined);
    h.prompt.mockRejectedValueOnce(new RequestError(-32603, "Authentication required", { errorKind: kind }));
    const id = await parkMessage(h);
    const held = h.store.turnAttempts.get(id)!;
    expect(held.promptStarted).toBe(false);
    for (const wait of [10_000, 30_000, 120_000, 300_000, 420_000, 8 * 60 * 60_000]) {
      await vi.advanceTimersByTimeAsync(wait);
      await Promise.all([h.orch.reconcileRemoteRecoveries(), h.orch.recoverWaitingTurns("local")]);
      await settleContinuations(h);
      expect(h.prompt).toHaveBeenCalledOnce();
      expect(h.store.turnAttempts.get(id)).toMatchObject({ generation: held.generation,
        state: "suspended", stalledReason: held.stalledReason, submissions: held.submissions });
    }
    resumeOutcome(h, false);
    const confirmation = h.store.listOpenChoiceCards("discord", h.record.channelRef)[0]!;
    await Promise.all([clickReauth(h, confirmation), clickReauth(h, confirmation)]);
    await settleContinuations(h);
    expect(h.prompt).toHaveBeenCalledTimes(2);
    expect(h.store.turnAttempts.get(id)?.state).toBe("completed");
    expect(JSON.stringify(h.prompt.mock.calls).match(/ORIGINAL-ONCE/g)).toHaveLength(2);
    h.store.close();
  });

  it("reads old automatic checking rows as waiting after controller reconstruction", async () => {
    const h = harness(() => undefined);
    const id = await parkMessage(h);
    const reason = "reauth-completed: rechecking provider sign-in since=2026-12-18T00:00:00Z";
    h.store.turnAttempts.markStalled(id, reason);
    await Promise.all([h.orch.recoverWaitingTurns("local"), h.orch.reconcileRemoteRecoveries()]);
    await settleContinuations(h);
    expect(h.prompt).toHaveBeenCalledOnce();
    expect(h.store.turnAttempts.get(id)?.stalledReason).toBe(reason);
    resumeOutcome(h, false);
    await clickReauth(h);
    expect(h.prompt).toHaveBeenCalledTimes(2);
    expect(h.store.turnAttempts.get(id)?.state).toBe("completed");
    h.store.close();
  });

  it.each(["reauth-waiting: provider authentication expired", "reauth-completed: rechecking provider sign-in since=2026-12-18T00:00:00Z"])("schedule drift cannot replace a durable auth hold: %s", async reason => {
    const h = harness(() => undefined);
    const row = { id: "sch-auth", platform: "discord", channelRef: h.record.channelRef,
      parentRef: null, name: "fixture", promptText: "SCHEDULE-ORIGINAL", cron: "0 * * * *",
      timezone: "UTC", model: null, cwd: null, targetChannel: null, outputType: "messages",
      sessionMode: "live", enabled: true, catchupSeconds: 0, legacyAttachmentCount: 0,
      createdBy: "fixture-user", createdUtc: h.record.createdUtc, updatedUtc: h.record.updatedUtc,
      lastRunUtc: null, lastStatus: null, nextRunUtc: null } as const;
    const key = { id: "scheduled-auth-held", scheduledFor: h.record.createdUtc };
    const execution = h.orch.scheduleExecution(row);
    h.store.scheduledOccurrences.prepare(key, row, () => execution);
    h.store.turnAttempts.registerOwner("schedule-boot");
    const a = h.store.turnAttempts.claim({ id: key.id, target: row.channelRef, prompt: row.promptText,
      session: "live", kind: "wake", createdUtc: row.createdUtc }, execution.fingerprint, "schedule-boot", "schedule");
    h.store.turnAttempts.bind(a, "fixture-acp");
    h.store.turnAttempts.startPrompt(a);
    h.store.turnAttempts.markStalled(a.id, reason);
    h.described.model.value = "changed-model";
    await (h.orch as any).runDurableScheduledPrompt(row, key);
    expect(h.store.turnAttempts.get(a.id)).toMatchObject({ state: "suspended", generation: 1,
      stalledReason: reason, identity: execution.fingerprint, acpSessionId: "fixture-acp" });
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.store.scheduledOccurrences.get(key.id)?.settled).toBe(false);
    h.store.close();
  });

  it.each(["schedule-tick", "provider-reply"] as const)("only a click runs past a saved change, not %s", async trigger => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const spec: DispatchSpec = { id: "reauth-drift", target: h.record.channelRef, prompt: "ORIGINAL-ONCE",
      session: "live", kind: "wake", createdUtc: h.record.createdUtc, stream: false };
    await expect(h.orch.dispatchInjectTurn(spec)).rejects.toMatchObject({ name: "DispatchSuspendedError" });
    expect(acceptReauthWait(h.store.turnAttempts, spec.id, new Date(), trigger)).not.toBeNull();
    h.described.model.value = "changed-model";
    await expect(h.orch.dispatchInjectTurn(spec)).rejects.toMatchObject({
      reason: "model changed from fixture-model to changed-model" });
    expect(h.prompt).toHaveBeenCalledTimes(1);
    h.store.close();
  });

  it("retains an exhausted pre-prompt acquisition without treating it as auth confirmation", async () => {
    const h = harness(() => undefined);
    const id = await parkMessage(h);
    const reason = "provider acquisition failed during boot-recovery: boot recovery exhausted 6 pre-prompt acquisition attempts: failed to re-apply model on session load: OAuth refresh token is no longer valid";
    h.store.turnAttempts.markStalled(id, reason);
    await Promise.all([h.orch.recoverWaitingTurns("local"), h.orch.reconcileRemoteRecoveries()]);
    await settleContinuations(h);
    expect(h.prompt).toHaveBeenCalledOnce();
    expect(h.store.turnAttempts.get(id)?.stalledReason).toBe(reason);
    h.store.close();
  });

  it("keeps cancelled auth work cancelled across reconnect and confirmation", async () => {
    const h = harness(() => undefined);
    const id = await parkMessage(h);
    const card = h.store.listOpenChoiceCards("discord", h.record.channelRef)[0]!;
    h.store.turnAttempts.cancel(id, "user cancelled");
    await h.orch.recoverWaitingTurns("local");
    await clickReauth(h, card);
    await settleContinuations(h);
    expect(h.prompt).toHaveBeenCalledOnce();
    expect(h.store.turnAttempts.get(id)?.state).toBe("cancelled");
    h.store.close();
  });
});

describe("reauth resume status-card settlement", () => {
  it.each([
    ["wake", false], ["wake", true], ["handoff", false], ["handoff", true],
  ] as const)("settles the original %s card after button resume (failed=%s)", async (kind, failed) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }), true);
    const spec: DispatchSpec = { id: "reauth-dispatch", target: h.record.channelRef,
      prompt: "ORIGINAL-ONCE", session: "live", kind, createdUtc: h.record.createdUtc, stream: false };
    await expect(h.orch.dispatchInjectTurn(spec)).rejects.toMatchObject({ reason: expect.stringContaining("reauth-waiting:") });
    const original = h.store.turnAttempts.get(spec.id)!;
    const cardId = original.statusCard!.messageId;
    expect(h.cards.get(cardId)?.title).toContain("Waiting");
    resumeOutcome(h, failed);
    await clickReauth(h);
    await h.watcher.start(); await h.watcher.drain(); h.watcher.stop();
    expect(h.store.turnAttempts.get(spec.id)).toMatchObject({ state: "completed", generation: 2,
      acpSessionId: "fixture-acp", statusCard: original.statusCard });
    expect(h.prompt).toHaveBeenCalledTimes(2);
    const calls = JSON.stringify(h.prompt.mock.calls);
    expect(calls.match(/ORIGINAL-ONCE/g)).toHaveLength(2);
    expect(calls).not.toContain("being resumed in place");
    expect(h.cards.size).toBe(1);
    expect(h.cards.get(cardId)?.title).toContain(failed ? "Failed" : "Done");
    const settledEdits = h.edits.length;
    const settledObservations = h.observations.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.edits).toHaveLength(settledEdits);
    expect(h.observations).toHaveBeenCalledTimes(settledObservations);
    expect(h.cards.get(cardId)?.title).toContain(failed ? "Failed" : "Done");
    if (!failed) expect(h.messages.filter(text => text === "RESUMED-ONCE")).toHaveLength(1);
    h.store.close();
  });

  it.each([false, true])("settles an ordinary message's original card after button resume (failed=%s)", async failed => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }), true);
    const id = await parkMessage(h);
    const original = h.store.turnAttempts.get(id)!;
    expect(h.cards.get(original.statusCard!.messageId)?.title).toContain("Waiting");
    resumeOutcome(h, failed);
    await clickReauth(h);
    expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "completed", generation: 2,
      acpSessionId: "fixture-acp", statusCard: original.statusCard });
    expect(h.prompt).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(h.prompt.mock.calls).match(/ORIGINAL-ONCE/g)).toHaveLength(2);
    const settledEdits = h.edits.length;
    const settledObservations = h.observations.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.edits).toHaveLength(settledEdits);
    expect(h.observations).toHaveBeenCalledTimes(settledObservations);
    expect(h.cards.size).toBe(1);
    expect(h.cards.get(original.statusCard!.messageId)?.title).toContain(failed ? "Failed" : "Done");
    if (!failed) expect(h.messages.filter(text => text === "RESUMED-ONCE")).toHaveLength(1);
    h.store.close();
  });

  it.each(["wake", "message"] as const)("replaces an unavailable %s card on button resume", async kind => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }), true);
    const spec: DispatchSpec = { id: "reauth-dispatch", target: h.record.channelRef,
      prompt: "ORIGINAL-ONCE", session: "live", kind: "wake", createdUtc: h.record.createdUtc, stream: false };
    const id = kind === "message" ? await parkMessage(h) : spec.id;
    if (kind === "wake") await expect(h.orch.dispatchInjectTurn(spec)).rejects.toMatchObject({ name: "DispatchSuspendedError" });
    const original = h.store.turnAttempts.get(id)!;
    h.removeCard(original.statusCard!.messageId);
    resumeOutcome(h, false);
    await clickReauth(h);
    if (kind === "wake") { await h.watcher.start(); await h.watcher.drain(); h.watcher.stop(); }
    const finished = h.store.turnAttempts.get(id)!;
    expect(finished.state).toBe("completed");
    expect(finished.statusCard!.messageId).not.toBe(original.statusCard!.messageId);
    expect(h.cards.size).toBe(1);
    expect(h.cards.get(finished.statusCard!.messageId)?.title).toContain("Done");
    expect(h.messages.filter(text => text === "RESUMED-ONCE")).toHaveLength(1);
    h.store.close();
  });

  it("posts a new card below a message card too old to edit, then removes it (#1432)", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }), true);
    const id = await parkMessage(h);
    const posted = h.store.turnAttempts.get(id)!.statusCard!.messageId;
    const old = SnowflakeUtil.generate({ timestamp: Date.now() - 2 * 3_600_000 }).toString();
    (h.store as any).db.prepare("UPDATE turn_attempts SET status_card_message=? WHERE id=?").run(old, id);
    h.cards.set(old, h.cards.get(posted)!);
    h.cards.delete(posted);
    resumeOutcome(h, false);
    await clickReauth(h);
    await settleContinuations(h);
    const finished = h.store.turnAttempts.get(id)!;
    expect(finished.state).toBe("completed");
    expect(finished.statusCard!.messageId).not.toBe(old);
    expect(h.edits.filter(edit => edit.ref.id === old)).toEqual([]);
    expect([...h.cards.keys()]).toEqual([finished.statusCard!.messageId]);
    expect(h.cards.get(finished.statusCard!.messageId)?.title).toContain("Done");
    h.store.close();
  });

  it("does not fail a resumed message cancelled while its new card posts (#1432)", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }), true);
    const id = await parkMessage(h);
    const posted = h.store.turnAttempts.get(id)!.statusCard!.messageId;
    const old = SnowflakeUtil.generate({ timestamp: Date.now() - 2 * 3_600_000 }).toString();
    (h.store as any).db.prepare("UPDATE turn_attempts SET status_card_message=? WHERE id=?").run(old, id);
    h.cards.set(old, h.cards.get(posted)!);
    h.cards.delete(posted);
    const adapter = (h.orch as any).adapter;
    const send = adapter.sendPanel;
    vi.spyOn(adapter, "sendPanel").mockImplementationOnce(async (...args: unknown[]) => {
      h.store.turnAttempts.cancel(id);
      return send(...args);
    });
    const move = vi.spyOn(h.orch as any, "moveAttemptCard");
    await clickReauth(h);
    await settleContinuations(h);

    await expect(move.mock.results[0]!.value).resolves.toMatchObject({ id: old });
    expect([...h.cards.keys()]).toEqual([old]);
    h.store.close();
  });

  it.each(["wake", "handoff", "message"] as const)("stops a %s card after re-parking and later resumes it to Done", async kind => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }), true);
    const spec: DispatchSpec = { id: "reauth-dispatch", target: h.record.channelRef,
      prompt: "ORIGINAL-ONCE", session: "live", kind: kind === "message" ? "wake" : kind,
      createdUtc: h.record.createdUtc, stream: false };
    const id = kind === "message" ? await parkMessage(h) : spec.id;
    if (kind !== "message") await expect(h.orch.dispatchInjectTurn(spec)).rejects.toMatchObject({ name: "DispatchSuspendedError" });
    const original = h.store.turnAttempts.get(id)!;
    const resume = async () => {
      await clickReauth(h);
      if (kind !== "message") { await h.watcher.start(); await h.watcher.drain(); h.watcher.stop(); }
    };
    // Authentication still fails after the first confirmation.
    await resume();
    expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: 2,
      acpSessionId: "fixture-acp", statusCard: original.statusCard });
    expect(h.cards.get(original.statusCard!.messageId)?.title).toContain("Waiting");
    const parkedEdits = h.edits.length;
    const parkedObservations = h.observations.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.edits).toHaveLength(parkedEdits);
    expect(h.observations).toHaveBeenCalledTimes(parkedObservations);
    resumeOutcome(h, false);
    await resume();
    expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "completed", generation: 3,
      acpSessionId: "fixture-acp", statusCard: original.statusCard });
    expect(h.prompt).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(h.prompt.mock.calls).match(/ORIGINAL-ONCE/g)).toHaveLength(3);
    expect(h.cards.size).toBe(1);
    expect(h.cards.get(original.statusCard!.messageId)?.title).toContain("Done");
    const settledEdits = h.edits.length;
    const settledObservations = h.observations.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.edits).toHaveLength(settledEdits);
    expect(h.observations).toHaveBeenCalledTimes(settledObservations);
    expect(h.messages.filter(text => text === "RESUMED-ONCE")).toHaveLength(1);
    h.store.close();
  });
});

describe("#454 prompt park", () => {
  it("continues and quotes the request when a tool had already run", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    failAfterTool(h);
    const id = await parkMessage(h);
    expect(h.store.turnAttempts.get(id)?.promptStarted).toBe(true);
    resumeOutcome(h, false);
    await clickReauth(h);
    await settleContinuations(h);
    expect(h.prompt).toHaveBeenCalledTimes(2);
    const resumed = JSON.stringify(h.prompt.mock.calls[1]);
    expect(resumed).toContain("being resumed in place");
    expect(resumed).toContain("> ORIGINAL-ONCE");
    h.store.close();
  });

  it("does not resend a request whose send lost bridge output", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const spec: DispatchSpec = { id: "gap-dispatch", target: h.record.channelRef, prompt: "ORIGINAL-ONCE",
      session: "live", kind: "handoff", createdUtc: h.record.createdUtc, stream: false };
    h.prompt.mockImplementationOnce(async () => {
      expect(h.store.turnAttempts.recordRemoteRecovery(h.store.turnAttempts.get(spec.id)!, { version: 1,
        location: "local", slot: 3, submissionId: "s", acpSessionId: "fixture-acp",
        delegatedUtc: h.record.createdUtc })).toBe(true);
      await (h.orch as any).notifyBridgeOutputGap({ bridgeId: "local", slot: 3, afterSeq: 1,
        firstAvailableSeq: 9, droppedFrames: 7 });
      throw new RequestError(-32603, OAUTH, { errorKind: "authentication_failed" });
    });
    await expect(h.orch.dispatchInjectTurn(spec)).rejects.toMatchObject({
      reason: expect.stringContaining("reauth-waiting:"),
    });
    const row = h.store.turnAttempts.get(spec.id)!;
    expect(row.promptStarted).toBe(true);
    // Later revisions of the send keep the mark.
    expect(row.submissions?.at(-1)).toMatchObject({ outputGap: true, outcome: "failed" });
    h.store.close();
  });

  it("suspends a started turn instead of completing it, and does not send the prompt again", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    failAfterTool(h);
    const messageId = "owned-message";
    h.store.admitInbound({
      messageId, platform: "discord", channelRef: h.record.channelRef, parentRef: null,
      sessionRecordId: h.record.id, authorId: "fixture-user", authorName: "Fixture",
      text: "DO-NOT-REPLAY-9f3a", attachments: [], createdUtc: h.record.createdUtc,
    });
    h.store.claimInbound(messageId, 0, h.record.createdUtc);
    await (h.orch as unknown as { executeIncomingMessage(message: unknown): Promise<void> }).executeIncomingMessage({
      channel: { platform: "discord", id: h.record.channelRef },
      authorId: "fixture-user", authorIsBot: false, text: "DO-NOT-REPLAY-9f3a", messageId,
    });
    expect(h.prompt).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(h.prompt.mock.calls);
    expect(sent).toContain("DO-NOT-REPLAY-9f3a");
    expect(sent).not.toContain("Device code");
    expect(sent).not.toContain("continue\\n");
    const row = h.store.turnAttempts.get(`inbound-${messageId}`)!;
    expect(row.state).toBe("suspended");
    expect(row.promptStarted).toBe(true);
    expect(row.outcome).toBeNull();
    expect(row.stalledReason?.startsWith("reauth-waiting:")).toBe(true);
    expect(row.stalledReason).toContain("url=https://device.example.com/start");
    expect(row.stalledReason).toContain("code=ABCD-EFGH");
    expect(row.stalledReason).toContain("loopback=1");
    expect(row.stalledReason).not.toContain("127.0.0.1");
    expect(h.messages.some(text => text.includes("https://device.example.com/start") && text.includes("ABCD-EFGH"))).toBe(true);
    expect(h.messages.some(text => text.includes("Authenticate button"))).toBe(false);
    h.store.close();
  });

  it("does not park when the refresh-token expiry could not be read", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: null }));
    const messageId = "unreadable";
    h.store.admitInbound({
      messageId, platform: "discord", channelRef: h.record.channelRef, parentRef: null,
      sessionRecordId: h.record.id, authorId: "fixture-user", authorName: "Fixture",
      text: "DO-NOT-REPLAY-9f3a", attachments: [], createdUtc: h.record.createdUtc,
    });
    h.store.claimInbound(messageId, 0, h.record.createdUtc);
    await (h.orch as unknown as { executeIncomingMessage(message: unknown): Promise<void> }).executeIncomingMessage({
      channel: { platform: "discord", id: h.record.channelRef },
      authorId: "fixture-user", authorIsBot: false, text: "DO-NOT-REPLAY-9f3a", messageId,
    });
    const row = h.store.turnAttempts.get(`inbound-${messageId}`)!;
    expect(row.state).toBe("completed");
    expect(row.stalledReason ?? "").not.toContain("reauth-waiting");
    expect(h.prompt).toHaveBeenCalledTimes(1);
    h.store.close();
  });

  it("parks a dispatch prompt instead of completing the worker turn", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const spec: DispatchSpec = {
      id: "worker-sso-first", target: h.record.channelRef, prompt: "ORIGINAL-BRIEF-DO-NOT-REPLAY",
      session: "live", kind: "handoff", createdUtc: h.record.createdUtc, stream: false,
    };
    await expect(h.orch.dispatchInjectTurn(spec)).rejects.toMatchObject({
      reason: expect.stringContaining("reauth-waiting:"),
    });
    expect(h.prompt).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(h.prompt.mock.calls);
    expect(sent).toContain("ORIGINAL-BRIEF-DO-NOT-REPLAY");
    expect(sent).not.toContain("Device code");
    const row = h.store.turnAttempts.get(spec.id)!;
    expect(row.state).toBe("suspended");
    expect(row.promptStarted).toBe(false);
    expect(row.outcome).toBeNull();
    expect(row.stalledReason?.startsWith("reauth-waiting:")).toBe(true);
    expect(row.stalledReason).toContain("code=ABCD-EFGH");
    h.store.close();
  });

  it("does not continue a dispatch that is still waiting for authentication", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const boot = (h.orch as unknown as { attemptBoot: string }).attemptBoot;
    h.store.turnAttempts.registerOwner(boot);
    const spec: DispatchSpec = {
      id: "worker-sso", target: h.record.channelRef, prompt: "ORIGINAL-BRIEF-DO-NOT-REPLAY",
      session: "live", kind: "handoff", createdUtc: h.record.createdUtc, stream: false,
    };
    const identity = executionIdentity({
      agentId: "claude", location: "local", session: "live", model: "fixture-model",
      effort: null, cwd: h.dir, config: h.record.configJson,
    });
    const row = h.store.turnAttempts.claim(spec, identity, boot);
    h.store.turnAttempts.bind(row, "fixture-acp");
    h.store.turnAttempts.startPrompt(row);
    expect(h.store.turnAttempts.markStalled(spec.id, `${REAUTH_WAITING_TEXT} url=https://device.example.com/start code=ABCD-EFGH`)).toBe(true);
    await expect(h.orch.dispatchInjectTurn(spec)).rejects.toMatchObject({
      reason: expect.stringContaining("reauth-waiting:"),
    });
    expect(h.prompt).not.toHaveBeenCalled();
    const after = h.store.turnAttempts.get(spec.id)!;
    expect(after.state).toBe("suspended");
    expect(after.stalledReason?.startsWith("reauth-waiting:")).toBe(true);
    expect(after.promptStarted).toBe(true);
    h.store.close();
  });
});

/** A claude thread whose migrate_self moves it to codex; the manifest runs on the harness runtime. */
function migration(h: ReturnType<typeof harness>, options: { rebuild?: boolean; signInFailsFirst?: boolean } = {}) {
  const binding = { source: "test", cause: "migrate_self" };
  const bindSession = (acpSessionId: string) => {
    h.record.acpSessionId = acpSessionId;
    h.store.upsert(h.record, binding);
  };
  bindSession("old-acp");
  const signInError = () => {
    const error = new Error("Authentication required");
    attachErrorClassification(error, { agentId: "codex", errorKind: "auth_required" });
    return error;
  };
  let failures = options.signInFailsFirst ? 1 : 0;
  const restoreOverlay = vi.fn((): { ok: boolean; error?: string } => {
    h.described.agent.value = "claude";
    return { ok: true };
  });
  const migrate = vi.fn(async () => {
    // The real step refuses to run over a switch that already happened.
    if (h.described.agent.value !== "claude") {
      return { ok: false as const, error: "Calling session changed after migration was staged" };
    }
    if (!options.rebuild && failures-- > 0) {
      return { ok: false as const, error: "Authentication required", cause: signInError() };
    }
    h.described.agent.value = "codex";
    bindSession("fixture-acp");
    return { ok: true as const, record: { ...h.record }, agent: "codex", model: "fixture-model",
      effort: "auto", newSessionId: "fixture-acp", warnings: [], restoreOverlay };
  });
  const rebuild = vi.fn(async () => {
    if (failures-- > 0) throw signInError();
    return { newSessionId: "fixture-acp", destination: { agentId: "codex", model: "fixture-model", contextWindow: 1000 } };
  });
  h.orch.setSelfMigrationHandler(migrate as never);
  Object.assign(h.orch, { reconstructSessionFromDiscord: rebuild });
  const spec: DispatchSpec = {
    id: "migrate-parked", target: h.record.channelRef, prompt: "MANIFEST-ONCE", session: "live",
    kind: "migrate_self", createdUtc: h.record.createdUtc, stream: false,
    ...(options.rebuild ? { rebuild: true } : {}),
    migration: { agent: "codex", model: "fixture-model", previousAgent: "claude",
      previousModel: "fixture-model", previousSessionId: "old-acp" },
  };
  return { spec, migrate, rebuild, restoreOverlay };
}

async function runContinuation(h: ReturnType<typeof harness>) {
  await h.watcher.start(); await h.watcher.drain(); h.watcher.stop();
}

/** The bound session is gone at resume; a fresh one is `fresh-acp`. */
function loseSavedSession(h: ReturnType<typeof harness>) {
  const router = (h.orch as unknown as { router: { getOrStartRuntime(
    record: { acpSessionId: string }, recovery?: unknown): Promise<AgentRuntime> } }).router;
  router.getOrStartRuntime = async (record, recovery) => {
    if (recovery || record.acpSessionId) {
      const gone = RequestError.resourceNotFound("1f0c2b3a-4d5e-4f60-8a9b-0c1d2e3f4a5b");
      attachErrorClassification(gone, classifyClaudeError(gone));
      throw gone;
    }
    record.acpSessionId = "fresh-acp";
    h.store.upsert(record as never, { source: "test", cause: "fresh session" });
    Object.assign(h.runtime, { sessionId: "fresh-acp",
      sessionInfo: { sessionId: "fresh-acp", availableModels: [], currentModelId: "fixture-model" } });
    return h.runtime;
  };
}

describe("#1298 migrate_self parked on sign-in", () => {
  const parked = { reason: expect.stringContaining("reauth-waiting:") };
  const manifests = (h: ReturnType<typeof harness>) => JSON.stringify(h.prompt.mock.calls).match(/MANIFEST-ONCE/g)?.length ?? 0;

  it.each([false, true])("resumes by button after the switch without migrating again (rebuild=%s)", async rebuild => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const m = migration(h, { rebuild });
    await expect(h.orch.dispatchInjectTurn(m.spec)).rejects.toMatchObject(parked);
    resumeOutcome(h, false);
    await clickReauth(h);
    await runContinuation(h);
    expect(h.store.turnAttempts.get(m.spec.id)).toMatchObject({ state: "completed", acpSessionId: "fixture-acp" });
    expect(m.migrate).toHaveBeenCalledTimes(1);
    expect(m.rebuild).toHaveBeenCalledTimes(rebuild ? 1 : 0);
    // The refused first send plus the one that ran; nothing ran a tool, so it is sent whole.
    expect(manifests(h)).toBe(2);
    expect(h.messages.filter(text => text === "RESUMED-ONCE")).toHaveLength(1);
    expect(h.messages.filter(text => text.includes("Migration failed"))).toEqual([]);
    h.store.close();
  });

  it("resumes by operator after the switch without migrating again", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const m = migration(h);
    await expect(h.orch.dispatchInjectTurn(m.spec)).rejects.toMatchObject(parked);
    // What a sign-in confirmation records; Resume stays refused while the row still waits.
    acceptReauthWait(h.store.turnAttempts, m.spec.id);
    resumeOutcome(h, false);
    await h.orch.resumeTurnManually(m.spec.id);
    await runContinuation(h);
    expect(h.store.turnAttempts.get(m.spec.id)).toMatchObject({ state: "completed" });
    expect(m.migrate).toHaveBeenCalledTimes(1);
    expect(manifests(h)).toBe(2);
    expect(h.messages.filter(text => text === "RESUMED-ONCE")).toHaveLength(1);
    h.store.close();
  });

  it.each([false, true])("parks when sign-in fails before the switch, then migrates once (rebuild=%s)", async rebuild => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const m = migration(h, { rebuild, signInFailsFirst: true });
    await expect(h.orch.dispatchInjectTurn(m.spec)).rejects.toMatchObject(parked);
    const held = h.store.turnAttempts.get(m.spec.id)!;
    expect(held).toMatchObject({ state: "suspended", promptStarted: false });
    expect(held.acpSessionId).toBeFalsy();
    expect(m.restoreOverlay).toHaveBeenCalledTimes(rebuild ? 1 : 0);
    expect(manifests(h)).toBe(0);
    expect(h.messages.some(text => text.includes("Codex on "))).toBe(true);
    expect(h.messages.filter(text => text.includes("Migration failed"))).toEqual([]);
    resumeOutcome(h, false);
    await clickReauth(h);
    await runContinuation(h);
    expect(h.store.turnAttempts.get(m.spec.id)).toMatchObject({ state: "completed", acpSessionId: "fixture-acp" });
    expect(m.migrate).toHaveBeenCalledTimes(2);
    expect(m.rebuild).toHaveBeenCalledTimes(rebuild ? 2 : 0);
    expect(manifests(h)).toBe(1);
    h.store.close();
  });

  it.each([false, true])("records the switch before announcing it (rebuild=%s)", async rebuild => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const m = migration(h, { rebuild });
    const { adapter } = h.orch as unknown as { adapter: { sendMessage(c: unknown, t: string): Promise<unknown> } };
    const send = adapter.sendMessage.bind(adapter);
    const boundAtNotice: unknown[] = [];
    adapter.sendMessage = async (channel, text) => {
      if (text.startsWith("🔀 Migrated")) boundAtNotice.push(h.store.turnAttempts.get(m.spec.id)?.acpSessionId);
      return send(channel, text);
    };
    await expect(h.orch.dispatchInjectTurn(m.spec)).rejects.toMatchObject(parked);
    expect(boundAtNotice).toEqual(["fixture-acp"]);
    h.store.close();
  });

  it("runs an undelivered manifest on a fresh session when the saved one is gone", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const m = migration(h);
    await expect(h.orch.dispatchInjectTurn(m.spec)).rejects.toMatchObject(parked);
    loseSavedSession(h);
    resumeOutcome(h, false);
    await clickReauth(h);
    await runContinuation(h);
    expect(h.store.turnAttempts.get(m.spec.id)).toMatchObject({ state: "completed", acpSessionId: "fresh-acp" });
    expect(m.migrate).toHaveBeenCalledTimes(1);
    expect(manifests(h)).toBe(2);
    expect(h.messages.filter(text => text === "RESUMED-ONCE")).toHaveLength(1);
    expect(h.messages.some(text => text.includes("no longer exists"))).toBe(true);
    h.store.close();
  });

  it("does not run a rebuild manifest without its history", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const m = migration(h, { rebuild: true });
    await expect(h.orch.dispatchInjectTurn(m.spec)).rejects.toMatchObject(parked);
    loseSavedSession(h);
    // As the live controller wires it, so a refusal is recorded and posted.
    Object.assign(h.watcher, { onRetained: (spec: DispatchSpec, err: never) => h.orch.observeRetainedDispatch(spec, err) });
    await clickReauth(h);
    await runContinuation(h);
    expect(h.store.turnAttempts.get(m.spec.id)).toMatchObject({ state: "suspended", acpSessionId: "fixture-acp",
      stalledReason: expect.stringContaining("not run without its history") });
    expect(manifests(h)).toBe(1);
    h.store.close();
  });

  it.each([false, true])("shows a failed rollback on the sign-in card (rebuild=%s)", async rebuild => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const m = migration(h, { rebuild, signInFailsFirst: true });
    const failed = "Overlay rollback failed: fixture disk full";
    if (rebuild) m.restoreOverlay.mockReturnValueOnce({ ok: false, error: "fixture disk full" });
    else {
      // The real switch appends a failed rollback to its own error text.
      const cause = new Error("Authentication required");
      attachErrorClassification(cause, { agentId: "codex", errorKind: "auth_required" });
      m.migrate.mockResolvedValueOnce({ ok: false, error: `Authentication required ${failed}`, cause });
    }
    await expect(h.orch.dispatchInjectTurn(m.spec)).rejects.toMatchObject(parked);
    expect(h.messages.some(text => text.includes("Cause: ") && text.includes(failed))).toBe(true);
    h.store.close();
  });

  it("tells the thread once when a replaced session cancels a parked turn", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const spec: DispatchSpec = { id: "parked-then-switched", target: h.record.channelRef, prompt: "ORIGINAL-ONCE",
      session: "live", kind: "handoff", createdUtc: h.record.createdUtc, stream: false };
    await expect(h.orch.dispatchInjectTurn(spec)).rejects.toMatchObject(parked);
    const replace = () => h.store.turnAttempts.settleOperatorSessionReplacement(h.record.channelRef, "fixture-acp");
    expect(replace()).toEqual([spec.id]);
    expect(replace()).toEqual([]);
    await settleContinuations(h);
    expect(h.messages.filter(text => text.includes("Cancelled the parked turn"))).toHaveLength(1);
    h.store.close();
  });
});

describe("#1452 text written just before a sign-in stop", () => {
  const PARTIAL = "BEFORE-STOP";
  const say = (h: ReturnType<typeof harness>, text: string) =>
    (h.runtime as unknown as { emit(event: AgentEvent): Promise<void> }).emit({ kind: "agent-text", text });
  const stopAfterText = (h: ReturnType<typeof harness>) => h.prompt.mockImplementationOnce(async () => {
    await say(h, PARTIAL);
    throw new RequestError(-32603, OAUTH, { errorKind: "authentication_failed" });
  });
  const isText = (text: string) => text.includes(PARTIAL) || text.includes("RESUMED-ONCE");
  const card = (text: string) => text.includes("device.example.com");
  const adapterOf = (h: ReturnType<typeof harness>) => (h.orch as unknown as {
    adapter: { sendMessage(channel: unknown, text: string): Promise<unknown> } }).adapter;

  it("posts it once, before the card, and the resumed turn adds only its own", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    stopAfterText(h);
    const id = await parkMessage(h);
    expect(h.messages.filter(text => text === PARTIAL)).toHaveLength(1);
    expect(h.messages.indexOf(PARTIAL)).toBeLessThan(h.messages.findIndex(card));
    expect(h.store.turnAttempts.get(id)?.deliveryPayload)
      .toMatchObject({ texts: [PARTIAL], stream: { delivered: 1 } });
    resumeOutcome(h, false);
    await clickReauth(h);
    await settleContinuations(h);
    expect(h.messages.filter(isText)).toEqual([PARTIAL, "RESUMED-ONCE"]);
    const row = h.store.turnAttempts.get(id)!;
    expect(row.state).toBe("completed");
    expect(row.deliveryPayload).toMatchObject({ texts: [PARTIAL, "RESUMED-ONCE"], stream: { delivered: 2 } });
    expect(h.store.turnAttempts.streamHandoff(id)?.from).toBe(1);
    h.store.close();
  });

  it("waits for a send already running before the card", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const sending = new Promise<void>(resolve => { started = resolve; });
    const adapter = adapterOf(h);
    const send = adapter.sendMessage.bind(adapter);
    adapter.sendMessage = async (channel, text) => {
      if (text === PARTIAL) { started(); await held; }
      return send(channel, text);
    };
    h.prompt.mockImplementationOnce(async () => {
      await say(h, PARTIAL);
      // A tool starting drains the buffer; its send is still out when sign-in fails.
      void (h.runtime as unknown as { emit(event: unknown): Promise<void> })
        .emit({ kind: "tool-start", toolCallId: "fixture-tool", title: "Fixture tool" });
      await sending;
      throw new RequestError(-32603, OAUTH, { errorKind: "authentication_failed" });
    });
    const parked = parkMessage(h);
    await sending;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.messages.some(card)).toBe(false);
    release();
    await parked;
    expect(h.messages.filter(text => text === PARTIAL)).toHaveLength(1);
    expect(h.messages.indexOf(PARTIAL)).toBeLessThan(h.messages.findIndex(card));
    h.store.close();
  });

  it("still parks when that send fails", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    stopAfterText(h);
    const warn = vi.spyOn((h.orch as unknown as { logger: { warn(obj: unknown, msg?: string): void } }).logger, "warn");
    const adapter = adapterOf(h);
    const send = adapter.sendMessage.bind(adapter);
    adapter.sendMessage = async (channel, text) => {
      if (text === PARTIAL) throw new Error("fixture send failure");
      return send(channel, text);
    };
    const id = await parkMessage(h);
    expect(h.store.turnAttempts.get(id)?.state).toBe("suspended");
    expect(h.messages.some(card)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ message: "fixture send failure" }) }),
      "text written before the sign-in stop was not sent");
    h.store.close();
  });

  /** Sends of the line fail while `failing` says so; `arrives` posts it before failing. */
  function unreliable(h: ReturnType<typeof harness>, arrives = false) {
    const state = { failing: true };
    const nonces = new Map<string, MessageRef>();
    const adapter = adapterOf(h) as unknown as {
      sendMessage(channel: unknown, text: string, options?: { nonce?: string }): Promise<MessageRef>;
      findMessageByNonce(channel: unknown, nonce: string): Promise<unknown>;
    };
    const send = adapter.sendMessage.bind(adapter);
    adapter.sendMessage = async (channel, text, options) => {
      const fails = state.failing && text === PARTIAL;
      if (fails && !arrives) throw new Error("fixture send failure");
      const ref = await send(channel, text);
      if (options?.nonce) nonces.set(options.nonce, ref);
      if (fails) throw new Error("fixture send failure");
      return ref;
    };
    adapter.findMessageByNonce = async (_channel, nonce) => nonces.has(nonce)
      ? { status: "found", message: nonces.get(nonce) } : { status: "absent" };
    return state;
  }

  /** A tool starting sends the line, the park flushes it again, then the turn is continued. */
  async function parkAndContinue(h: ReturnType<typeof harness>, silent: boolean, atClick?: () => void) {
    h.prompt.mockImplementationOnce(async () => {
      await say(h, PARTIAL);
      await (h.runtime as unknown as { emit(event: unknown): Promise<void> })
        .emit({ kind: "tool-start", toolCallId: "fixture-tool", title: "Fixture tool" }).catch(() => {});
      throw new RequestError(-32603, OAUTH, { errorKind: "authentication_failed" });
    });
    const id = await parkMessage(h);
    if (silent) h.prompt.mockImplementationOnce(async () => ({ stopReason: "end_turn" }) as never);
    else resumeOutcome(h, false);
    atClick?.();
    await clickReauth(h);
    await settleContinuations(h);
    return id;
  }
  const NOTICE = "_Agent completed with no further text._";
  const outcome = (h: ReturnType<typeof harness>) =>
    h.messages.filter(text => isText(text) || text.includes("Agent completed") || text.includes("turn failed"));

  it.each([true, false])("posts a line that failed before the card once, after sign-in (silent: %s)", async (silent) => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    const sends = unreliable(h);
    const id = await parkAndContinue(h, silent, () => { sends.failing = false; });
    expect(outcome(h)).toEqual([PARTIAL, silent ? NOTICE : "RESUMED-ONCE"]);
    expect(h.messages.indexOf(PARTIAL)).toBeGreaterThan(h.messages.findIndex(card));
    expect(h.store.turnAttempts.get(id)?.state).toBe("completed");
    expect(h.store.turnAttempts.isDeliveryProven(id)).toBe(true);
    h.store.close();
  });

  const FAILED = "The turn failed before its response was delivered.";
  const cardState = (h: ReturnType<typeof harness>, id: string) => h.store.turnAttempts.get(id)?.statusCardState?.status.input.state;

  it.each([true, false])("keeps delivery open when the line keeps failing (silent: %s)", async (silent) => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    unreliable(h);
    const warn = vi.spyOn((h.orch as unknown as { logger: { warn(obj: unknown, msg?: string): void } }).logger, "warn");
    const id = await parkAndContinue(h, silent);
    // Under a reply the warning is the only trace; with no reply the thread is told.
    expect(outcome(h)).toEqual([silent ? FAILED : "RESUMED-ONCE"]);
    expect(cardState(h, id)).toBe(silent ? "Failed" : "Done");
    expect(warn).toHaveBeenCalledWith({ attempt: id, resolution: "deferred" },
      "an earlier line of this turn is still unsent");
    expect(h.store.turnAttempts.get(id)?.state).toBe("completed");
    expect(h.store.turnAttempts.isDeliveryDispositionTerminal(id)).toBe(false);
    h.store.close();
  });

  it.each([true, false])("records the line as unconfirmed when history cannot be read (silent: %s)", async (silent) => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    unreliable(h);
    Object.assign(adapterOf(h), { findMessageByNonce: async () => ({ status: "indeterminate", reason: "no history access" }) });
    const id = await parkAndContinue(h, silent);
    expect(outcome(h)).toEqual([silent ? FAILED : "RESUMED-ONCE"]);
    expect(cardState(h, id)).toBe(silent ? "Failed" : "Done");
    expect(h.store.turnAttempts.get(id)?.deliveryUncertainReason).toBe("no history access");
    expect(h.store.turnAttempts.isDeliveryProven(id)).toBe(false);
    h.store.close();
  });

  it.each([true, false])("does not repeat a line that arrived although its send failed (silent: %s)", async (silent) => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    unreliable(h, true);
    const id = await parkAndContinue(h, silent);
    // Both sends before the card arrived; nothing sends it again after the click.
    expect(h.messages.slice(h.messages.findIndex(card)).filter(text => text === PARTIAL)).toEqual([]);
    expect(h.store.turnAttempts.isDeliveryProven(id)).toBe(true);
    h.store.close();
  });

  it.each([false, true])("does not report a failed turn when the resumed turn says nothing (sent by a tool: %s)", async (byTool) => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }));
    h.prompt.mockImplementationOnce(async () => {
      await say(h, PARTIAL);
      if (byTool) await (h.runtime as unknown as { emit(event: unknown): Promise<void> })
        .emit({ kind: "tool-start", toolCallId: "fixture-tool", title: "Fixture tool" });
      throw new RequestError(-32603, OAUTH, { errorKind: "authentication_failed" });
    });
    const id = await parkMessage(h);
    h.prompt.mockImplementationOnce(async () => ({ stopReason: "end_turn" }) as never);
    await clickReauth(h);
    await settleContinuations(h);
    expect(h.messages.filter(text => text.includes("failed"))).toEqual([]);
    expect(h.store.turnAttempts.get(id)?.state).toBe("completed");
    h.store.close();
  });

  async function parkHandoff(h: ReturnType<typeof harness>, stream?: false) {
    const reports: string[] = [];
    vi.spyOn(h.orch as unknown as { claimAndEnqueueReportBack(c: string, spec: DispatchSpec): Promise<boolean> },
      "claimAndEnqueueReportBack").mockImplementation(async (_correlation, spec) => { reports.push(spec.prompt); return true; });
    const spec: DispatchSpec = { id: "stop-handoff", target: h.record.channelRef, prompt: "ORIGINAL-ONCE",
      session: "live", kind: "handoff", returnTo: "caller-thread", createdUtc: h.record.createdUtc,
      ...(stream === false ? { stream } : {}) };
    const run = async () => {
      await h.watcher.tick();
      await h.watcher.drain();
      await settleContinuations(h);
    };
    await h.watcher.start();
    await enqueueDispatchSpec(h.dir, spec, h.store.turnAttempts);
    await run();
    return { id: spec.id, reports, resume: async () => { await clickReauth(h); await run(); } };
  }

  it("posts a handoff's text before the card, and reports the result back once", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }), true);
    stopAfterText(h);
    const { id, reports, resume } = await parkHandoff(h);
    expect(h.store.turnAttempts.get(id)?.state).toBe("suspended");
    expect(h.messages.filter(text => text === PARTIAL)).toHaveLength(1);
    expect(h.messages.indexOf(PARTIAL)).toBeLessThan(h.messages.findIndex(card));
    expect(reports).toEqual([]);
    resumeOutcome(h, false);
    await resume();
    expect(h.messages.filter(isText)).toEqual([PARTIAL, "RESUMED-ONCE"]);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.split("RESUMED-ONCE")).toHaveLength(2);
    h.store.close();
  });

  it("still parks a handoff when that send fails", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }), true);
    stopAfterText(h);
    // The handoff's renderer logs through a child logger.
    const warn = vi.fn();
    const logger = (h.orch as unknown as { logger: { child(...args: unknown[]): object } }).logger;
    const child = logger.child.bind(logger);
    vi.spyOn(logger, "child").mockImplementation((...args) => Object.assign(child(...args), { warn }));
    const adapter = adapterOf(h);
    const send = adapter.sendMessage.bind(adapter);
    adapter.sendMessage = async (channel, text) => {
      if (text === PARTIAL) throw new Error("fixture send failure");
      return send(channel, text);
    };
    const { id, reports, resume } = await parkHandoff(h);
    expect(h.store.turnAttempts.get(id)?.state).toBe("suspended");
    expect(h.messages.some(card)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ message: "fixture send failure" }) }),
      "assistant text send failed");
    resumeOutcome(h, false);
    await resume();
    expect(h.messages.filter(isText)).toEqual(["RESUMED-ONCE"]);
    expect(h.store.turnAttempts.get(id)?.state).toBe("completed");
    expect(reports).toHaveLength(1);
    h.store.close();
  });

  it("posts nothing early for a quiet handoff", async () => {
    const h = harness(() => ({ refreshTokenExpiresAt: 1 }), true);
    stopAfterText(h);
    const { reports, resume } = await parkHandoff(h, false);
    expect(h.messages.some(card)).toBe(true);
    expect(h.messages.filter(isText)).toEqual([]);
    resumeOutcome(h, false);
    await resume();
    expect(h.messages.filter(text => text.includes(PARTIAL))).toEqual([]);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.split("RESUMED-ONCE")).toHaveLength(2);
    h.store.close();
  });
});
