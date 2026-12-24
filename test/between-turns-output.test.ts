import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { PARTICIPANT_CONFIG_REFUSAL } from "../packages/core/src/config.js";
import { createThreadNamingPlugin } from "../packages/core/src/plugins/thread-naming/index.js";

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
  cancels = 0;
  answerPrompts = true;
  /** What the agent says in answer to a prompt. */
  reply = ["The reply."];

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
      if (request.method === "session/cancel") this.cancels += 1;
      if (request.id === undefined || !request.method) continue;
      const reply = (result: object) => this.deliver(this.line({ id: request.id, result }));
      if (request.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      else if (request.method === "session/new") reply({ sessionId: "acp" });
      else if (request.method === "session/prompt") {
        this.prompts += 1;
        if (!this.answerPrompts) continue;
        for (const piece of this.reply) this.write(piece);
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
function thread(options: { acpSessionId?: string; timeoutSeconds?: number; participants?: string[] } = {}) {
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
    sendChoiceCard: vi.fn(async (channel: unknown) => ({ channel, id: "choice" })),
    findMessageByNonce: vi.fn(async () => ({ status: "absent" })),
    deleteMessage: vi.fn(async () => {}),
    editPanel: vi.fn(async () => {}), editMessage: vi.fn(async () => {}),
  };
  const orch = new Orchestrator({ logger, modelCatalog,
    store, router, adapter: adapter as any, renderer: discordRenderer as any,
    config: { DATA_DIR: dir, REPOS_ROOT: dir, ATTACH_ROOTS: [], TURN_TIMEOUT_SECONDS: options.timeoutSeconds ?? 60,
      DEFAULT_MODEL: "default", REPO_EMOJIS: new Map(), SEAM_TURN_RESUME_ENABLED: true,
      channelPresets: new Map(), threadPresets: new Map(),
      ...(options.participants ? { SEAM_PARTICIPANT_USER_IDS: new Set(options.participants) } : {}) } as any });
  cleanups.push(async () => { await router.disposeAll(); orch.suspendForRestart(); });
  const typed = () => {
    store.admitInbound({ messageId: "1", platform: "discord", channelRef: "thread", parentRef: null,
      sessionRecordId: record.id, authorId: "user", authorName: "User", text: "MESSAGE", attachments: [],
      createdUtc: now });
    store.claimInbound("1", 0, now);
    return (orch as any).handleIncomingMessageInner({ messageId: "1", channel: { platform: "discord", id: "thread" },
      authorId: "user", authorIsBot: false, text: "MESSAGE" }) as Promise<void>;
  };
  const handoff = (spec: Record<string, unknown> = {}) => (orch as any).dispatchInjectTurn({ id: "handoff-1",
    target: "thread", prompt: "TASK", session: "live", kind: "handoff", reportBack: false, createdUtc: now,
    ...spec }) as Promise<unknown>;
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
      for (let piece = 0; piece < 18; piece += 1) h.bridge.write(`${piece} `);
      h.bridge.tool(note);
    }
    const pieces = [...Array(18).keys()].join(" ");
    await later(() => expect(h.messages().slice(before)).toEqual(
      [`The first check: ${pieces}`, `The second check: ${pieces}`]));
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

const WAKE = '```seam-wake\n{"delaySeconds":600,"reason":"later","prompt":"carry on"}\n```\n';
const WATCH = '```seam-watch\n{"kind":"file","spec":"/tmp/flag","intervalSeconds":60,"prompt":"ready","expiresInSeconds":3600}\n```\n';
const CHOICE = '```seam-choice\n{"title":"Which one?","options":[{"label":"This","kind":"prompt","payload":"this"},{"label":"That","kind":"prompt","payload":"that"}]}\n```\n';
const refused = "Restricted participants cannot publish choice cards.";
const untraced = "This thread needs a new message before it can publish a choice card.";

/** The agent writes all three blocks on its own; what each was allowed to do. */
async function leftBehind(h: ReturnType<typeof thread>) {
  h.bridge.write(`${WAKE}${WATCH}${CHOICE}`);
  await later(() => {
    expect(h.store.listWakesByChannel("discord", "thread")).toHaveLength(1);
    expect(h.store.listWatchesByChannel("discord", "thread")).toHaveLength(1);
    const said = [refused, untraced].filter(text => h.posted.join().includes(text));
    expect(h.store.listOpenChoiceCards("discord", "thread").length + said.length).toBe(1);
  });
  return { wake: h.store.listWakesByChannel("discord", "thread")[0]!.restricted === true,
    watch: h.store.listWatchesByChannel("discord", "thread")[0]!.restricted === true,
    choice: h.store.listOpenChoiceCards("discord", "thread").length ? "published" : "refused" };
}
const limited = { wake: true, watch: true, choice: "refused" };
const free = { wake: false, watch: false, choice: "published" };

describe("what text written between turns may do (#1422)", () => {
  it("stays restricted after a restricted handoff ends", async () => {
    const h = thread();
    await h.handoff({ restricted: true });
    await settle();
    expect(await leftBehind(h)).toEqual(limited);
  }, 15_000);

  it("is unrestricted after an unrestricted handoff ends", async () => {
    const h = thread();
    await h.handoff();
    await settle();
    expect(await leftBehind(h)).toEqual(free);
  }, 15_000);

  it("is restricted after a restricted participant's typed turn", async () => {
    const h = thread({ participants: ["user"] });
    await h.typed();
    await settle();
    expect(await leftBehind(h)).toEqual(limited);
  }, 15_000);

  it("follows the later turn: restricted, then an ordinary one", async () => {
    const h = thread();
    await h.handoff({ restricted: true });
    await h.typed();
    await settle();
    expect(await leftBehind(h)).toEqual(free);
  }, 15_000);

  it("follows the later turn: ordinary, then a restricted one", async () => {
    const h = thread();
    await h.typed();
    await h.handoff({ restricted: true });
    await settle();
    expect(await leftBehind(h)).toEqual(limited);
  }, 15_000);

  it("keeps the origin of the turn that wrote it when the next one starts first", async () => {
    const h = thread();
    await h.handoff({ restricted: true });
    await settle();
    h.bridge.write(WAKE.replace(/```\n$/, ""));
    await settle();
    await h.typed();
    await later(() => expect(h.store.listWakesByChannel("discord", "thread")[0]?.restricted).toBe(true));
  }, 15_000);

  it.each([[true, limited], [false, free]])("survives a re-attach after a handoff (restricted: %s)", async (restricted, allowed) => {
    const h = thread();
    await h.handoff({ restricted });
    await h.router.disposeAll();
    h.bridge.slot = 6;
    h.router.rebindRetainedSlot(h.store.get(h.record.id)!, { slot: 6, alive: true, outputAckedThrough: h.bridge.acked,
      session: { agentId: "fixture", acpSessionId: "acp", threadId: "thread", busy: false, updatedUtc: h.now } } as any,
      "local");
    await settle();
    expect(await leftBehind(h)).toEqual(allowed);
  }, 15_000);

  it("is restricted on a re-attached agent whose turn was never recorded", async () => {
    const h = thread({ acpSessionId: "acp" });
    h.rebind();
    await settle();
    expect(await leftBehind(h)).toEqual(limited);
    expect(h.posted.join()).toContain(untraced);
  }, 15_000);
});

describe("an agent stuck repeating itself (#1422)", () => {
  const piece = "again and again. ";
  const notices = (h: ReturnType<typeof thread>) => h.posted.filter(text => text.includes("stuck repeating"));

  it("is stopped during a typed turn", async () => {
    const h = thread();
    h.bridge.reply = Array(20).fill(piece);
    await h.typed();
    expect(notices(h)).toHaveLength(1);
    expect(h.bridge.cancels).toBe(1);
  }, 15_000);

  it("is stopped between turns, with the same notice", async () => {
    const h = thread();
    await h.handoff();
    await settle();
    const before = h.posted.length;
    for (let count = 0; count < 600; count += 1) h.bridge.write(piece);
    await later(() => expect(notices(h)).toHaveLength(1));
    await settle(500);
    expect(h.bridge.cancels).toBe(1);
    // What it wrote before the guard tripped, then the notice, and nothing after.
    expect(h.messages().slice(before)).toEqual([piece.repeat(11).trim(), notices(h)[0]!.trim()]);
  }, 15_000);

  it.each(["typed message", "handoff"])("cancels only the loop when it trips as a %s is starting", async next => {
    const h = thread();
    await h.handoff();
    await settle();
    // Long enough that the fourth copy trips the guard.
    const long = "Still waiting for the background job to finish, checking once more. ";
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    let sending = false;
    const send = h.adapter.sendMessage.getMockImplementation()!;
    h.adapter.sendMessage.mockImplementation(async (channel, text) => {
      if (text.includes("Still waiting")) { sending = true; await slow; }
      return send(channel, text);
    });
    for (let count = 0; count < 3; count += 1) h.bridge.write(long);
    await settle();
    const before = h.bridge.prompts;
    const turn = next === "handoff" ? h.handoff({ id: "handoff-2" }) : h.typed();
    await later(() => expect(sending).toBe(true));
    h.bridge.write(long);
    await later(() => expect(h.bridge.cancels).toBe(1));
    release();
    await turn;
    expect(h.bridge.prompts).toBe(before + 1);
    expect(h.messages()).toContain("The reply.");
    const attempt = h.store.turnAttempts.get(next === "handoff" ? "handoff-2" : "inbound-1");
    expect(attempt?.outcome?.status).toBe("completed");
    if (next !== "handoff") expect(JSON.stringify(h.adapter.editPanel.mock.calls.at(-1))).toContain("Done");
    expect(notices(h)).toHaveLength(1);
  }, 20_000);
});

describe("acknowledging between-turns output at shutdown (#1422)", () => {
  it("leaves it unacknowledged when it could not be posted", async () => {
    const h = thread({ acpSessionId: "acp" });
    h.rebind();
    await settle();
    const last = h.bridge.write("Half a thought");
    await settle();
    h.adapter.sendMessage.mockRejectedValue(new Error("Discord is unavailable"));
    await h.router.disposeAll();
    // Longer than the acknowledgement timer.
    await settle(2_300);
    expect(h.bridge.acked).toBeLessThan(last);
  }, 15_000);
});

/** The real tool dispatcher over the real orchestrator, wired as index.ts does. */
function tools(h: ReturnType<typeof thread>, orch: any = h.orch) {
  const own = { ...h.store.get(h.record.id)!, parentRef: "parent" };
  h.store.upsert(own);
  h.store.upsert({ ...own, id: "discord:sibling", channelRef: "sibling", acpSessionId: "other" });
  const queued: { restricted?: boolean }[] = [];
  const rename = createThreadNamingPlugin({ threads: {}, internal: {} } as never).contributions.mcp![0]!;
  const server = new SeamMcpServer({
    logger: orch.logger,
    pluginTools: { get: (name: string) => name === "mutating_probe" ? { access: "mutating", authorization: "user" }
        : name === rename.descriptor.name ? rename : undefined,
      dispatch: async () => ({ content: [{ type: "text", text: "ran" }] }) },
    resolveSession: (token: string) => h.store.get(token) ?? undefined,
    resolveThread: (id: string) => h.store.getByChannelRef(id),
    getThreadLiveState: async () => ({ locked: false, archived: false }),
    enqueueDispatch: async (spec: { restricted?: boolean }) => { queued.push(spec); },
    restrictsWork: (caller: any) => orch.restrictsWork(caller),
    currentSpeakerId: (record: any) => orch.speakerFor(record),
    configParticipantUserIds: orch.config.SEAM_PARTICIPANT_USER_IDS,
    scheduleWake: (record: any, request: any) => orch.scheduleWake(record, request),
    createWatch: (record: any, request: any) => orch.createWatch(record, request),
    createChoice: (record: any, spec: any) => orch.createChoice(record, spec),
    cancelChoice: (record: any, id: string) => orch.cancelChoice(record, id),
    createIngest: (record: any, spec: any) => orch.createIngest(record, spec),
    cancelIngest: (record: any, id: string) => orch.cancelIngest(record, id),
    proposeConfig: async () => ({ ok: true }),
    createChain: () => ({ chainId: "chain", firstHop: "sibling" }),
    compactThread: async () => {},
    prepareSelfMigration: async () => ({ ok: true, migration: { agent: "fixture" } }),
    interruptRedirect: (record: any, to: string, message: string, fresh: boolean) =>
      orch.interruptRedirect(record, to, message, fresh),
    selectChoice: (record: any, input: any) => orch.selectChoice(record, input),
  } as never);
  const call = async (name: string, args: object = {}): Promise<string> => {
    const response = await (server as any).callTool(1, { name, arguments: args }, h.record.id);
    return response.result.content.map((part: { text?: string }) => part.text ?? "").join("\n");
  };
  return { call, queued };
}

/** The same database and agents under a controller with nothing in memory. */
function restarted(h: ReturnType<typeof thread>) {
  const before = h.orch as any;
  const orch = new Orchestrator({ logger: before.logger, modelCatalog: before.modelCatalog, store: h.store,
    router: h.router, adapter: h.adapter as any, renderer: discordRenderer as any, config: before.config });
  cleanups.push(() => orch.suspendForRestart());
  return orch;
}

const CARD = { title: "Which one?", options: [{ label: "This", kind: "prompt", payload: "this" }] };

/** What the agent's tools may do once no turn is running. */
async function toolsAllow(h: ReturnType<typeof thread>, orch?: any) {
  const { call, queued } = tools(h, orch);
  await call("schedule_wake", { delaySeconds: 600, prompt: "carry on" });
  await call("watch_create", { kind: "http", spec: "https://example.test/done", intervalSeconds: 60,
    expiresInSeconds: 600, prompt: "ready" });
  await call("handoff", { worker: "sibling", prompt: "work" });
  await call("forward", { to: "sibling", content: "work" });
  await call("steer", { thread: "sibling", prompt: "work" });
  const cards = h.adapter.sendChoiceCard.mock.calls.length;
  await call("create_choice", CARD);
  return {
    wake: h.store.listWakesByChannel("discord", "thread").at(-1)!.restricted === true,
    watch: h.store.listWatchesByChannel("discord", "thread").at(-1)!.restricted === true,
    dispatched: queued.map(spec => spec.restricted === true),
    choice: h.adapter.sendChoiceCard.mock.calls.length > cards ? "published" : "refused",
    plugin: await call("mutating_probe") === "ran" ? "ran" : "refused",
    config: (await call("config_propose", { operation: "set" })).includes(PARTICIPANT_CONFIG_REFUSAL) ? "refused" : "allowed",
  };
}
const limitedTools = { wake: true, watch: true, dispatched: [true, true, true], choice: "refused", plugin: "refused", config: "refused" };
const freeTools = { wake: false, watch: false, dispatched: [false, false, false], choice: "published", plugin: "ran", config: "allowed" };

describe("tool calls made after a turn ends", () => {
  it.each([
    ["a restricted handoff", {}, (h: ReturnType<typeof thread>) => h.handoff({ restricted: true })],
    ["a participant's typed turn", { participants: ["user"] }, (h: ReturnType<typeof thread>) => h.typed()],
  ])("keep the limits of %s, also after a restart", async (_name, options, turn) => {
    const h = thread(options);
    await turn(h);
    await settle();
    expect(await toolsAllow(h)).toEqual(limitedTools);
    expect(await toolsAllow(h, restarted(h))).toEqual(limitedTools);
  }, 15_000);

  it("keep a participant from cancelling cards or managing endpoints", async () => {
    const h = thread();
    await h.handoff({ restricted: true });
    await settle();
    const { call } = tools(h);
    expect(await call("cancel_choice", { choiceId: "none" })).toContain("Restricted participants");
    expect(await call("create_ingest", { name: "endpoint" })).toContain("Restricted participants");
    expect(await call("cancel_ingest", { ingestId: "none" })).toContain("Restricted participants");
  }, 15_000);

  it("are not limited in a thread a person uses normally, also after a restart", async () => {
    const h = thread();
    await h.handoff({ restricted: true });
    await h.typed();
    await settle();
    expect(await toolsAllow(h)).toEqual(freeTools);
    expect(await toolsAllow(h, restarted(h))).toEqual(freeTools);
  }, 15_000);

  it("publish no card after a turn another agent asked for", async () => {
    const h = thread();
    await h.handoff({ originThreadRef: "sibling" });
    await settle();
    expect(await tools(h).call("create_choice", CARD)).toContain("requested by thread sibling");
    expect(h.adapter.sendChoiceCard).not.toHaveBeenCalled();
  }, 15_000);

  // Unlike written blocks: a tool call with nothing recorded stays as it was.
  it("are unchanged where no turn was ever recorded", async () => {
    const h = thread({ acpSessionId: "acp" });
    h.rebind();
    await settle();
    expect(await toolsAllow(h)).toEqual(freeTools);
  }, 15_000);
});

/** Dispatches the orchestrator wrote for the watcher. */
function written(h: ReturnType<typeof thread>): { restricted?: boolean }[] {
  const dir = path.join(h.dir, "dispatch", "pending");
  return readdirSync(dir).map(file => JSON.parse(readFileSync(path.join(dir, file), "utf8")));
}

type Tools = ReturnType<typeof tools>;

describe("the other tools that ask who the turn was for", () => {
  const queuedLimited = (name: string, args: object) => async (_h: unknown, t: Tools) => {
    await t.call(name, args);
    expect(t.queued).toHaveLength(1);
    return t.queued[0]!.restricted === true;
  };
  it.each([
    ["chain", queuedLimited("chain", { workers: ["sibling"], prompt: "work" })],
    ["compact", queuedLimited("compact", {})],
    ["migrate_self", queuedLimited("migrate_self", { agent: "fixture", manifest: "go on" })],
    ["send with interrupt", async (h: ReturnType<typeof thread>, t: Tools) => {
      await t.call("send", { to: "sibling", message: "stop", interrupt: true });
      expect(written(h)).toHaveLength(1);
      return written(h)[0]!.restricted === true;
    }],
    ["select_choice", async (h: ReturnType<typeof thread>, t: Tools) => {
      await t.call("select_choice", { choiceId: h.store.listOpenChoiceCards("discord", "thread")[0]!.id, optionIndex: 0 });
      expect(written(h)).toHaveLength(1);
      return written(h)[0]!.restricted === true;
    }],
    ["rename_thread", async (_h: unknown, t: Tools) =>
      (await t.call("rename_thread", { name: "New title" })) === PARTICIPANT_CONFIG_REFUSAL],
  ])("keep a restricted turn's limits for %s, and only then", async (_name, limited) => {
    for (const restricted of [true, false]) {
      const h = thread();
      (h.orch as any).config.threadPresets.set("thread", { choiceSelectionChannels: ["parent"] });
      const t = tools(h);
      // A card from before the turn, for select_choice.
      await t.call("create_choice", CARD);
      await h.handoff({ restricted });
      await settle();
      expect(await limited(h, t)).toBe(restricted);
    }
  }, 30_000);
});

describe("a running turn whose thread has moved on to another session (#1338)", () => {
  const turnFor = (h: ReturnType<typeof thread>, restricted: boolean) => ({ id: "handoff-9", target: "thread",
    prompt: "work", session: "live" as const, kind: "handoff" as const, createdUtc: h.now,
    ...(restricted ? { restricted: true } : {}) });
  /** A turn the last controller left running, adopted by this one. */
  const adopted = async (restricted: boolean, beforeAdoption?: (h: ReturnType<typeof thread>) => unknown,
    history?: (h: ReturnType<typeof thread>) => void) => {
    const h = thread({ acpSessionId: "acp" });
    history?.(h);
    const spec = turnFor(h, restricted);
    h.store.turnAttempts.registerOwner("old-controller");
    const attempt = h.store.turnAttempts.claim(spec, "identity", "old-controller", "dispatch");
    h.store.turnAttempts.bind(attempt, "acp");
    h.store.turnAttempts.startPrompt(attempt);
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "local", slot: 6,
      submissionId: "submission", acpSessionId: "acp", delegatedUtc: h.now });
    h.store.turnAttempts.suspendBoot("old-controller");
    // What the last controller recorded when it sent the prompt.
    h.store.saveTurnOrigin("acp", spec);
    await beforeAdoption?.(h);
    h.bridge.rows = [{ slot: 6, alive: true, attached: true, outputAckedThrough: 10, recovery: {
      version: 1, owner: "bridge", submissionId: "submission", acpSessionId: "acp", rung: 1, phase: "executing",
      retry: 0, budget: 3, remaining: 3, disposition: "none", updatedUtc: h.now } }];
    const watcher = createRuntimeDispatchWatcher({ runtime: h.orch, attempts: h.store.turnAttempts,
      dataDir: h.dir, logger: (h.orch as any).logger, pollMs: 1_000_000 });
    h.orch.setBridgeHub({ muxFor: () => h.mux, onBridgeReady: () => () => {}, isBridgeReady: () => true,
      sessionBridgeId: () => undefined } as any);
    h.orch.setDispatchWatcher(watcher);
    await watcher.start();
    cleanups.push(() => watcher.stop());
    void h.orch.reconcileRemoteRecoveries();
    await later(() => expect(h.router.getRuntime(h.record.id)).toBeDefined());
    await settle();
    return h;
  };
  const attach = (h: ReturnType<typeof thread>) => h.store.upsert(
    { ...h.store.get(h.record.id)!, acpSessionId: "chosen" }, { source: "test", cause: "attached another session" });

  it("keeps its limits when another session was attached before it was adopted", async () => {
    const h = await adopted(true, attach);
    expect(await toolsAllow(h)).toEqual(limitedTools);
  }, 15_000);

  /** The session list's Attach button. No runtime is held yet, so nothing is stopped. */
  const pressAttach = (h: ReturnType<typeof thread>) => {
    const record = h.store.get(h.record.id)!;
    const described = h.router.describeConfig(record);
    const binding = { agentId: described.agent.value, location: described.location.value };
    return (h.orch as any).makeSessionActions(record, h.router.getProfile(binding.agentId, binding.location),
      {}, binding, (h.orch as any).effectiveCwd(record)).attach("chosen");
  };

  it.each(["this thread", "sibling"])(
    "keeps its limits when the attached session last ran an unrestricted turn in %s", async where => {
      const h = await adopted(true, pressAttach, h => h.store.saveTurnOrigin("chosen",
        { ...turnFor(h, false), id: "earlier", target: where === "sibling" ? "sibling" : "thread" }));
      expect(h.store.get(h.record.id)!.acpSessionId).toBe("chosen");
      expect(await toolsAllow(h)).toEqual(limitedTools);
    }, 15_000);

  it("keeps its limits after the thread is reset", async () => {
    const h = await adopted(true);
    await h.orch.resetChannel({ platform: "discord", id: "thread" });
    expect(await toolsAllow(h)).toEqual(limitedTools);
  }, 15_000);

  it("adds none when the thread's latest turn had none", async () => {
    const h = await adopted(false, h => {
      h.store.saveTurnOrigin("earlier", turnFor(h, true));
      h.store.saveTurnOrigin("acp", turnFor(h, false));
      attach(h);
    });
    expect(await toolsAllow(h)).toEqual(freeTools);
  }, 15_000);
});
