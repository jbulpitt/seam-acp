import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMux, type AgentAdapter } from "@seam/adapters";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { newSubmissionEvidence } from "../packages/core/src/agents/submission-evidence.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

/** What an agent writes while no turn is running is posted when it arrives (#1422). */

/** A bridge with one slot: answers the agent protocol and lets a test write unprompted text. */
class Bridge extends EventEmitter {
  readyState = 1;
  slot = 6;
  private seq = 10;
  /** Frames the bridge still holds for the next controller. */
  unread: object[] = [];
  rows: object[] = [];
  acked = 0;
  prompts = 0;
  answerPrompts = true;

  send(raw: string): void {
    const frame = JSON.parse(raw);
    setImmediate(() => this.answer(frame));
  }
  ping(): void {}
  terminate(): void {}
  close(): void {}

  deliver(message: object): void {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
  private line(value: object) {
    return { slot: this.slot, seq: ++this.seq, type: "data", data: `${JSON.stringify({ jsonrpc: "2.0", ...value })}\n` };
  }
  chunk(text: string) {
    return this.line({ method: "session/update", params: { sessionId: "acp",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  }
  tool(toolCallId: string): void {
    this.deliver(this.line({ method: "session/update", params: { sessionId: "acp",
      update: { sessionUpdate: "tool_call", toolCallId, title: "Run a check", kind: "execute", status: "pending" } } }));
  }
  write(text: string): number {
    this.deliver(this.chunk(text));
    return this.seq;
  }
  result(text: string) {
    return { slot: this.slot, seq: ++this.seq, type: "recovery_result", recoveryResult: {
      version: 1, submissionId: "submission", acpSessionId: "acp", status: "completed", text,
      stopReason: "end_turn", finishedUtc: new Date().toISOString() } };
  }
  private answer(frame: Record<string, any>): void {
    if (frame.type === "rpc") {
      this.deliver({ type: "rpc_reply", id: frame.id, ok: true, result: { projectMcpInjection: true } });
      return;
    }
    if (frame.type === "cmd") {
      if (frame.action === "ackOutput") this.acked = Math.max(this.acked, frame.payload.throughSeq);
      const payload = frame.action === "listSlots" ? { slots: [], health: this.rows }
        : frame.action === "replayOutput" ? { slot: this.slot, frames: this.unread.splice(0) }
        : {};
      this.deliver({ type: "cmd_reply", cmdId: frame.cmdId, payload });
      return;
    }
    if (frame.type !== "data") return;
    this.slot = frame.slot;
    for (const line of String(frame.data).split("\n").filter(Boolean)) {
      const request = JSON.parse(line);
      if (request.id === undefined || !request.method) continue;
      const reply = (result: object) => this.deliver(this.line({ id: request.id, result }));
      if (request.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      else if (request.method === "session/new") reply({ sessionId: "acp" });
      else if (request.method === "session/prompt") {
        this.prompts += 1;
        if (!this.answerPrompts) continue;
        this.write("The reply.");
        reply({ stopReason: "end_turn" });
      } else reply({});
    }
  }
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });
const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));
const lateHeading = "Late output from an earlier turn:";
const FILE_BLOCK = "```seam-attach\nchart.png\n```\n";

/** The real router, runtime and orchestrator over the bridge above. */
function thread(options: { acpSessionId?: string; timeoutSeconds?: number } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-1422-"));
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(path.join(dir, "chart.png"), "png");
  const store = new SessionStore(path.join(dir, "test.db"));
  cleanups.push(() => store.close());
  const now = new Date().toISOString();
  const record = { id: "discord:thread", platform: "discord", channelRef: "thread", parentRef: null,
    agentId: "fixture", acpSessionId: options.acpSessionId ?? "", repoPath: dir, configJson: "{}",
    createdUtc: now, updatedUtc: now };
  store.upsert(record);
  const mux = makeMux({ id: "local" });
  const bridge = new Bridge();
  mux.attach(bridge as never);
  const logger = pino({ level: "silent" }) as any;
  const profiles = [{ id: "fixture", displayName: "Fixture" } as AgentAdapter];
  const modelCatalog = fixtureModelCatalog(profiles);
  const router = new SessionRouter({ logger, store, modelCatalog, profiles,
    defaultAgentId: "fixture", defaultModel: "default", defaultCwd: dir,
    executionBridge: { isBridgeSession: () => true, muxForLocation: () => mux } as any });
  const posted: string[] = [];
  const adapter = {
    sendMessage: vi.fn(async (channel: unknown, text: string) => { posted.push(text); return { channel, id: "message" }; }),
    sendFile: vi.fn(async (_channel: unknown, file: { filename: string }) => { posted.push(`FILE ${file.filename}`); }),
    sendPanel: vi.fn(async (channel: unknown) => ({ channel, id: "panel" })),
    findMessageByNonce: vi.fn(async () => ({ status: "absent" })),
    deleteMessage: vi.fn(async () => {}),
    editPanel: vi.fn(async () => {}), editMessage: vi.fn(async () => {}),
  };
  const orch = new Orchestrator({ logger, modelCatalog,
    store, router, adapter: adapter as any, renderer: discordRenderer as any,
    config: { DATA_DIR: dir, REPOS_ROOT: dir, ATTACH_ROOTS: [], TURN_TIMEOUT_SECONDS: options.timeoutSeconds ?? 60,
      DEFAULT_MODEL: "default", REPO_EMOJIS: new Map(), SEAM_TURN_RESUME_ENABLED: true,
      channelPresets: new Map(), threadPresets: new Map() } as any });
  cleanups.push(async () => { await router.disposeAll(); orch.suspendForRestart(); });
  const typed = () => {
    store.admitInbound({ messageId: "1", platform: "discord", channelRef: "thread", parentRef: null,
      sessionRecordId: record.id, authorId: "user", authorName: "User", text: "MESSAGE", attachments: [],
      createdUtc: now });
    store.claimInbound("1", 0, now);
    return (orch as any).handleIncomingMessageInner({ messageId: "1", channel: { platform: "discord", id: "thread" },
      authorId: "user", authorIsBot: false, text: "MESSAGE" }) as Promise<void>;
  };
  const handoff = () => (orch as any).dispatchInjectTurn({ id: "handoff-1", target: "thread",
    prompt: "TASK", session: "live", kind: "handoff", reportBack: false, createdUtc: now }) as Promise<unknown>;
  /** What the sweep does for an agent still running with no turn after a restart. */
  const rebind = () => router.rebindRetainedSlot(store.get(record.id)!, { slot: 6, alive: true, outputAckedThrough: 10,
    session: { agentId: "fixture", acpSessionId: "acp", threadId: "thread", busy: false, updatedUtc: now } } as any,
    "local");
  /** Everything posted, as one string per message, without surrounding blank lines. */
  const messages = () => posted.map(text => text.trim());
  return { dir, store, record, router, orch, adapter, mux, bridge, posted, messages, typed, handoff, rebind, now };
}

const later = (check: () => void) => vi.waitFor(check, { timeout: 8_000, interval: 25 });

/** A file block then prose: posted as a reply would be, with no heading. */
async function writesOnItsOwn(h: ReturnType<typeof thread>, before: number) {
  h.bridge.write(`${FILE_BLOCK}The background job finished.`);
  await later(() => expect(h.messages().slice(before)).toEqual(["FILE chart.png", "The background job finished."]));
}

describe("text written while no turn is running (#1422)", () => {
  it("is posted after a typed turn on a session that was never re-attached", async () => {
    const h = thread();
    await h.typed();
    await settle();
    await writesOnItsOwn(h, h.posted.length);
    // The turn's card still says the agent carried on.
    await later(() => expect(JSON.stringify(h.adapter.editPanel.mock.calls)).toContain("Resumed — background activity"));
  }, 15_000);

  it("is posted after a handoff turn on a session that was never re-attached", async () => {
    const h = thread();
    await h.handoff();
    await settle();
    await writesOnItsOwn(h, h.posted.length);
  }, 15_000);

  it("is its own message when the next turn starts straight after it", async () => {
    const h = thread();
    await h.handoff();
    await settle();
    const before = h.posted.length;
    h.bridge.write("The background job finished.");
    await settle();
    await h.typed();
    // The turn's status text aside: that message, then the new reply.
    expect(h.messages().slice(before).filter(text => /finished|reply/.test(text)))
      .toEqual(["The background job finished.", "The reply."]);
  }, 15_000);

  it("is posted on a session re-attached while idle, with no message waiting", async () => {
    const h = thread({ acpSessionId: "acp" });
    h.bridge.unread.push(h.bridge.chunk("Written during the restart."));
    h.rebind();
    await later(() => expect(h.messages()).toEqual(["Written during the restart."]));
    await writesOnItsOwn(h, 1);
  }, 20_000);

  it("is posted after a re-attached turn has finished", async () => {
    const h = thread({ acpSessionId: "acp" });
    h.store.turnAttempts.registerOwner("old-controller");
    const attempt = h.store.turnAttempts.claim({ id: "inbound-1", target: "thread", prompt: "work",
      session: "live", kind: "parked", createdUtc: h.now }, "identity", "old-controller", "inbound");
    h.store.turnAttempts.bind(attempt, "acp");
    h.store.turnAttempts.startPrompt(attempt);
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "local", slot: 6,
      submissionId: "submission", acpSessionId: "acp", delegatedUtc: h.now });
    h.store.turnAttempts.suspendBoot("old-controller");
    h.bridge.rows = [{ slot: 6, alive: true, attached: true, outputAckedThrough: 10, recovery: {
      version: 1, owner: "bridge", submissionId: "submission", acpSessionId: "acp", rung: 1, phase: "executing",
      retry: 0, budget: 3, remaining: 3, disposition: "none", updatedUtc: h.now } }];
    h.bridge.unread.push(h.bridge.chunk("The re-attached reply."), h.bridge.result("The re-attached reply."));
    const watcher = createRuntimeDispatchWatcher({ runtime: h.orch, attempts: h.store.turnAttempts,
      dataDir: h.dir, logger: (h.orch as any).logger, pollMs: 1_000_000 });
    h.orch.setBridgeHub({ muxFor: () => h.mux, onBridgeReady: () => () => {}, isBridgeReady: () => true,
      sessionBridgeId: () => undefined,
      readAttachmentForSession: async () => ({ bytes: Buffer.from("png"), filename: "chart.png", size: 3 }) } as any);
    h.orch.setDispatchWatcher(watcher);
    await watcher.start();
    cleanups.push(() => watcher.stop());
    await h.orch.reconcileRemoteRecoveries();
    await later(() => expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true));
    expect(h.messages()).toContain("The re-attached reply.");
    await settle();
    await writesOnItsOwn(h, h.posted.length);
    // A long run of small pieces groups as a reply would, broken at tool calls.
    const before = h.posted.length;
    for (const note of ["first", "second"]) {
      h.bridge.write(`The ${note} check: `);
      for (let piece = 0; piece < 18; piece += 1) h.bridge.write("ok ");
      h.bridge.tool(note);
    }
    await later(() => expect(h.messages().slice(before)).toEqual(
      [`The first check: ${"ok ".repeat(18)}`.trim(), `The second check: ${"ok ".repeat(18)}`.trim()]));
  }, 30_000);

