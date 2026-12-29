import { testSessionRouter } from "./helpers/session-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { Orchestrator, turnFailedMessage } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { acceptReauthWait, ReauthParked, REAUTH_WAITING_TEXT, REAUTH_COMPLETED_TEXT } from "../packages/core/src/core/reauth-negotiation.js";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";
import { listLiveMarkers } from "../packages/core/src/core/dispatch/turn-resume.js";
import type { DeliveryNonceLookup } from "../packages/core/src/platforms/chat-adapter.js";
import { EventEmitter } from "node:events";
import { RequestError } from "@agentclientprotocol/sdk";
import { attachErrorClassification, classifyCodexError, makeClaudeProfile, readErrorClassification, sessionFailureError } from "@seam/adapters";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import {
  StreamingMessageRenderer,
  streamingMessageChunks,
} from "../packages/core/src/core/streaming-message-renderer.js";
import { discordHistory } from "./helpers/discord-history.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); vi.restoreAllMocks(); });
function setup(logger = pino({ level: "silent" }), recoverySleep?: (ms: number) => Promise<void>, claimInbound = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-250-inbound-"));
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  let store = new SessionStore(path.join(dir, "test.db"));
  cleanups.push(() => store.close());
  const now = new Date().toISOString();
  const record = { id: "discord:worker", platform: "discord", channelRef: "worker",
    parentRef: null, agentId: "codex", acpSessionId: "recorded-acp", repoPath: "/synthetic",
    configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  store.admitInbound({ messageId: "1", platform: "discord", channelRef: "worker",
    parentRef: null, sessionRecordId: record.id, authorId: "user", authorName: "User",
    text: "ORIGINAL DISPOSABLE WORK", attachments: [], createdUtc: now });
  if (claimInbound) store.claimInbound("1", 0, now);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const gate = new Promise<void>(r => { release = r; });
  let onEvent: (event: any) => Promise<void> = async () => {};
  const runtime = {
    onEvent(f: typeof onEvent) { onEvent = f; }, getSessionInfo: () => ({ sessionId: "recorded-acp" }),
    getProcessId: () => undefined, getProviderIdentity: () => "synthetic-codex",
    getFastModeOutcome: () => undefined, getPromptCapabilities: () => ({}),
    prompt: vi.fn(async (_text: string): Promise<{ stopReason: string; cancelled?: boolean }> => {
      entered(); await gate; throw new Error("ACP connection closed");
    }), idle: async () => {}, cancel: async () => {},
  };
  let onRecoveryEvent: (event: any) => Promise<void> = async () => {};
  const recoveryRuntime = {
    onEvent(f: typeof onRecoveryEvent) { onRecoveryEvent = f; },
    idle: async () => {},
    watchInFlightHang: vi.fn(async () => {}),
  };
  const router = testSessionRouter({ listProfiles: () => [],
    describeConfig: () => ({ agent: { value: "codex" }, model: { value: "test" },
      role: { value: null }, disableThreadPrefix: { value: false },
      effort: { value: null }, cwd: { value: "/synthetic" }, location: { value: "local" }, fastMode: { value: false } }),
    ensureSessionRecord: () => ({ ...record }), getProfile: () => undefined,
    getOrStartRuntime: vi.fn(async (_record: unknown, _recovery?: unknown) => runtime),
    adoptRecoveryRuntime: vi.fn(() => recoveryRuntime),
    releaseRecoveryRuntime: vi.fn(),
  });
  const adapter = { sendPanel: vi.fn(async (channel: any) => ({ channel, id: "panel" })),
    sendMessage: vi.fn(async (channel: any, _text: string, _delivery?: { nonce?: string }) => ({ channel, id: "message" })),
    sendFile: vi.fn(async () => {}),
    findMessageByNonce: vi.fn(async (): Promise<DeliveryNonceLookup> => ({ status: "absent" })),
    editPanel: vi.fn(async () => {}), editMessage: vi.fn(async () => {}) };
  const config = { DATA_DIR: dir, REPOS_ROOT: "/synthetic", TURN_TIMEOUT_SECONDS: 60,
    DEFAULT_MODEL: "test", REPO_EMOJIS: new Map(), SEAM_TURN_RESUME_ENABLED: true,
    channelPresets: new Map(), threadPresets: new Map() };
  const hosts: Orchestrator[] = [];
  const make = (bridgeHub?: unknown) => {
    const orch = new Orchestrator({ logger: logger as any,
      modelCatalog: fixtureModelCatalog([]), store, router: router as any,
      adapter: adapter as any, renderer: discordRenderer as any, config: config as any,
      ...(recoverySleep ? { recoverySleep } : {}) });
    if (bridgeHub) orch.setBridgeHub(bridgeHub as any);
    vi.spyOn(orch as any, "checkResumePreconditions").mockResolvedValue("ok");
    hosts.push(orch);
    return orch;
  };
  const orch = make();
  // Every controller stops and drains, as in production, before its database closes.
  cleanups.push(async () => {
    for (const host of hosts) host.suspendForRestart();
    release();
    for (const host of hosts) expect((await host.drainAfterDispose({ timeoutMs: 2000 })).drained).toBe(true);
  });
  const message = { messageId: "1", channel: { platform: "discord", id: "worker" },
    authorId: "user", authorIsBot: false, text: "ORIGINAL DISPOSABLE WORK" };
  const run = (host = orch) => (host as any).handleIncomingMessageInner(message) as Promise<void>;
  return { dir, get store() { return store; }, record, started, release, runtime, router, adapter, orch, make, run,
    reopen: () => {
      for (const host of hosts.splice(0)) host.suspendForRestart();
      store.close(); store = new SessionStore(path.join(dir, "test.db")); return make();
    },
    evidence: (evidence: unknown) => onEvent({ kind: "submission-evidence", evidence }),
    fallback: (code: string) => onEvent({ kind: "agy-stdout-fallback", code }),
    emit: (text: string) => onEvent({ kind: "agent-text", text }),
    event: (event: any) => onEvent(event),
    emitRecovery: (event: any) => onRecoveryEvent(event),
  };
}

describe("#250 human turn production pipeline, synthetic transport only", () => {
  it.each([false, true])("sign-in after completed inbound history (a later completed task=%s)", async laterCompleted => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-22T01:00:00.000Z"));
    try {
      const h = setup();
      Object.assign(h.adapter, { sendChoiceCard: vi.fn(async (channel: unknown) => ({ channel, id: "auth-card" })),
        editChoiceCard: vi.fn(async () => {}) });
      (h.orch as any).config.DISCORD_ALLOWED_USER_IDS = new Set(["user"]);
      let ordinal = 0;
      h.runtime.prompt.mockImplementation(async () => {
        ordinal++;
        await h.emit(`synthetic response ${ordinal}`);
        if (ordinal === 4) throw new ReauthParked({ action: "park", reason: "Authentication required",
          park: { errorKind: "auth_required" } }, new Error("Authentication required"));
        return { stopReason: "end_turn" };
      });
      await h.run();
      expect(h.store.turnAttempts.get("inbound-1")?.state).toBe("completed");
      for (const messageId of ["2", "3", "4"]) {
        vi.setSystemTime(new Date(`2026-12-22T01:0${messageId}:00.000Z`));
        await (h.orch as any).handleIncomingMessage({ messageId, channel: { platform: "discord", id: "worker" },
          authorId: "user", authorIsBot: false, text: `SYNTHETIC TASK ${messageId}` });
        await (h.orch as any).channelQueues.get("worker");
      }
      expect(h.runtime.prompt).toHaveBeenCalledTimes(4);
      for (const id of ["1", "2", "3"]) expect(h.store.turnAttempts.get(`inbound-${id}`)?.state).toBe("completed");
      const parked = h.store.turnAttempts.get("inbound-4")!;
      expect(parked).toMatchObject({ state: "suspended", promptStarted: true, acpSessionId: "recorded-acp" });
      expect(h.store.turnAttempts.canConfirmReauth(parked.id)).toBe(true);
      const card = h.store.listOpenChoiceCards("discord", "worker")
        .find(card => card.options.some(option => option.payload === `reauth-accept:${parked.id}`))!;
      expect(card).toBeDefined();
      const replies: string[] = [];
      const click = () => (h.orch as any).handleChoiceCardInteraction({ kind: "button",
        channel: { platform: "discord", id: "worker" }, customId: makeChoiceCustomId(card.id, 0),
        messageId: card.messageId, userId: "user", userName: "Fixture", deferUpdate: async () => {},
        replyEphemeral: async () => {}, followUpEphemeral: async (text: string) => { replies.push(text); } });
      vi.setSystemTime(new Date("2026-12-22T02:00:00.000Z"));
      if (laterCompleted) {
        // An ordinary message would replace the parked turn; queued input runs after it.
        await (h.orch as any).handleIncomingMessage({ messageId: "5", channel: { platform: "discord", id: "worker" },
          authorId: "user", authorIsBot: false, preemptive: false, text: "A LATER COMPLETED TASK" });
        await (h.orch as any).channelQueues.get("worker");
        expect(h.store.turnAttempts.get("inbound-5")?.state).toBe("completed");
        await click();
        expect(h.runtime.prompt).toHaveBeenCalledTimes(5);
        expect(replies.join(" ")).toContain("shared session");
        expect(replies.join(" ")).toContain("Cancel parked turn");
        expect(replies.join(" ")).toContain("new message");
        expect(h.store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
        expect(h.store.turnAttempts.get(parked.id)).toMatchObject({ state: "suspended", generation: 1,
          acpSessionId: "recorded-acp", submissions: parked.submissions });
        return;
      }
      await click();
      await (h.orch as any).channelQueues.get("worker");
      await click();
      expect(h.runtime.prompt).toHaveBeenCalledTimes(5);
      expect(h.runtime.prompt.mock.calls[4]![0]).toMatch(/^continue\n/);
      expect(h.runtime.prompt.mock.calls[4]![0]).toContain("> SYNTHETIC TASK 4");
      expect(replies.join(" ")).toContain("Continuing the parked turn");
      expect(h.store.turnAttempts.get(parked.id)).toMatchObject({ state: "completed", generation: 2,
        acpSessionId: "recorded-acp" });
      expect(h.store.getInbound("4")?.state).toBe("completed");
    } finally { vi.useRealTimers(); }
  });

  it("logs the shutdown cause below error, then reattaches and completes the recovered turn", async () => {
    const lines: string[] = [];
    const logger = pino({ level: "debug" }, { write(line: string) { lines.push(line); } });
    const h = setup(logger);
    simulateRetiredOwnerProcess();
    const row = h.store.recoverInboundChannel("worker", new Date().toISOString());
    const recovered = (h.orch as any).startRecoveredInbound(row) as Promise<void>;
    await h.started;
    h.orch.suspendForRestart();
    h.release();
    await recovered;
    const logs = lines.map(line => JSON.parse(line));
    expect(logs.filter(log => log.level >= 50 && log.err?.suspension === "shutdown")).toEqual([]);
    expect(logs.find(log => log.suspension === "shutdown")).toMatchObject({
      level: 30, channelRef: "worker", messageId: "1",
      reason: "restart cutoff reached before this turn finished",
      err: { type: "DispatchSuspendedError", suspension: "shutdown",
        reason: "restart cutoff reached before this turn finished" },
    });
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "suspended", promptStarted: true,
      acpSessionId: "recorded-acp", outcome: null });
    h.runtime.prompt.mockImplementationOnce(async () => {
      await h.emit("RECOVERED_INBOUND_975");
      return { stopReason: "end_turn" };
    });
    const restarted = h.make();
    await restarted.recoverInterruptedTurns();
    expect(h.router.getOrStartRuntime.mock.calls.at(-1)?.[1]).toEqual({ resumeSessionId: "recorded-acp" });
    expect(h.runtime.prompt).toHaveBeenCalledTimes(2);
    expect(h.runtime.prompt.mock.calls[1]?.[0]).toMatch(/^continue\n/);
    expect(h.runtime.prompt.mock.calls[1]?.[0]).not.toContain("ORIGINAL DISPOSABLE WORK");
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed",
      acpSessionId: "recorded-acp", deliveryDone: true,
      outcome: { status: "completed", output: "RECOVERED_INBOUND_975" } });
    expect(h.store.getInbound("1")?.state).toBe("completed");
    expect(h.adapter.sendMessage.mock.calls.filter(([, text]) => text === "RECOVERED_INBOUND_975")).toHaveLength(1);
    expect(lines.map(line => JSON.parse(line))
      .filter(log => log.level >= 50 && log.err?.suspension === "shutdown")).toEqual([]);
  });

  it.each(["inventory", "exit", "error", "connection result", "connection result without cause"].flatMap(loss =>
    ["before loss", "during retirement"].map(arrival => ({ loss, arrival }))))(
    "lost owner FIFO ($loss) continues before a successor queued $arrival", async ({ loss, arrival }) => {
    const h = setup();
    simulateRetiredOwnerProcess();
    const first = h.run();
    await h.started;
    const attempt = h.store.turnAttempts.get("inbound-1")!;
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "local", slot: 6,
      submissionId: "submission-6", acpSessionId: "recorded-acp", delegatedUtc: attempt.createdUtc });
    h.orch.suspendForRestart();
    h.release();
    await expect(first).rejects.toMatchObject({ name: "DispatchSuspendedError", suspension: "shutdown" });
    const adopted = Object.assign(new EventEmitter(), { kill: vi.fn(), detach: vi.fn() });
    let ownerAlive = true;
    const mux = {
      sendCmd: vi.fn(async () => ({ health: ownerAlive ? [{ slot: 6, alive: true, attached: true,
        recovery: { version: 1, owner: "bridge", submissionId: "submission-6", acpSessionId: "recorded-acp",
          rung: 1, phase: "executing", retry: 0, budget: 3, remaining: 3, disposition: "none",
          updatedUtc: new Date().toISOString() } }] : [] })),
      adopt: vi.fn(() => adopted),
    };
    const restarted = h.make({ isBridgeReady: () => true, muxFor: () => mux, slotHealthFor: () => [] });
    await restarted.recoverInterruptedTurns();
    await vi.waitFor(() => expect(mux.adopt).toHaveBeenCalledOnce());
    await restarted.reconcileRemoteRecoveries();
    const lost = vi.spyOn(restarted as any, "continueLostRemoteTurn");
    let retire!: () => void;
    const retiring = new Promise<boolean>(resolve => { retire = () => resolve(true); });
    vi.spyOn(restarted as any, "stopLingeringSlot").mockReturnValue(retiring);
    let finishContinuation!: () => void;
    const continued = new Promise<void>(resolve => { finishContinuation = resolve; });
    const prompts: string[] = [];
    h.runtime.prompt.mockImplementation(async text => {
      prompts.push(text);
      if (text.startsWith("continue\n")) await continued;
      return { stopReason: "end_turn" };
    });
    const successorRow = { messageId: "2", platform: "discord", channelRef: "worker", parentRef: null,
      sessionRecordId: "discord:worker", authorId: "user", authorName: "User", text: "FIFO_SUCCESSOR",
      attachments: [], preemptive: false, createdUtc: new Date().toISOString() };
    h.store.admitInbound(successorRow);
    let successor: Promise<void> | undefined;
    const queueSuccessor = () => { successor = (restarted as any).startRecoveredInbound(h.store.getInbound("2")); };
    try {
      if (arrival === "before loss") queueSuccessor();
      ownerAlive = false;
      if (loss === "inventory") await restarted.reconcileRemoteRecoveries();
      else if (loss === "exit") adopted.emit("exit", 1, null);
      else if (loss === "error") adopted.emit("error", new Error("bridge replay disconnected"));
      else {
        const result = { version: 1, submissionId: "submission-6", acpSessionId: "recorded-acp",
          status: "failed", text: "", errorKind: "connection_closed", finishedUtc: new Date().toISOString(),
          ...(loss === "connection result" ? { error: "recovery input unavailable: write EPIPE" } : {}) };
        adopted.emit("remoteRecoveryResult", result);
        adopted.emit("remoteRecoveryResult", result);
      }
      if (arrival === "during retirement") queueSuccessor();
      for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
      expect(prompts).toEqual([]);
      retire();
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
      if (loss.startsWith("connection result")) {
        const cause = loss === "connection result" ? "recovery input unavailable: write EPIPE"
          : "the agent process exited before the turn finished";
        // Not a proven-unsent prompt, and the dead child is not kept.
        expect(lost).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: attempt.id }), cause, false, false,
          { ms: 0, early: false });
        expect(adopted.kill).toHaveBeenCalledOnce();
        const notices = h.adapter.sendMessage.mock.calls.map(([, text]) => text)
          .filter(text => text.includes(cause));
        expect(notices).toEqual([`⚠️ ${cause}\nContinuing the interrupted turn in its recorded session.`]);
      }
      expect(prompts[0]).toMatch(/^continue\n/);
      expect(prompts[0]).not.toContain("ORIGINAL DISPOSABLE WORK");
      expect(h.router.getOrStartRuntime.mock.calls.at(-1)?.[1]).toEqual({ resumeSessionId: "recorded-acp" });
      expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "active", generation: 2,
        acpSessionId: "recorded-acp" });
      finishContinuation();
      await successor;
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("FIFO_SUCCESSOR");
      expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", generation: 2 });
      expect(h.store.turnAttempts.get("inbound-2")).toMatchObject({ state: "completed", generation: 1 });
    } finally {
      retire();
      finishContinuation();
      await successor;
      for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
      await (restarted as any).channelQueues.get("worker");
      restarted.suspendForRestart();
    }
  });

  it("keeps a pre-shutdown streamed final visible once when the surviving owner settles after adoption", async () => {
    const h = setup();
    const final = "SEAM880_FINAL_" + "x".repeat(900);
    const visible: string[] = [];
    h.adapter.sendMessage.mockImplementation(async (channel, text) => {
      visible.push(text); return { channel, id: `sent-${visible.length}` };
    });
    const first = h.run();
    await h.started;
    const attempt = h.store.turnAttempts.get("inbound-1")!;
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "remote-one", slot: 6,
      submissionId: "submission-6", acpSessionId: "recorded-acp", delegatedUtc: new Date().toISOString() });
    await h.emit(final + "\n\n");
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(visible).toEqual([final]);
    expect(h.store.turnAttempts.get(attempt.id)?.state).toBe("active");
    h.orch.suspendForRestart(); h.release();
    await expect(first).rejects.toMatchObject({ name: "DispatchSuspendedError", suspension: "shutdown" });
    const adopted = Object.assign(new EventEmitter(), { kill: vi.fn(), detach: vi.fn() });
    const mux = {
      sendCmd: vi.fn(async () => ({ health: [{ slot: 6, alive: true, attached: true, outputAckedThrough: 41,
        recovery: { version: 1, owner: "bridge", submissionId: "submission-6", acpSessionId: "recorded-acp",
          rung: 1, phase: "executing", retry: 0, budget: 3, remaining: 3, disposition: "none",
          updatedUtc: new Date().toISOString() } }] })),
      adopt: vi.fn(() => adopted),
    };
    const restarted = h.make({ muxFor: () => mux, slotHealthFor: () => [] });
    await restarted.recoverInterruptedTurns();
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
    let successors = 0;
    const successor = (restarted as any).queueOnChannel("worker", async () => { successors += 1; });
    expect(successors).toBe(0);
    adopted.emit("remoteRecoveryResult", { version: 1, submissionId: "submission-6", acpSessionId: "recorded-acp",
      status: "completed", text: final + "\n\n", stopReason: "end_turn", finishedUtc: new Date().toISOString() });
    await successor;
    expect(visible).toEqual([final]);
    expect(successors).toBe(1);
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(mux.adopt).toHaveBeenCalledWith(6, { allowAppTraffic: true, afterSeq: 41 });
    expect(h.store.turnAttempts.get(attempt.id)).toMatchObject({ state: "completed", generation: 1,
      deliveryDone: true, outcome: { output: final + "\n\n" } });
  });

  /** A turn the last controller left on a live bridge slot, and a mux that serves it. */
  async function delegated() {
    const h = setup();
    simulateRetiredOwnerProcess();
    const first = h.run();
    await h.started;
    const attempt = h.store.turnAttempts.get("inbound-1")!;
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "local", slot: 6,
      submissionId: "submission-6", acpSessionId: "recorded-acp", delegatedUtc: attempt.createdUtc });
    h.orch.suspendForRestart();
    h.release();
    await expect(first).rejects.toMatchObject({ suspension: "shutdown" });
    const adopted = Object.assign(new EventEmitter(), { kill: vi.fn(), detach: vi.fn() });
    const inventory = { health: [{ slot: 6, alive: true, attached: true,
      recovery: { version: 1, owner: "bridge", submissionId: "submission-6", acpSessionId: "recorded-acp",
        rung: 1, phase: "executing", retry: 0, budget: 3, remaining: 3, disposition: "none",
        updatedUtc: new Date().toISOString() } }] };
    const mux = { sendCmd: vi.fn(async (_cmd: string) => inventory), adopt: vi.fn(() => adopted) };
    const restarted = h.make({ muxFor: () => mux, slotHealthFor: () => [] });
    return { h, restarted, mux, adopted, inventory };
  }

  it("does not attach a slot when shutdown began while the adoption was being set up", async () => {
    const { restarted, mux, inventory } = await delegated();
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; });
    mux.sendCmd.mockImplementation(async () => { await held; return inventory; });
    await restarted.recoverInterruptedTurns();
    await vi.waitFor(() => expect(mux.sendCmd).toHaveBeenCalled());

    restarted.suspendForRestart();
    answer();

    expect((await restarted.drainAfterDispose({ timeoutMs: 1000 })).drained).toBe(true);
    expect(mux.adopt).not.toHaveBeenCalled();
  });

  it("waits at shutdown for a bridge result that is still being delivered", async () => {
    const { h, restarted, mux, adopted } = await delegated();
    let deliver!: () => void;
    const held = new Promise<void>(resolve => { deliver = resolve; });
    h.adapter.sendMessage.mockClear();
    h.adapter.sendMessage.mockImplementation(async channel => { await held; return { channel, id: "late" }; });
    await restarted.recoverInterruptedTurns();
    await vi.waitFor(() => expect(mux.adopt).toHaveBeenCalledOnce());
    adopted.emit("remoteRecoveryResult", { version: 1, submissionId: "submission-6", acpSessionId: "recorded-acp",
      status: "completed", text: "LATE_REPLY", stopReason: "end_turn", finishedUtc: new Date().toISOString() });
    await vi.waitFor(() => expect(h.adapter.sendMessage).toHaveBeenCalled());

    restarted.suspendForRestart();
    let drained = false;
    const drain = restarted.drainAfterDispose({ timeoutMs: 1000 }).then(outcome => { drained = true; return outcome; });
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(drained).toBe(false);
    deliver();

    expect((await drain).drained).toBe(true);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: true });
  });

  it("ends a delayed agent restart at shutdown without reading the database", async () => {
    const h = setup();
    const attempt = h.store.turnAttempts.claim({ id: "inbound-1", target: "worker", prompt: "work",
      session: "isolated", kind: "parked", createdUtc: new Date().toISOString() },
    "synthetic-identity", "owner", "inbound");
    const waiting = (h.orch as any).waitToRestartAgent(attempt, 30_000, false) as Promise<boolean>;
    h.orch.suspendForRestart();
    const read = vi.spyOn(h.store.turnAttempts, "get");

    await expect(waiting).resolves.toBe(false);

    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });

  it("a saved session reported missing recovers the ordinary human turn with a named notice", async () => {
    const h = setup();
    Object.assign(h.router, { invalidate: vi.fn(async () => {}) });
    const gone = Object.assign(new Error("Internal error"), {
      data: { errorKind: "session_gone", agentId: "codex", details: "no rollout found for recorded-acp" },
    });
    h.router.getOrStartRuntime.mockRejectedValueOnce(gone).mockImplementationOnce(async record => {
      Object.assign(record as object, { acpSessionId: "fresh-acp" });
      h.store.upsert(record as any);
      return { ...h.runtime, getSessionInfo: () => ({ sessionId: "fresh-acp" }) };
    });
    h.runtime.prompt.mockImplementationOnce(async () => {
      await h.emit("fresh answer"); return { stopReason: "end_turn" };
    });
    await h.run();
    expect(h.router.getOrStartRuntime).toHaveBeenCalledTimes(2);
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(h.runtime.prompt.mock.calls[0][0]).toContain("ORIGINAL DISPOSABLE WORK");
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed",
      acpSessionId: "fresh-acp", outcome: { status: "completed" }, deliveryDone: true });
    expect(h.adapter.sendMessage.mock.calls[0][1]).toContain("saved session `recorded-acp`");
    expect(h.adapter.sendMessage.mock.calls[0][1]).toContain("no rollout found for recorded-acp");
    expect(h.adapter.sendMessage.mock.calls.some(([, text]) => text === "fresh answer")).toBe(true);
  });

  it("recovers Claude's real classified load rejection before submitting the admitted brief once", async () => {
    const sleep = vi.fn(async () => {});
    const h = setup(undefined, sleep, false);
    const lostId = "11111111-2222-4333-8444-555555555555";
    const replacementId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const originalConfig = JSON.stringify({ model: "default", reasoningEffort: "high" });
    Object.assign(h.record, { agentId: "claude", acpSessionId: lostId, configJson: originalConfig });
    h.store.upsert(h.record, { source: "test.claudeSessionGone", cause: "fixture saved session" });
    h.store.upsert({ ...h.record, id: "discord:unrelated", channelRef: "unrelated", acpSessionId: "unrelated-acp" });
    const unrelated = h.store.get("discord:unrelated");
    const described = h.router.describeConfig(h.record);
    Object.assign(h.router, {
      describeConfig: () => ({ ...described, agent: { value: "claude" }, model: { value: "default" },
        effort: { value: "high" } }),
      invalidate: vi.fn(async () => {}),
    });
    const raw = RequestError.resourceNotFound(lostId);
    const profile = makeClaudeProfile({ defaultModel: "default" });
    const failedRuntime = new AgentRuntime({ profile, logger: pino({ level: "silent" }),
      spawnFn: () => { throw new Error("native spawn is outside this fixture"); } });
    const load = vi.fn().mockRejectedValue(raw);
    const failedPrompt = vi.fn();
    Object.assign(failedRuntime, { connection: { loadSession: load, prompt: failedPrompt,
      request: vi.fn().mockRejectedValue(new RequestError(-32002, "Resource not found", { sessionId: lostId })) },
      stderrRing: ["synthetic unavailable-session diagnostics"] });
    const order: string[] = [];
    const freshAcquisitions: Array<{ acpSessionId: string | null; configJson: string }> = [];
    let loadFailure: unknown;
    h.router.getOrStartRuntime.mockImplementationOnce(async () => {
      order.push("load");
      try { await failedRuntime.loadSession({ sessionId: lostId, cwd: "/synthetic" }); }
      catch (error) { loadFailure = error; throw error; }
      return h.runtime;
    }).mockImplementationOnce(async record => {
      order.push("fresh");
      freshAcquisitions.push({ acpSessionId: (record as typeof h.record).acpSessionId,
        configJson: (record as typeof h.record).configJson });
      Object.assign(record as object, { acpSessionId: replacementId });
      h.store.upsert(record as typeof h.record, {
        source: "test.claudeSessionGone", cause: "fixture acquired provider session",
      });
      return { ...h.runtime, getSessionInfo: () => ({ sessionId: replacementId }),
        getProviderIdentity: () => undefined };
    });
    h.adapter.sendMessage.mockImplementation(async (channel, text) => {
      if (text.includes("saved conversation")) order.push("notice");
      return { channel, id: "message" };
    });
    h.runtime.prompt.mockImplementationOnce(async () => {
      order.push("prompt");
      await h.emit("CLAUDE_FRESH_1121");
      return { stopReason: "end_turn" };
    });
    await (h.orch as any).startRecoveredInbound(h.store.getInbound("1"));
    expect(readErrorClassification(loadFailure)).toMatchObject({ errorKind: "session_gone", agentId: "claude" });
    expect(loadFailure).toMatchObject({ cause: raw, code: -32002, data: { uri: lostId } });
    expect(load).toHaveBeenCalledOnce();
    expect(failedPrompt).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
    expect(order).toEqual(["load", "notice", "fresh", "prompt"]);
    expect(freshAcquisitions).toEqual([{ acpSessionId: "", configJson: originalConfig }]);
    expect(h.router.invalidate).toHaveBeenCalledExactlyOnceWith(h.record.id, { clearStartFailure: true });
    expect(h.router.getOrStartRuntime).toHaveBeenCalledTimes(2);
    expect(h.runtime.prompt).toHaveBeenCalledOnce();
    expect(h.runtime.prompt.mock.calls[0][0].match(/ORIGINAL DISPOSABLE WORK/g)).toHaveLength(1);
    // A confirmed missing Claude conversation gets one plain line (#1308).
    const notice = h.adapter.sendMessage.mock.calls.find(([, text]) => text.includes("saved conversation"))?.[1];
    expect(notice).toBe("The saved conversation was missing, so a fresh conversation is starting without the earlier context.");
    expect(h.store.get(h.record.id)).toMatchObject({ agentId: "claude", acpSessionId: replacementId,
      repoPath: "/synthetic", configJson: originalConfig });
    expect(h.store.get("discord:unrelated")).toEqual(unrelated);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", acpSessionId: replacementId,
      promptStarted: true, deliveryDone: true, outcome: { status: "completed", output: "CLAUDE_FRESH_1121" } });
    expect(h.store.getInbound("1")?.state).toBe("completed");
    expect(h.adapter.sendMessage.mock.calls.filter(([, text]) => text === "CLAUDE_FRESH_1121")).toHaveLength(1);
  });

  it.each([
    { location: "remote-one", notice: undefined },
    { location: "local", notice: "Model fallback: original → sibling; capability unknown; price unknown." },
  ])("#467/#575 adopts $location bridge result after Seam restart without resubmitting", async ({ location, notice }) => {
    const h = setup();
    h.router.releaseRecoveryRuntime.mockImplementation((_id, _runtime, retainChild) => retainChild === true);
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("pre-restart-owner");
    const attempt = attempts.claim({
      id: "inbound-1",
      target: "worker",
      prompt: "ORIGINAL DISPOSABLE WORK",
      session: "live",
      kind: "parked",
      createdUtc: new Date().toISOString(),
    }, "synthetic-identity", "pre-restart-owner", "inbound");
    attempts.bind(attempt, "recorded-acp");
    attempts.bindStatusCard(attempt, {
      channelId: "worker",
      messageId: "persisted-panel",
    });
    attempts.startPrompt(attempt);
    expect(attempts.recordRemoteRecovery(attempt, {
      version: 1,
      location,
      slot: 6,
      submissionId: "submission-6",
      acpSessionId: "recorded-acp",
      delegatedUtc: "2026-09-22T12:00:00.000Z",
      ...(notice ? { modelFallbackNotice: notice } : {}),
    })).toBe(true);
    expect(attempts.suspendBoot("pre-restart-owner")).toBe(1);

    const adopted = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> };
    adopted.kill = vi.fn();
    adopted.detach = vi.fn();
    const mux = {
      sendCmd: vi.fn(async () => ({ health: [{
        slot: 6,
        alive: true,
        recovery: {
          version: 1,
          owner: "bridge",
          submissionId: "submission-6",
          acpSessionId: "recorded-acp",
          rung: 1,
          phase: "succeeded",
          retry: 1,
          budget: 3,
          remaining: 2,
          disposition: "none",
          terminalReason: "completed",
          updatedUtc: "2026-09-22T12:01:00.000Z",
        },
      }] })),
      adopt: vi.fn(() => {
        queueMicrotask(() => adopted.emit("remoteRecoveryResult", {
          version: 1,
          submissionId: "submission-6",
          acpSessionId: "recorded-acp",
          status: "completed",
          text: "result completed while Seam was restarting",
          stopReason: "end_turn",
          finishedUtc: "2026-09-22T12:01:00.000Z",
        }));
        return adopted;
      }),
    };
    const bridgeHub = { muxFor: (requested: string) => requested === location ? mux : undefined,
      slotHealthFor: () => [] };

    const restarted = h.make(bridgeHub);
    await restarted.recoverInterruptedTurns();
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));

    expect(mux.adopt).toHaveBeenCalledWith(6, { allowAppTraffic: true });
    expect(h.router.adoptRecoveryRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ id: "discord:worker" }), adopted, "recorded-acp",
      undefined, "submission-6", location, undefined
    );
    expect(h.runtime.prompt).not.toHaveBeenCalled();
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(1);
    const output = `${notice ? `${notice}\n\n` : ""}result completed while Seam was restarting`;
    expect(h.adapter.sendMessage.mock.calls[0]?.[1]).toBe(output);
    expect(attempts.get("inbound-1")).toMatchObject({
      state: "completed",
      deliveryDone: true,
      outcome: { output },
    });
    expect(h.store.getInbound("1")?.state).toBe("completed");
    await vi.waitFor(() => expect(h.router.releaseRecoveryRuntime).toHaveBeenCalledWith(
      "discord:worker", h.router.adoptRecoveryRuntime.mock.results[0].value, true
    ));
    expect(adopted.kill).not.toHaveBeenCalled();
    expect(adopted.detach).not.toHaveBeenCalled();
    expect(mux.adopt).toHaveBeenCalledTimes(1);
    expect(h.router.adoptRecoveryRuntime).toHaveBeenCalledTimes(1);
    expect(h.router.getOrStartRuntime).not.toHaveBeenCalled();
    expect(h.adapter.editPanel).toHaveBeenCalledWith(
      { channel: { platform: "discord", id: "worker" }, id: "persisted-panel" },
      expect.objectContaining({ title: "Done", fields: expect.arrayContaining([{ name: "Action", value: "end_turn", inline: true }]) })
    );
    // The restart path owns delivery, settlement, and the original card.
  });

  it("#702 resumes adopted text and tool status without replaying acknowledged output", async () => {
    const h = setup();
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("pre-restart-owner");
    const attempt = attempts.claim({
      id: "inbound-1",
      target: "worker",
      prompt: "ORIGINAL DISPOSABLE WORK",
      session: "live",
      kind: "parked",
      createdUtc: new Date().toISOString(),
    }, "synthetic-identity", "pre-restart-owner", "inbound");
    attempts.bind(attempt, "recorded-acp");
    attempts.bindStatusCard(attempt, { channelId: "worker", messageId: "persisted-panel" });
    attempts.startPrompt(attempt);
    expect(attempts.recordRemoteRecovery(attempt, {
      version: 1,
      location: "remote-one",
      slot: 6,
      submissionId: "submission-6",
      acpSessionId: "recorded-acp",
      delegatedUtc: "2026-09-22T12:00:00.000Z",
    })).toBe(true);
    attempts.prepareStreamDelivery(attempt, "worker", "before restart", 0);
    attempts.acknowledgeStreamDelivery(attempt, 0);
    expect(attempts.suspendBoot("pre-restart-owner")).toBe(1);

    const alreadyVisible = "before restart\n\n";
    const resumedFirst = `${"A".repeat(2100)}\n\n`;
    const resumedLast = `${"B".repeat(2200)} done`;
    const resumedText = resumedFirst + resumedLast;
    const adopted = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> };
    adopted.kill = vi.fn();
    adopted.detach = vi.fn();
    const mux = {
      sendCmd: vi.fn(async () => ({ health: [{
        slot: 6,
        alive: true,
        outputAckedThrough: 41,
        recovery: {
          version: 1,
          owner: "bridge",
          submissionId: "submission-6",
          acpSessionId: "recorded-acp",
          rung: 1,
          phase: "executing",
          retry: 0,
          budget: 3,
          remaining: 3,
          disposition: "none",
          updatedUtc: "2026-09-22T12:01:00.000Z",
        },
      }] })),
      adopt: vi.fn(() => {
        queueMicrotask(async () => {
          await h.emitRecovery({ kind: "agent-text", text: resumedFirst });
          await h.emitRecovery({ kind: "tool-start", toolCallId: "tool-1", title: "Read file" });
          await h.emitRecovery({ kind: "tool-update", toolCallId: "tool-1", status: "completed" });
          await h.emitRecovery({ kind: "agent-text", text: resumedLast });
          adopted.emit("remoteRecoveryResult", {
            version: 1,
            submissionId: "submission-6",
            acpSessionId: "recorded-acp",
            status: "completed",
            text: alreadyVisible + resumedText,
            stopReason: "end_turn",
            finishedUtc: "2026-09-22T12:02:00.000Z",
          });
        });
        return adopted;
      }),
    };
    const visible: string[] = [];
    const history = discordHistory();
    h.adapter.sendMessage.mockImplementation(async (channel: any, text: string) => {
      visible.push(text);
      return { channel, id: history.post(channel.id, { content: text }) };
    });
    h.adapter.findMessageByNonce.mockImplementation(history.find);
    const restarted = h.make({
      muxFor: (requested: string) => requested === "remote-one" ? mux : undefined,
      slotHealthFor: () => [],
    });

    await restarted.recoverInterruptedTurns();
    await vi.waitFor(() => expect(attempts.get("inbound-1")?.state).toBe("completed"));
    // Completion is recorded before delivery and the final card. The adoption
    // holds this channel until both are done and its ownership is released.
    await (restarted as any).queueOnChannel("worker", async () => {});

    expect(mux.adopt).toHaveBeenCalledWith(6, {
      allowAppTraffic: true,
      afterSeq: 41,
    });
    const expectedVisible: string[] = [];
    const expectedRenderer = new StreamingMessageRenderer(async (text) => {
      expectedVisible.push(text);
    });
    expectedRenderer.feed(resumedFirst);
    await expectedRenderer.flush();
    expectedRenderer.feed(resumedLast);
    await expectedRenderer.finalize();
    expect(visible).toEqual(expectedVisible);
    expect(visible).not.toContain(alreadyVisible);
    expect(visible.every((text) => text.length <= 1800)).toBe(true);
    expect(attempts.get("inbound-1")).toMatchObject({
      state: "completed",
      deliveryDone: true,
      deliveryPayload: { kind: "messages", texts: ["before restart", ...visible] },
      outcome: { output: alreadyVisible + resumedText },
    });
    expect(h.adapter.editPanel).toHaveBeenCalledWith(
      { channel: { platform: "discord", id: "worker" }, id: "persisted-panel" },
      expect.objectContaining({ description: expect.stringContaining("Read file") })
    );
    expect(h.adapter.editPanel).toHaveBeenLastCalledWith(
      { channel: { platform: "discord", id: "worker" }, id: "persisted-panel" },
      expect.objectContaining({ title: "Done", fields: expect.arrayContaining([{ name: "Action", value: "end_turn", inline: true }]) })
    );
  });

  // #536: deleting the inbound hook must lose the new snapshot, not silently pass on the initial intent alone.
  it("records inbound submission observations on the existing receipt", async () => {
    const h = setup();
    h.runtime.prompt.mockImplementation((async (...args: any[]) => {
      const evidence = args[2].submissionEvidence;
      expect(h.store.turnAttempts.get("inbound-1")!.submissions).toMatchObject([{ id: evidence.id, phase: "intent" }]);
      await h.evidence({ ...evidence, revision: 1, phase: "rpc_invoked", outcome: "completed" });
      return { stopReason: "end_turn" };
    }) as any);
    await h.run();
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed",
      submissions: [{ phase: "rpc_invoked", outcome: "completed", acceptance: { state: "unknown" } }] });
  });
  it("#545 records an inbound fallback without changing successful settlement", async () => {
    const h = setup();
    h.runtime.prompt.mockImplementation(async () => {
      await h.fallback("unimplemented");
      await h.emit("stdout answer");
      return { stopReason: "end_turn" };
    });
    await h.run();
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed",
      stdoutFallback: { count: 1, reasons: { unimplemented: 1 } } });
  });
  it("does not let a stale epoch or superseded invocation release input", () => {
    const h = setup();
    expect(h.store.releaseUnstartedInbound("1", 1, new Date().toISOString())).toBe(false);
    expect(h.store.getInbound("1")?.state).toBe("running");
    expect(h.store.releaseUnstartedInbound("1", 0, new Date().toISOString())).toBe(true);
    h.store.claimInbound("1", 2, new Date().toISOString());
    const old = h.store.getInbound("1")!;
    h.store.admitInbound({ ...old, messageId: "2", text: "replacement" });
    expect(h.store.releaseUnstartedInbound("1", 2, new Date().toISOString())).toBe(false);
    expect(h.store.getInbound("1")?.state).toBe("completed");
    expect(h.store.getInbound("2")?.state).toBe("pending");
  });

  it.each(["active", "suspended", "completed", "cancelled"] as const)("never releases input owned by an existing %s attempt", state => {
    const h = setup();
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("synthetic-owner");
    const a = attempts.claim({ id: "inbound-1", target: "worker", prompt: "synthetic",
      session: "live", kind: "parked", createdUtc: new Date().toISOString() }, "synthetic-identity", "synthetic-owner", "inbound");
    if (state === "suspended") attempts.suspendBoot("synthetic-owner");
    if (state === "completed") attempts.complete(a, { id: a.id, target: "worker", status: "completed", finishedUtc: new Date().toISOString() });
    if (state === "cancelled") attempts.cancel(a.id);
    expect(h.store.releaseUnstartedInbound("1", 0, new Date().toISOString())).toBe(false);
    // Cancelling a turn closes its admission; nothing returns it to pending.
    expect(h.store.getInbound("1")?.state).toBe(state === "cancelled" ? "completed" : "running");
    expect(attempts.get(a.id)?.state).toBe(state);
  });

  it("retains a recovered pre-attempt setup failure without a retry loop", async () => {
    const h = setup();
    h.store.admitInbound({ ...h.store.getInbound("1")!, messageId: "2", text: "never submitted" });
    vi.spyOn(h.router, "ensureSessionRecord").mockImplementationOnce(() => { throw new Error("synthetic recovery setup failure"); });
    await h.orch.recoverInterruptedTurns();
    await (h.orch as any).channelQueues.get("worker");
    expect(h.store.getInbound("2")).toMatchObject({ state: "pending", queueEpoch: null });
    expect(h.store.turnAttempts.get("inbound-2")).toBeNull();
    expect(h.runtime.prompt).not.toHaveBeenCalled();
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();
  });

  it.each(["record", "config", "read-config"])("retains admitted input after pre-attempt %s failure and starts it once on recovery", async stage => {
    const h = setup();
    const record = h.router.ensureSessionRecord();
    if (stage === "record") vi.spyOn(h.router, "ensureSessionRecord")
      .mockReturnValueOnce(record).mockImplementationOnce(() => { throw new Error("synthetic pre-attempt failure"); });
    if (stage === "config") vi.spyOn(h.router, "describeConfig")
      .mockImplementationOnce(() => { throw new Error("synthetic pre-attempt failure"); });
    if (stage === "read-config") {
      const readConfig = h.store.readConfig.bind(h.store);
      let failed = false;
      vi.spyOn(h.store, "readConfig").mockImplementation(record => {
        if (!failed && h.store.getInbound("2")) {
          failed = true;
          throw new Error("synthetic pre-attempt failure");
        }
        return readConfig(record);
      });
    }
    const msg = { messageId: "2", channel: { platform: "discord", id: "worker" },
      authorId: "user", authorIsBot: false, text: "NEW NEVER-SUBMITTED DISPOSABLE WORK" };
    await (h.orch as any).handleIncomingMessage(msg);
    expect(h.store.getInbound("2")).toMatchObject({ state: "pending", queueEpoch: null, text: msg.text });
    expect(h.store.turnAttempts.get("inbound-2")).toBeNull();
    expect(h.runtime.prompt).not.toHaveBeenCalled();
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();
    h.runtime.prompt.mockImplementationOnce(async () => ({ stopReason: "end_turn" }));
    const next = h.make();
    await next.recoverInterruptedTurns();
    await (next as any).channelQueues.get("worker");
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(h.runtime.prompt.mock.calls[0]?.[0]).toContain(msg.text);
    expect(h.store.turnAttempts.get("inbound-2")).toMatchObject({ state: "completed", promptStarted: true });
    expect(h.store.getInbound("2")?.state).toBe("completed");
  });

  it("retains the inbound execution and marker on cutoff, then submits only continue to the same ACP", async () => {
    const h = setup();
    // In-process boot simulation; real PID retirement has separate offline tests.
    simulateRetiredOwnerProcess();
    const first = h.run(); await h.started;
    h.orch.suspendForRestart(); h.release();
    await expect(first).rejects.toMatchObject({ name: "DispatchSuspendedError", suspension: "shutdown" });
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "suspended", promptStarted: true, acpSessionId: "recorded-acp" });
    expect((await listLiveMarkers(h.dir))[0]).toMatchObject({ inboundMessageId: "1", promptStarted: true });
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();
    h.runtime.prompt.mockImplementationOnce(async () => { await h.emit("final answer"); return { stopReason: "end_turn" }; });
    await h.run(h.make());
    expect(String(h.runtime.prompt.mock.calls[1]?.[0]).startsWith("continue\n")).toBe(true);
    expect(String(h.runtime.prompt.mock.calls[1]?.[0])).toContain("The process restarted while the turn was in flight.");
    expect(String(h.runtime.prompt.mock.calls[1]?.[0])).not.toContain("NEW NEVER-SUBMITTED");
    expect(h.router.getOrStartRuntime.mock.calls.at(-1)?.[1]).toEqual({ resumeSessionId: "recorded-acp" });
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", generation: 2, deliveryDone: true });
    // Protects the durable card binding: deleting it posts a replacement panel
    // after restart and leaves the original admission card permanently amber.
    expect(h.adapter.sendPanel).toHaveBeenCalledTimes(1);
    expect(await listLiveMarkers(h.dir)).toEqual([]);
  });

  it.each([false, true])("a missing retained auth owner continues only after acceptance (accepted at boot=%s)", async accepted => {
    const h = setup();
    simulateRetiredOwnerProcess();
    const first = h.run();
    await h.started;
    const attempt = h.store.turnAttempts.get("inbound-1")!;
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "local", slot: 19,
      submissionId: "auth-submission", acpSessionId: "recorded-acp", delegatedUtc: attempt.createdUtc });
    h.orch.suspendForRestart();
    h.release();
    await expect(first).rejects.toMatchObject({ name: "DispatchSuspendedError", suspension: "shutdown" });
    h.store.turnAttempts.markStalled(attempt.id, accepted ? REAUTH_COMPLETED_TEXT : REAUTH_WAITING_TEXT);
    h.runtime.prompt.mockClear();
    h.router.getOrStartRuntime.mockClear();
    h.runtime.prompt.mockImplementationOnce(async () => ({ stopReason: "end_turn" }));
    const mux = { sendCmd: vi.fn(async () => ({ health: [] })), sendFrame: vi.fn() };
    const next = h.make({ isBridgeReady: () => true, muxFor: () => mux, slotHealthFor: () => [], onBridgeReady: () => () => {} });
    const resume = vi.spyOn(next, "resumeTurnManually");
    await next.recoverInterruptedTurns();
    await next.reconcileRemoteRecoveries();
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
    if (!accepted) {
      expect(h.store.turnAttempts.get(attempt.id)).toMatchObject({ state: "suspended", generation: 1,
        stalledReason: REAUTH_WAITING_TEXT, acpSessionId: "recorded-acp", outcome: null });
      expect(h.runtime.prompt).not.toHaveBeenCalled();
      expect(h.router.getOrStartRuntime).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      expect(acceptReauthWait(h.store.turnAttempts, attempt.id)).not.toBeNull();
      await (next as any).continueSuspendedTurn(attempt.id, true);
    }
    await vi.waitFor(() => expect(h.store.turnAttempts.get(attempt.id)?.state).toBe("completed"));
    await next.reconcileRemoteRecoveries();
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(h.runtime.prompt.mock.calls[0]?.[0]).toMatch(/^continue\n/);
    expect(h.runtime.prompt.mock.calls[0]?.[0]).toContain("> ORIGINAL DISPOSABLE WORK");
    expect(h.router.getOrStartRuntime.mock.calls[0]?.[1]).toEqual({ resumeSessionId: "recorded-acp" });
    expect(h.store.turnAttempts.get(attempt.id)).toMatchObject({ generation: 2, acpSessionId: "recorded-acp",
      outcome: { status: "completed" } });
    expect(mux.sendFrame).not.toHaveBeenCalled();
    next.suspendForRestart();
  });

  it("a queued accepted continuation released at cutoff leaves admission, generation and cause unchanged", async () => {
    const h = setup();
    const first = h.run();
    await h.started;
    const attempt = h.store.turnAttempts.get("inbound-1")!;
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "local", slot: 19,
      submissionId: "auth-submission", acpSessionId: "recorded-acp", delegatedUtc: attempt.createdUtc });
    h.orch.suspendForRestart();
    h.release();
    await expect(first).rejects.toMatchObject({ name: "DispatchSuspendedError", suspension: "shutdown" });
    h.store.turnAttempts.markStalled(attempt.id, REAUTH_COMPLETED_TEXT);
    const next = h.make();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const adoption = (next as any).queueOnChannel("worker", () => held);
    (next as any).remoteAdoptionWaiters.set(attempt.id, release);
    const pending = h.store.recoverInboundChannel("worker", new Date().toISOString())!;
    const before = h.store.turnAttempts.get(attempt.id)!;
    const admission = h.store.getInbound("1");
    const queued = (next as any).startRecoveredInbound(pending);
    next.suspendForRestart();
    await adoption;
    await queued;
    expect(h.store.turnAttempts.get(attempt.id)).toEqual(before);
    expect(h.store.getInbound("1")).toEqual(admission);
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    await expect(h.run(next)).rejects.toMatchObject({ suspension: "shutdown" });
    expect(h.store.turnAttempts.get(attempt.id)).toMatchObject({
      state: before.state, generation: before.generation, ownerBoot: before.ownerBoot,
      stalledReason: before.stalledReason, stalledUtc: before.stalledUtc,
      acpSessionId: before.acpSessionId, remoteRecovery: before.remoteRecovery,
      outcome: before.outcome,
    });
    expect(h.store.getInbound("1")).toEqual(admission);
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
  });

  it("projects a terminal durable outcome onto its persisted card with no live panel", async () => {
    const h = setup();
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("pre-restart-owner");
    const attempt = attempts.claim({
      id: "inbound-1",
      target: "worker",
      prompt: "ORIGINAL DISPOSABLE WORK",
      session: "live",
      kind: "parked",
      createdUtc: new Date().toISOString(),
    }, "synthetic-identity", "pre-restart-owner", "inbound");
    (attempts as unknown as {
      bindStatusCard(a: typeof attempt, ref: { channelId: string; messageId: string }): void;
    }).bindStatusCard(attempt, { channelId: "worker", messageId: "persisted-panel" });
    expect(attempts.complete(attempt, {
      id: attempt.id,
      target: "worker",
      status: "completed",
      stopReason: "end_turn",
      finishedUtc: new Date().toISOString(),
    })).toBe(true);
    attempts.markDeliveryDone(attempt.id);
    h.adapter.sendPanel.mockClear();
    h.adapter.editPanel.mockClear();

    await h.make().recoverInterruptedTurns();

    // Protects the restart-only route from depending on an in-memory
    // TurnStatus: the new process did not create a panel, yet the exact
    // persisted Discord message received the ledger's immutable outcome.
    expect(h.adapter.sendPanel).not.toHaveBeenCalled();
    expect(h.adapter.editPanel).toHaveBeenCalledWith(
      { channel: { platform: "discord", id: "worker" }, id: "persisted-panel" },
      expect.objectContaining({ title: "Done", fields: expect.arrayContaining([{ name: "Action", value: "end_turn", inline: true }]) })
    );
    expect(h.store.getInbound("1")?.state).toBe("completed");
  });

  it("does not transparently replay an owned original prompt on transport failure", async () => {
    const h = setup(); const first = h.run(); await h.started; h.release(); await first;
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", outcome: { status: "failed" } });
  });

  it("records a visible terminal outcome when a #308 rule refuses after claim", async () => {
    const h = setup();
    const refusal =
      'Refused: agent "codex" cannot run in channel "worker" because its channel rule is unreadable.';
    h.router.getOrStartRuntime.mockRejectedValueOnce(new Error(refusal));

    await h.run();

    expect(h.runtime.prompt).not.toHaveBeenCalled();
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({
      state: "completed",
      promptStarted: false,
      outcome: { status: "failed", error: refusal },
    });
    expect(h.adapter.sendMessage).toHaveBeenCalledWith(expect.anything(),
      `The turn failed before its response was delivered. ${refusal}`);
    // Removing executeIncomingMessage's owned-error completion leaves this
    // claimed turn active with no visible refusal until a future restart.
  });

  const CODEX_FULL = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
  it.each([
    ["Claude", new Error("Internal error: Prompt is too long")],
    // What codex-acp 2.7.0 and 2.17.0 report: a structured failure, classified by kind.
    ["Codex", (() => {
      const error = sessionFailureError({ _meta: { jetbrains: { air: { sessionFailure: {
        id: "f", category: "limit", severity: "error", title: CODEX_FULL, actions: ["new_session"] } } } } })!;
      attachErrorClassification(error, classifyCodexError(error));
      return error;
    })()],
  ])("tells a person what %s said and how to get past a too-long conversation", async (_agent, failure) => {
    const h = setup();
    const repair = vi.fn();
    Object.assign(h.router, { invalidate: vi.fn(async () => {}), getProfile: () => ({ sessionManager: { repairSession: repair } }) });
    h.runtime.prompt.mockRejectedValueOnce(failure);

    await h.run();

    expect(h.adapter.sendMessage).toHaveBeenCalledWith(expect.anything(),
      `The turn failed before its response was delivered. ${failure.message}\n` +
      "This conversation is too long for the model. `/seam config reset` starts this thread over without its history.");
    expect(repair).not.toHaveBeenCalled();
    expect(h.router.invalidate).not.toHaveBeenCalled();
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("recorded-acp");
  });

  it.each([
    ["a 400", Object.assign(new Error("API Error: 400 bad request"), { code: 400 })],
    ["a too-long conversation", new Error("Internal error: Prompt is too long")],
    ["an oversized image", new Error("At least one of the image dimensions exceeds the dimension limit")],
  ])("keeps the conversation when a turn with no attempt fails with %s", async (_label, failure) => {
    const h = setup();
    const invalidate = vi.fn(async () => {});
    const repair = vi.fn();
    Object.assign(h.router, { invalidate, getProfile: () => ({ sessionManager: { repairSession: repair } }) });
    h.runtime.prompt.mockRejectedValueOnce(failure);

    await (h.orch as any).handleIncomingMessageInner({ channel: { platform: "discord", id: "worker" },
      authorId: "user", authorIsBot: false, text: "SYNTHETIC OPENING TURN" });

    expect(invalidate).not.toHaveBeenCalled();
    expect(repair).not.toHaveBeenCalled();
    expect(h.adapter.sendMessage).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(failure.message));
  });

  it("posts nothing after a Stop ends a turn with no attempt", async () => {
    const h = setup();
    Object.assign(h.router, { abortTurn: vi.fn(async () => "cancelled") });
    let fail!: (error: Error) => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    h.runtime.prompt.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; entered(); }));
    const turn = (h.orch as any).handleIncomingMessageInner({ channel: { platform: "discord", id: "worker" },
      authorId: "user", authorIsBot: false, text: "SYNTHETIC OPENING TURN" });
    await waiting;

    await h.orch.cancelChannel({ platform: "discord", id: "worker" });
    // A Stop during a retry wait surfaces the error that was being retried.
    fail(new Error("API Error: 529 overloaded"));
    await turn;

    expect(h.adapter.sendMessage.mock.calls.filter(([, text]) => text.includes("turn failed"))).toEqual([]);
  });

  it("redacts the provider's text and keeps it from mentioning a Google Chat space", () => {
    const text = turnFailedMessage(new Error(
      "prompt is too long <users/all> at https://example.invalid/?key=abcdef123456"), "google-chat");
    expect(text).not.toContain("<users/");
    expect(text).not.toContain("abcdef123456");
    expect(text).toContain("`/new` starts a fresh one.");
  });

  it("shows the complete native overflow cause in the Failed card and follow-up without retrying", async () => {
    const h = setup();
    const message = "Internal error: native AGY output_overflow: StreamAgentStateUpdates frame 64.0 MiB exceeds 64.0 MiB limit";
    const overflow = { limit: "StreamAgentStateUpdates frame", limitBytes: 67_108_864, observedBytes: 67_108_865 };
    h.runtime.prompt.mockRejectedValueOnce(Object.assign(new Error(message), {
      data: { agentId: "agy", errorKind: "output_overflow", code: "output_overflow", overflow },
    }));

    await h.run();

    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(h.adapter.editPanel).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      title: "Failed", fields: expect.arrayContaining([{ name: "Action", value: message, inline: true }]),
    }));
    expect(h.adapter.sendMessage).toHaveBeenCalledWith(expect.anything(),
      `The turn failed before its response was delivered. ${message}`);
    expect(h.adapter.sendMessage.mock.calls.filter(([, text]) => text.includes("Retrying"))).toEqual([]);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: true,
      outcome: { status: "failed", error: message } });
  });

  it("captured output beats cutoff while delivery is held and never pays for a second turn", async () => {
    const h = setup();
    let release!: () => void; let entered!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    h.runtime.prompt.mockImplementationOnce(async () => { await h.emit("finished answer"); return { stopReason: "end_turn" }; });
    h.adapter.sendMessage.mockImplementationOnce(async channel => { entered(); await gate; return { channel, id: "sent" }; });
    const first = h.run(); await started;
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: false });
    h.orch.suspendForRestart(); release(); await first;
    h.adapter.findMessageByNonce.mockResolvedValueOnce({
      status: "found",
      message: { channel: { platform: "discord", id: "worker" }, id: "sent" },
    });
    await h.run(h.make());
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    // Protects the send/SQLite-ack crash window; deleting nonce lookup causes a
    // second visible result despite Discord already accepting the first.
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("recovers captured output after a delivery failure without provider reentry", async () => {
    const h = setup();
    h.runtime.prompt.mockImplementationOnce(async () => { await h.emit("saved answer"); return { stopReason: "end_turn" }; });
    h.adapter.sendMessage.mockRejectedValue(new Error("synthetic Discord outage"));
    await h.run().catch(() => {});
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: false });
    h.adapter.sendMessage.mockImplementation(async channel => ({ channel, id: "recovered" }));
    await h.make().recoverInterruptedTurns();
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(h.adapter.sendMessage.mock.calls.at(-1)?.[1]).toBe("saved answer");
    expect(h.store.getInbound("1")?.state).toBe("completed");
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    const firstDelivery = h.adapter.sendMessage.mock.calls[0]?.[2];
    const replayDelivery = h.adapter.sendMessage.mock.calls.at(-1)?.[2];
    // Protects server-side dedup on the lookup/replay race; deleting this
    // equality reintroduces at-least-once duplicate delivery.
    expect(replayDelivery).toEqual(firstDelivery);
    expect(replayDelivery).toMatchObject({ enforceNonce: true });
  });

  it.each([true, false])("recovers an undelivered inbound reply after reopen (cancelled=%s)", async cancelled => {
    const h = setup();
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("old-owner");
    const attempt = attempts.claim({ id: "inbound-1", target: "worker", prompt: "original request",
      session: "live", kind: "parked", createdUtc: new Date().toISOString() },
    "synthetic-identity", "old-owner", "inbound");
    attempts.complete(attempt, { id: attempt.id, target: "worker", status: "completed",
      output: "completed but undelivered", finishedUtc: new Date().toISOString() });
    const receipt = attempts.prepareDelivery(attempt.id, "worker", {
      kind: "message", text: "completed but undelivered",
    });
    if (cancelled) expect(await h.orch.cancelTurnManually(attempt.id)).toContain("Cancelled retained output");
    expect(h.store.getInbound("1")?.state).toBe("running");

    await h.reopen().recoverInterruptedTurns();

    expect(h.store.getInbound("1")?.state).toBe("completed");
    expect(h.store.turnAttempts.get(attempt.id)).toMatchObject({ state: "completed",
      deliveryDone: !cancelled, deliveryAbandonedReason: cancelled ? "cancelled by operator" : null });
    expect(h.adapter.findMessageByNonce).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    if (!cancelled) expect(h.adapter.sendMessage).toHaveBeenCalledWith(
      { platform: "discord", id: "worker" }, "completed but undelivered",
      { nonce: receipt.nonce, enforceNonce: true });

    await h.reopen().recoverInterruptedTurns();

    expect(h.adapter.findMessageByNonce).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    expect(h.adapter.sendFile).not.toHaveBeenCalled();
    expect(h.runtime.prompt).not.toHaveBeenCalled();
  });

  it("#702 splits an existing oversized recorded payload during boot replay", async () => {
    const h = setup();
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("old-owner");
    const attempt = attempts.claim({
      id: "inbound-1", target: "worker", prompt: "legacy", session: "live",
      kind: "parked", createdUtc: new Date().toISOString(),
    }, "synthetic-identity", "old-owner", "inbound");
    const body = `${"first paragraph. ".repeat(160)}\n\n${"second paragraph. ".repeat(160)}`;
    attempts.complete(attempt, {
      id: attempt.id,
      target: "worker",
      status: "completed",
      output: body,
      finishedUtc: new Date().toISOString(),
    });
    attempts.prepareDelivery(attempt.id, "worker", { kind: "message", text: body });
    h.adapter.findMessageByNonce.mockResolvedValue({ status: "absent" });
    const sent: Array<{ text: string; nonce?: string }> = [];
    h.adapter.sendMessage.mockImplementation(async (channel: any, text: string, delivery?: { nonce?: string }) => {
      sent.push({ text, nonce: delivery?.nonce });
      return { channel, id: `replayed-${sent.length}` };
    });

    await h.make().recoverInterruptedTurns();

    expect(sent.length).toBeGreaterThan(1);
    expect(sent.map(({ text }) => text)).toEqual(await streamingMessageChunks(body));
    expect(sent.every(({ text }) => text.length <= 1800)).toBe(true);
    expect(new Set(sent.map(({ nonce }) => nonce)).size).toBe(sent.length);
    expect(attempts.get(attempt.id)?.deliveryDone).toBe(true);
    expect(h.runtime.prompt).not.toHaveBeenCalled();
  });

  it("#702 replays only missing chunks from a partially accepted payload", async () => {
    const h = setup();
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("old-owner");
    const attempt = attempts.claim({
      id: "inbound-1", target: "worker", prompt: "legacy", session: "live",
      kind: "parked", createdUtc: new Date().toISOString(),
    }, "synthetic-identity", "old-owner", "inbound");
    const body = `${"accepted prefix. ".repeat(150)}\n\n${"missing suffix. ".repeat(150)}`;
    attempts.complete(attempt, {
      id: attempt.id,
      target: "worker",
      status: "completed",
      output: body,
      finishedUtc: new Date().toISOString(),
    });
    attempts.prepareDelivery(attempt.id, "worker", { kind: "message", text: body });
    const chunks = await streamingMessageChunks(body);
    h.adapter.findMessageByNonce
      .mockResolvedValueOnce({
        status: "found",
        message: { channel: { platform: "discord", id: "worker" }, id: "accepted" },
      })
      .mockResolvedValue({ status: "absent" });
    const sent: string[] = [];
    h.adapter.sendMessage.mockImplementation(async (channel: any, text: string) => {
      sent.push(text);
      return { channel, id: `replayed-${sent.length}` };
    });

    await h.make().recoverInterruptedTurns();

    expect(h.adapter.findMessageByNonce).toHaveBeenCalledTimes(chunks.length);
    expect(sent).toEqual(chunks.slice(1));
    expect(attempts.get(attempt.id)?.deliveryDone).toBe(true);
    expect(h.runtime.prompt).not.toHaveBeenCalled();
  });

  const LINE = "line before restart";
  const FAILED = "The turn failed before its response was delivered.";
  const RECONNECTED = "🔌 Reconnected to session";

  /** A line is streamed, the controller restarts, and the next one continues the turn. */
  async function lineThenRestart(h: ReturnType<typeof setup>, silent: boolean) {
    simulateRetiredOwnerProcess();
    const first = h.run(); await h.started;
    await h.emit(LINE);
    await h.event({ kind: "tool-start", toolCallId: "tool", title: "Tool" }).catch(() => {});
    h.orch.suspendForRestart(); h.release();
    await expect(first).rejects.toMatchObject({ suspension: "shutdown" });
    h.runtime.prompt.mockImplementationOnce(async () => {
      if (!silent) await h.emit("final answer");
      return { stopReason: "end_turn" };
    });
    await h.run(h.make());
    return h.store.turnAttempts.get("inbound-1")!;
  }
  const posted = (h: ReturnType<typeof setup>) => h.adapter.sendMessage.mock.calls.map(call => call[1]);

  it.each([false, true])("says nothing failed under a resumed reply with no history access (silent: %s)", async (silent) => {
    const h = setup();
    vi.spyOn(h.store.turnAttempts, "acknowledgeStreamDelivery").mockImplementationOnce(() => {});
    h.adapter.findMessageByNonce.mockResolvedValue({ status: "indeterminate",
      reason: "Google Chat nonce lookup is unsupported until history access is configured" });
    const attempt = await lineThenRestart(h, silent);
    expect(posted(h)).toEqual([LINE, RECONNECTED, silent ? FAILED : "final answer"]);
    expect(attempt.statusCardState?.status.input.state).toBe(silent ? "Failed" : "Done");
    expect(attempt.deliveryUncertainReason).toContain("unsupported until history access");
    await h.make().recoverInterruptedTurns();
    expect(posted(h)).toHaveLength(3);
    expect(h.store.getInbound("1")?.state).toBe("completed");
  });

  it.each([false, true])("a later start after a visible reply only sends the missing line (it goes through: %s)", async (recovers) => {
    const h = setup();
    let failing = true;
    const arrived = new Set<string>();
    h.adapter.sendMessage.mockImplementation(async (channel: any, text: string, delivery?: { nonce?: string }) => {
      if (failing && text === LINE) throw new Error("fixture send failure");
      if (delivery?.nonce) arrived.add(delivery.nonce);
      return { channel, id: "message" };
    });
    h.adapter.findMessageByNonce.mockImplementation((async (_channel: unknown, nonce: string) => arrived.has(nonce)
      ? { status: "found", message: { channel: { platform: "discord", id: "worker" }, id: "message" } }
      : { status: "absent" }) as never);
    const attempt = await lineThenRestart(h, false);
    expect(posted(h)).not.toContain(FAILED);
    expect(attempt.statusCardState?.status.input.state).toBe("Done");
    expect(attempt.deliveryDone).toBe(false);
    failing = !recovers;
    const before = posted(h).length;
    await h.make().recoverInterruptedTurns();
    // A send that fails again is still a call; what arrives is the line alone.
    expect(posted(h).slice(before)).toEqual([LINE]);
    const after = h.store.turnAttempts.get("inbound-1")!;
    expect(after.deliveryDone).toBe(recovers);
    expect(after.statusCardState?.status.input.state).toBe("Done");
  });

  it("confirms a Discord-accepted nonce after crashing before delivery acknowledgments", async () => {
    const h = setup();
    h.runtime.prompt.mockImplementationOnce(async () => {
      await h.emit("accepted exactly once");
      return { stopReason: "end_turn" };
    });
    vi.spyOn(h.store.turnAttempts, "acknowledgeStreamDelivery").mockImplementationOnce(() => {});
    const realMark = h.store.turnAttempts.markDeliveryDone.bind(h.store.turnAttempts);
    vi.spyOn(h.store.turnAttempts, "markDeliveryDone")
      .mockImplementationOnce(() => { throw new Error("synthetic crash after Discord accept"); })
      .mockImplementation(realMark);

    await expect(h.run()).rejects.toThrow("synthetic crash after Discord accept");
    const receipt = h.store.turnAttempts.get("inbound-1")!;
    expect(receipt).toMatchObject({
      state: "completed",
      deliveryDone: false,
      deliveryPayload: { kind: "messages", texts: ["accepted exactly once"], stream: { delivered: 0 } },
    });
    h.adapter.findMessageByNonce.mockResolvedValueOnce({
      status: "found",
      message: { channel: { platform: "discord", id: "worker" }, id: "accepted" },
    });

    await h.make().recoverInterruptedTurns();

    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(h.adapter.findMessageByNonce).toHaveBeenCalledWith(
      { platform: "discord", id: "worker" },
      receipt.deliveryNonce,
      expect.any(Number),
      // History has no nonce, so the lookup also carries what was posted.
      expect.objectContaining({ text: "accepted exactly once" })
    );
    // Protects against replay after Discord accepted but SQLite did not; if
    // deleted, this exact crash produces the duplicate described in #305.
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    expect(h.store.getInbound("1")?.state).toBe("completed");
  });

  it("explicitly abandons a legacy captured result that has no nonce receipt", async () => {
    const h = setup();
    const attempt = h.store.turnAttempts.get("inbound-1");
    expect(attempt).toBeNull();
    h.store.turnAttempts.registerOwner("legacy-boot");
    const legacy = h.store.turnAttempts.claim({
      id: "inbound-1", target: "worker", prompt: "legacy", session: "live",
      kind: "parked", createdUtc: new Date().toISOString(),
    }, "legacy-identity", "legacy-boot", "inbound");
    h.store.turnAttempts.complete(legacy, {
      id: legacy.id, target: "worker", status: "completed", output: "maybe sent",
      finishedUtc: new Date().toISOString(),
    });
    // Simulate a pre-#305 row: the migration defaults existing attempts to 0.
    (h.store as any).db.prepare("UPDATE turn_attempts SET delivery_protocol=0 WHERE id=?").run(legacy.id);

    await h.make().recoverInterruptedTurns();

    expect(h.store.turnAttempts.get(legacy.id)).toMatchObject({
      deliveryDone: false,
      deliveryAbandonedReason: expect.stringContaining("predates nonce-backed"),
    });
    expect(h.store.getInbound("1")?.state).toBe("completed");
    // Protects legacy users from an unprovable duplicate; deleting this check
    // turns old ambiguity into an unsolicited replay.
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();
  });

  it("retains an indeterminate Discord history search as visible uncertainty", async () => {
    const h = setup();
    h.runtime.prompt.mockImplementationOnce(async () => {
      await h.emit("accepted but too old to scan");
      return { stopReason: "end_turn" };
    });
    vi.spyOn(h.store.turnAttempts, "acknowledgeStreamDelivery").mockImplementationOnce(() => {});
    const realMark = h.store.turnAttempts.markDeliveryDone.bind(h.store.turnAttempts);
    vi.spyOn(h.store.turnAttempts, "markDeliveryDone")
      .mockImplementationOnce(() => { throw new Error("synthetic post-send crash"); })
      .mockImplementation(realMark);
    await h.run().catch(() => {});
    h.adapter.findMessageByNonce.mockResolvedValueOnce({
      status: "indeterminate",
      reason: "Discord nonce search exceeded 5000 messages",
    });

    const recovered = h.make();
    await recovered.recoverInterruptedTurns();
    const attempt = h.store.turnAttempts.get("inbound-1")!;
    expect(h.store.turnAttempts.isDeliveryProven(attempt.id)).toBe(false);
    expect(h.store.turnAttempts.isDeliveryDispositionTerminal(attempt.id)).toBe(true);
    expect(attempt.deliveryAbandonedReason).toBeNull();
    expect(attempt.deliveryUncertainReason).toBe("Discord nonce search exceeded 5000 messages");
    const inventory = await (recovered as any).collectInterruptedRows();
    // Protects operator visibility for bounded-search exhaustion; deleting it
    // turns a retained uncertainty into an invisible recurring warning.
    expect(inventory).toContainEqual(expect.objectContaining({
      id: "inbound-1",
      status: "interrupted",
      reason: "Discord nonce search exceeded 5000 messages",
    }));
    await h.make().recoverInterruptedTurns();
    // Protects the bounded refusal from repeated 5,000-message scans; deleting
    // the durable uncertain state re-runs the same inconclusive query each boot.
    expect(h.adapter.findMessageByNonce).toHaveBeenCalledTimes(1);
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("new user input durably cancels the old execution before its late outcome", async () => {
    const h = setup(); const first = h.run(); await h.started;
    const old = h.store.getInbound("1")!;
    h.store.admitInbound({ ...old, messageId: "2", text: "replacement", createdUtc: new Date().toISOString() });
    h.release();
    await expect(first).rejects.toMatchObject({ name: "DispatchSuspendedError", suspension: "superseded" });
    expect(h.store.turnAttempts.get("inbound-1")?.state).toBe("cancelled");
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();
    expect(h.store.getInbound("1")?.state).toBe("completed");
  });

  it("retains a suspended turn when its current thread ACP differs, without a prompt or load", async () => {
    const h = setup();
    simulateRetiredOwnerProcess();
    const first = h.run(); await h.started; h.orch.suspendForRestart(); h.release();
    await expect(first).rejects.toMatchObject({ name: "DispatchSuspendedError", suspension: "shutdown" });
    const current = h.router.ensureSessionRecord();
    h.router.ensureSessionRecord = () => ({ ...current, acpSessionId: "different-session" });
    await expect(h.run(h.make())).rejects.toMatchObject({ name: "DispatchSuspendedError" });
    expect(h.store.turnAttempts.get("inbound-1")?.state).toBe("suspended");
    expect(h.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(h.router.getOrStartRuntime).toHaveBeenCalledTimes(1);
  });

  it("captures a genuine initial-panel failure before any provider work", async () => {
    const h = setup();
    h.adapter.sendPanel.mockRejectedValueOnce(new Error("synthetic panel failure"));
    await expect(h.run()).rejects.toThrow("synthetic panel failure");
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", promptStarted: false, deliveryDone: false });
    expect(h.runtime.prompt).not.toHaveBeenCalled();
  });

  it("a failed durable completion write cannot announce a terminal outcome", async () => {
    const h = setup();
    h.runtime.prompt.mockImplementationOnce(async () => { await h.emit("must remain recoverable"); return { stopReason: "end_turn" }; });
    vi.spyOn(h.store.turnAttempts, "complete").mockImplementation(() => { throw new Error("synthetic SQLite failure"); });
    await expect(h.run()).rejects.toThrow("synthetic SQLite failure");
    expect(h.store.turnAttempts.get("inbound-1")?.state).toBe("active");
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();
    expect(await listLiveMarkers(h.dir)).toHaveLength(1);
  });
});

describe("#1326 a streamed reply across a controller restart", () => {
  const drain = async () => { for (let i = 0; i < 30; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const toolStart = { kind: "tool-start", toolCallId: "tool", title: "Read file" };
  const code = "```ts\nconst shown = 1;\n```\n";
  const attach = (name: string) => `\`\`\`seam-attach\n${name}\n\`\`\`\n`;

  /** A live turn streaming through the production path, until the test restarts it. */
  async function streaming() {
    const h = setup();
    const visible: string[] = [];
    const nonces = new Set<string>();
    h.adapter.sendMessage.mockImplementation(async (channel: any, text: string, delivery?: { nonce?: string }) => {
      if (!delivery?.nonce || !nonces.has(delivery.nonce)) visible.push(text);
      if (delivery?.nonce) nonces.add(delivery.nonce);
      return { channel, id: `sent-${visible.length}` };
    });
    h.adapter.findMessageByNonce.mockImplementation((async (channel: any, nonce: string) => nonces.has(nonce)
      ? { status: "found", message: { channel, id: "found" } } : { status: "absent" }) as any);
    const files: string[] = [];
    vi.spyOn(Orchestrator.prototype as any, "emitAttachFence").mockImplementation(async (_channel: any, fence: any) => {
      files.push(fence.content.trim());
    });
    const first = h.run();
    first.catch(() => {});
    await h.started;
    h.store.turnAttempts.recordRemoteRecovery(h.store.turnAttempts.get("inbound-1")!, { version: 1,
      location: "remote-one", slot: 6, submissionId: "submission-6", acpSessionId: "recorded-acp",
      delegatedUtc: new Date().toISOString() });
    const holdOutput = vi.fn((_slot: number): number | undefined => undefined);
    // A fresh child per adoption, so a replaced controller never hears the result.
    let adopted = new EventEmitter();
    const adopt = vi.fn((_slot: number, _options: { allowAppTraffic: boolean; afterSeq?: number }) =>
      adopted = Object.assign(new EventEmitter(), { kill: vi.fn(), detach: vi.fn() }));
    const hub = { muxFor: () => ({ holdOutput, adopt,
      sendCmd: vi.fn(async () => ({ health: [{ slot: 6, alive: true, outputAckedThrough: 41,
        recovery: { version: 1, owner: "bridge", submissionId: "submission-6", acpSessionId: "recorded-acp",
          rung: 1, phase: "executing", retry: 0, budget: 3, remaining: 3, disposition: "none",
          updatedUtc: new Date().toISOString() } }] })) }), slotHealthFor: () => [] };
    h.orch.setBridgeHub(hub as any);
    let host = h.orch;
    const stop = async (readAfterCutoff: string[] = [], atShutdown?: () => void) => {
      host.suspendForRestart();
      atShutdown?.();
      for (const text of readAfterCutoff) await (host === h.orch ? h.emit(text) : h.emitRecovery({ kind: "agent-text", text }));
      if (host === h.orch) { h.release(); await first.catch(() => {}); }
      await drain();
    };
    const reattach = async () => {
      host = h.make(hub);
      await host.recoverInterruptedTurns();
      await drain();
    };
    const live = async (event: any) => { await h.emitRecovery(event); await drain(); };
    const finish = async (text: string) => {
      adopted.emit("remoteRecoveryResult", { version: 1, submissionId: "submission-6", acpSessionId: "recorded-acp",
        status: "completed", text, stopReason: "end_turn", finishedUtc: new Date().toISOString() });
      await vi.waitFor(() => expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true));
    };
    const post = async (text: string) => { await h.emit(text); await h.event(toolStart); await drain(); };
    const count = (part: string) => visible.join("\n").split(part).length - 1;
    const inOrder = (parts: string[]) => {
      const posted = visible.join("\n");
      expect(parts.map(count)).toEqual(parts.map(() => 1));
      expect(parts.map(part => posted.indexOf(part))).toEqual(parts.map(part => posted.indexOf(part)).sort((a, b) => a - b));
    };
    return { h, visible, files, holdOutput, adopt, stop, reattach, live, finish, post, count, inOrder,
      /** The same stop with nothing saved, as after a crash. */
      crash: async () => { await stop(); h.store.turnAttempts.dropStreamText("inbound-1"); await reattach(); } };
  }

  it.each(["one restart", "two restarts"])("posts text read before and after the cutoff once, in order (%s)", async restarts => {
    const t = await streaming();
    await t.post("alpha recorded\n\n");
    await t.h.emit("bravo buffered\n\n");
    await t.stop(["charlie after cutoff\n\n"]);
    expect(t.holdOutput).toHaveBeenCalledWith(6);
    expect(t.count("bravo")).toBe(0);
    await t.reattach();
    await t.live({ kind: "agent-text", text: "delta live\n\n" });
    if (restarts === "two restarts") {
      await t.stop(["echo after second cutoff\n\n"]);
      await t.reattach();
    }
    await t.live({ kind: "agent-text", text: "foxtrot live\n\n" });
    await t.live(toolStart);
    const parts = ["alpha recorded", "bravo buffered", "charlie after cutoff", "delta live",
      ...(restarts === "two restarts" ? ["echo after second cutoff"] : []), "foxtrot live"];
    // Output flows before the turn ends.
    t.inOrder(parts);
    await t.finish(parts.map(part => `${part}\n\n`).join(""));
    t.inOrder(parts);
  });

  it("streams the opening after the restart when none of it had been posted", async () => {
    const t = await streaming();
    await t.h.emit("opening buffered\n\n");
    await t.stop();
    await t.reattach();
    await t.live({ kind: "agent-text", text: "later live\n\n" });
    await t.live(toolStart);
    t.inOrder(["opening buffered", "later live"]);
    await t.finish("opening buffered\n\nlater live\n\n");
    t.inOrder(["opening buffered", "later live"]);
  });

  it("sends each code block and file once around a clean stop", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    await t.h.emit(code);
    await t.h.emit(attach("report.pdf"));
    await t.h.emit("tail buffered\n\n");
    await t.stop([attach("late.pdf"), "after cutoff\n\n"]);
    await t.reattach();
    await t.live({ kind: "agent-text", text: "resumed\n\n" });
    await t.finish(`intro\n\n${code}${attach("report.pdf")}tail buffered\n\n${attach("late.pdf")}after cutoff\n\nresumed\n\n`);
    expect(t.files).toEqual(["report.pdf", "late.pdf"]);
    t.inOrder(["intro", "const shown", "tail buffered", "after cutoff", "resumed"]);
  });

  it("posts a crash's missing text late, without sending a posted block or file again", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    await t.h.emit(code);
    await t.h.emit(attach("report.pdf"));
    await t.h.emit("lost prose\n\n");
    await t.crash();
    await t.live({ kind: "agent-text", text: "resumed\n\n" });
    await t.finish(`intro\n\n${code}${attach("report.pdf")}lost prose\n\nresumed\n\n`);
    expect(t.files).toEqual(["report.pdf"]);
    expect(["intro", "const shown", "lost prose", "resumed"].map(t.count)).toEqual([1, 1, 1, 1]);
    // The late text is its own message, not joined to what was still buffered.
    expect(t.visible.find(text => text.includes("lost prose"))).not.toContain("resumed");
  });

  it("posts a block and file that only the lost text held", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    await t.crash();
    await t.live({ kind: "agent-text", text: "resumed\n\n" });
    await t.finish(`intro\n\nlost prose\n\n${code}${attach("report.pdf")}resumed\n\n`);
    expect(t.files).toEqual(["report.pdf"]);
    expect(["intro", "lost prose", "const shown", "resumed"].map(t.count)).toEqual([1, 1, 1, 1]);
  });

  it("does not mistake an earlier copy of the re-attached text for it", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    await t.h.emit("lost one\n\nrepeated\n\nlost two\n\n");
    await t.crash();
    await t.live({ kind: "agent-text", text: "repeated" });
    await t.finish("intro\n\nlost one\n\nrepeated\n\nlost two\n\nrepeated");
    expect(["intro", "lost one", "lost two", "repeated"].map(t.count)).toEqual([1, 1, 1, 2]);
  });

  it.each([false, true])("protects a second restart after one before any reply text (started before the upgrade: %s)", async beforeUpgrade => {
    const t = await streaming();
    await t.stop();
    if (beforeUpgrade) (t.h.store as any).db.prepare("UPDATE turn_attempts SET stream_handoff_json=NULL").run();
    await t.reattach();
    await t.live({ kind: "agent-text", text: "alpha live\n\n" });
    t.holdOutput.mockClear();
    await t.stop(["bravo after cutoff\n\n"]);
    expect(t.holdOutput).toHaveBeenCalledWith(6);
    await t.reattach();
    await t.live({ kind: "agent-text", text: "charlie live\n\n" });
    await t.live(toolStart);
    const parts = ["alpha live", "bravo after cutoff", "charlie live"];
    t.inOrder(parts);
    await t.finish(parts.map(part => `${part}\n\n`).join(""));
    t.inOrder(parts);
  });

  it("does not replay what was saved when the cutoff's acknowledgement is lost", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    await t.h.emit("bravo buffered\n\n");
    // Read through frame 50; the bridge only got the ack for 41.
    t.holdOutput.mockReturnValue(50);
    await t.stop();
    await t.reattach();
    expect(t.adopt).toHaveBeenLastCalledWith(6, { allowAppTraffic: true, afterSeq: 50 });
    const afterSeq = t.adopt.mock.calls.at(-1)![1].afterSeq!;
    const retained = [{ seq: 50, text: "bravo buffered\n\n" }, { seq: 60, text: "charlie live\n\n" }];
    for (const frame of retained.filter(frame => frame.seq > afterSeq)) {
      await t.live({ kind: "agent-text", text: frame.text });
    }
    await t.finish("intro\n\nbravo buffered\n\ncharlie live\n\n");
    t.inOrder(["intro", "bravo buffered", "charlie live"]);
  });

  it("sends a part that was cut off mid-send once, late", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    let fail!: (err: Error) => void;
    t.h.adapter.sendMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await t.h.emit("bravo in flight\n\n");
    const sending = t.h.event(toolStart).catch(() => {});
    await vi.waitFor(() => expect(fail).toBeDefined());
    await t.stop([], () => fail(new Error("adapter closed")));
    await sending;
    await t.reattach();
    await t.live({ kind: "agent-text", text: "charlie live\n\n" });
    await t.finish("intro\n\nbravo in flight\n\ncharlie live\n\n");
    expect(["intro", "bravo in flight", "charlie live"].map(t.count)).toEqual([1, 1, 1]);
  });

  it("keeps one code block when the restart lands inside it", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    await t.h.emit("```ts\nconst one = 1;\n");
    await t.stop(["const two = 2;\n"]);
    await t.reattach();
    await t.live({ kind: "agent-text", text: "const three = 3;\n```\n\nafter the block\n\n" });
    await t.live(toolStart);
    await t.finish("intro\n\n```ts\nconst one = 1;\nconst two = 2;\nconst three = 3;\n```\n\nafter the block\n\n");
    expect(t.visible.filter(text => text.includes("const one"))).toEqual([expect.stringContaining("const three")]);
    t.inOrder(["intro", "const one", "const two", "const three", "after the block"]);
  });

  it("does not repost a part that holds the agent's own link", async () => {
    const t = await streaming();
    const linked = "see 🔗 [docs](https://example.test/docs)\n\n";
    await t.post(linked);
    await t.crash();
    await t.live({ kind: "agent-text", text: "after\n\n" });
    await t.finish(`${linked}after\n\n`);
    expect(["example.test", "after"].map(t.count)).toEqual([1, 1]);
  });

  it("restores the whole attachment when a crash resumes inside its path", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    vi.spyOn(t.h.store.turnAttempts, "acknowledgeStreamDelivery").mockImplementationOnce(() => {});
    await t.h.emit(attach("first.pdf"));
    t.h.adapter.findMessageByNonce.mockResolvedValueOnce({
      status: "found", message: { channel: { platform: "discord", id: "worker" }, id: "accepted-file" },
    });
    const second = attach("report-second.pdf");
    const boundary = second.indexOf("-second.pdf");
    await t.h.emit(second.slice(0, boundary));
    await t.crash();
    await t.live({ kind: "agent-text", text: second.slice(boundary) + attach("third.pdf") });
    await t.live(toolStart);
    expect(t.files).toEqual(["first.pdf"]);
    expect(t.visible.join("")).not.toContain("-second.pdf");
    await t.finish(`intro\n\n${attach("first.pdf")}${second}${attach("third.pdf")}`);
    expect(t.files).toEqual(["first.pdf", "report-second.pdf", "third.pdf"]);
    expect(t.visible.join("")).not.toContain("-second.pdf");
  });

  it("does not send a replayed file again when the text is posted from the result", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    await t.h.emit(attach("report.pdf"));
    await t.crash();
    await t.live({ kind: "agent-text", text: `${attach("report.pdf")}not in the result` });
    await t.finish(`intro\n\n${attach("report.pdf")}something else\n\n`);
    expect(t.files).toEqual(["report.pdf"]);
  });

  it("does not repost around a compaction notice", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    await t.stop();
    await t.reattach();
    await t.live({ kind: "agent-text", text: "before compaction\n\n" });
    await t.live({ kind: "agent-state", state: "Compacting memory…" });
    await t.live({ kind: "agent-text", text: "after compaction\n\n" });
    await t.finish("intro\n\nbefore compaction\n\nCompacting...after compaction\n\n");
    expect(["intro", "before compaction", "after compaction", "Compacting"].map(t.count)).toEqual([1, 1, 1, 0]);
  });

  it("keeps the agent's own Compacting... when the reply is posted from the result", async () => {
    const t = await streaming();
    await t.post("intro\n\n");
    await t.crash();
    await t.live({ kind: "agent-text", text: "not in the result" });
    await t.finish("intro\n\nthe label says Compacting... here\n\n");
    expect(t.count("the label says Compacting... here")).toBe(1);
  });
});