  it("is posted once, and acknowledged, when a redeploy lands in the middle of it", async () => {
    const h = thread({ acpSessionId: "acp" });
    h.rebind();
    await settle();
    const last = h.bridge.write("Half a thought");
    await settle();
    await h.router.disposeAll();
    await settle();
    expect(h.messages()).toEqual(["Half a thought"]);
    // Acknowledged, so the next controller is not handed it again.
    expect(h.bridge.acked).toBeGreaterThanOrEqual(last);
  }, 15_000);

  it("keeps a timed-out turn's late text apart, under its own heading", async () => {
    const h = thread({ timeoutSeconds: 0.3 });
    h.bridge.answerPrompts = false;
    await expect(h.handoff()).rejects.toThrow("timed out");
    const before = h.posted.length;
    h.bridge.write("Finished after all.");
    await later(() => expect(h.messages().slice(before)).toEqual([`${lateHeading}\n\nFinished after all.`]));
  }, 15_000);

  it("heads the late text of a turn that timed out before this controller re-attached", async () => {
    const h = thread({ acpSessionId: "acp" });
    h.store.turnAttempts.registerOwner("old-controller");
    const attempt = h.store.turnAttempts.claim({ id: "handoff-0", target: "thread", prompt: "work",
      session: "live", kind: "handoff", createdUtc: h.now }, "identity", "old-controller", "dispatch");
    h.store.turnAttempts.bind(attempt, "acp");
    h.store.turnAttempts.startPrompt(attempt);
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "local", slot: 6,
      submissionId: "submission", acpSessionId: "acp", delegatedUtc: h.now });
    h.store.turnAttempts.complete(attempt, { id: "handoff-0", target: "thread", status: "failed", output: "",
      error: "timed out after 900s", workerStatus: "timed_out", finishedUtc: h.now } as any);
    h.bridge.unread.push(h.bridge.chunk("Finished after all."));
    h.router.rebindRetainedSlot(h.store.get(h.record.id)!, { slot: 6, alive: true, outputAckedThrough: 10,
      session: { agentId: "fixture", acpSessionId: "acp", threadId: "thread", busy: false, updatedUtc: h.now },
      recovery: { version: 1, owner: "bridge", submissionId: "submission", acpSessionId: "acp", rung: 1,
        phase: "succeeded", retry: 0, budget: 3, remaining: 3, disposition: "none", updatedUtc: h.now } } as any,
      "local");
    await later(() => expect(h.messages()).toEqual([`${lateHeading}\n\nFinished after all.`]));
  }, 15_000);
});
