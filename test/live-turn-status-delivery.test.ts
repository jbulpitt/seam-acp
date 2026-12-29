import { testSessionRouter } from "./helpers/session-fixture.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAdapter } from "@seam/adapters";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import type { StructuredPanel } from "../packages/core/src/core/types.js";
import type { ChatAdapter, IncomingMessage, MessageRef } from "../packages/core/src/platforms/chat-adapter.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { deliveryChunkNonce, deliveryNonce } from "../packages/core/src/core/dispatch/delivery-proof.js";
import { DispatchSuspendedError } from "../packages/core/src/core/dispatch/attempt-store.js";
import { ReauthParked } from "../packages/core/src/core/reauth-negotiation.js";

const ANSWER = "synthetic answer";
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise<void>((done) => setImmediate(done));
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(mode: "held-status" | "failed-status" | "held-file" | "held-wrap-up" | "fast" = "fast",
  logger = pino({ level: "silent" }), platform: "discord" | "google-chat" = "discord", agentId = "claude", harness = agentId) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const dir = mkdtempSync(path.join(tmpdir(), "seam-live-delivery-"));
  const store = new SessionStore(path.join(dir, "test.db"));
  const statusGate = deferred();
  const fileGate = deferred();
  const statusStarted = deferred();
  const fileStarted = deferred();
  const wrapUpGate = deferred();
  const wrapUpStarted = deferred();
  let inPrompt = false;
  let heldStatus = false;
  let statusReleased = false;
  let run: Promise<void> | undefined;
  const pending: Promise<void>[] = [];
  const profile = { id: agentId, harness, defaultModel: "fixture-model" } as AgentAdapter;
  const runtime = new AgentRuntime({ profile, logger: logger as never,
    spawnFn: () => { throw new Error("provider spawning forbidden"); } });
  const feed = (update: SessionUpdate) => {
    const received = (runtime as unknown as {
      handleSessionUpdate(update: SessionUpdate): Promise<void>;
    }).handleSessionUpdate(update);
    pending.push(received);
    return received;
  };
  const updates: SessionUpdate[] = [
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
    { sessionUpdate: "tool_call", toolCallId: "bash", title: "Bash", kind: "execute" },
    { sessionUpdate: "tool_call_update", toolCallId: "bash", status: "completed" },
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "final thinking" } },
    ...(mode === "held-file" ? [{ sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "AA==", mimeType: "image/png" } } as SessionUpdate] : []),
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } },
  ];
  const prompt = vi.fn(async () => {
    inPrompt = true;
    vi.setSystemTime(Date.now() + 3_000);
    for (const update of updates) void feed(update);
    return { stopReason: "end_turn" };
  });
  Object.assign(runtime, { connection: { prompt }, sessionId: "fixture-acp", promptCapabilities: {},
    sessionInfo: { sessionId: "fixture-acp", availableModels: [], currentModelId: "fixture-model" } });
  const now = new Date().toISOString();
  const record = { id: `${platform}:100`, platform, channelRef: "100", parentRef: null,
    agentId, acpSessionId: "fixture-acp", repoPath: dir, configJson: "{}",
    createdUtc: now, updatedUtc: now };
  store.upsert(record);
  store.admitInbound({ messageId: "1", platform, channelRef: record.channelRef,
    parentRef: null, sessionRecordId: record.id, authorId: "user", authorName: "User",
    text: "synthetic task", attachments: [], createdUtc: now });
  store.claimInbound("1", 0, now);
  const messages: string[] = [];
  const edits: Array<{ id: string; panel: StructuredPanel }> = [];
  const router = testSessionRouter({
    listProfiles: () => [profile], ensureSessionRecord: () => record, getProfile: () => profile,
    getRuntime: () => runtime, getOrStartRuntime: async () => runtime, isBusy: () => runtime.busy,
    abortTurn: vi.fn(async () => "idle"), invalidate: vi.fn(async () => {}),
    describeConfig: () => ({ agent: { value: agentId }, location: { value: "local" },
      model: { value: "fixture-model" }, effort: { value: null }, cwd: { value: dir }, fastMode: { value: false } }),
  });
  const adapter = {
    sendPanel: vi.fn(async (channel: IncomingMessage["channel"]) => ({ channel, id: "card" })),
    editPanel: vi.fn(async (ref: { id: string }, panel: StructuredPanel) => {
      edits.push({ id: ref.id, panel });
      if (!inPrompt) return;
      if (mode === "failed-status") throw new Error("synthetic status write failed");
      if (mode === "held-status" && !statusReleased) {
        heldStatus = true;
        statusStarted.resolve();
        await statusGate.promise;
      }
    }),
    sendMessage: vi.fn(async (channel: IncomingMessage["channel"], text: string, _delivery?: { nonce?: string; enforceNonce?: boolean }) => {
      messages.push(text); return { channel, id: `message-${messages.length}` };
    }),
    sendFile: vi.fn(async (..._args: Parameters<NonNullable<ChatAdapter["sendFile"]>>): Promise<MessageRef | undefined> => {
      fileStarted.resolve();
      if (mode === "held-file") await fileGate.promise;
    }),
    findMessageByNonce: vi.fn(async () => ({ status: "absent" })),
    editMessage: vi.fn(async () => {}),
  };
  const orch = new Orchestrator({ logger: logger as never, store, renderer: discordRenderer,
    modelCatalog: fixtureModelCatalog([profile]), router: router as never, adapter: adapter as never,
    config: { DATA_DIR: dir, REPOS_ROOT: dir, ATTACH_ROOTS: [], TURN_TIMEOUT_SECONDS: 60, REPO_EMOJIS: new Map(),
      DEFAULT_MODEL: "fixture-model", AGY_AUTO_COMPACT_THRESHOLD: 0.8,
      channelPresets: new Map(), threadPresets: new Map() } as never });
  if (mode === "held-wrap-up") orch.setVoiceConsoleController({
    hasActiveBinding: () => true,
    beginVisibleTurn: () => ({ consoleId: "c", bindingId: "b", turnId: "inbound-1" }),
    acceptVisibleAgentText: () => {},
    finishVisibleTurn: async () => { wrapUpStarted.resolve(); await wrapUpGate.promise; },
    cancelVisibleTurn: async () => {}, markBindingActivitySettled: async () => {},
  } as never);
  const internals = orch as unknown as {
    queueOnChannel<T>(channel: string, task: (fence: { channelId: string; epoch: number }) => Promise<T>): Promise<T>;
    handleIncomingMessageInner(message: IncomingMessage, fence: { channelId: string; epoch: number }): Promise<void>;
  };
  const releaseStatus = () => { statusReleased = true; statusGate.resolve(); };
  cleanups.push(async () => {
    releaseStatus(); fileGate.resolve(); wrapUpGate.resolve();
    await Promise.allSettled([...pending, ...(run ? [run] : [])]);
    await flush();
    orch.stopSentinelWatcher();
    store.close(); rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, runtime, router, adapter, orch, prompt, messages, edits, feed, fileGate, releaseStatus,
    wrapUpStarted: wrapUpStarted.promise, releaseWrapUp: wrapUpGate.resolve,
    statusStarted: statusStarted.promise, fileStarted: fileStarted.promise,
    heldStatus: () => heldStatus,
    run: () => {
      run = internals.queueOnChannel("100", async (fence) => {
        await internals.handleIncomingMessageInner({ messageId: "1", channel: { platform, id: "100" },
          authorId: "user", authorIsBot: false, text: "synthetic task" }, fence);
        store.completeInbound("1", fence.epoch, new Date().toISOString());
      });
      void run.catch(() => {});
      return run;
    },
  };
}

describe("live-turn status and answer delivery", () => {
  const attach = (filename: string) => `\`\`\`seam-attach\n${filename}\n\`\`\``;
  const say = (text: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

  it("posts both captions and files in stream order before the human turn ends", async () => {
    const h = setup();
    const gate = deferred();
    const visible: string[] = [];
    const sendText = h.adapter.sendMessage.getMockImplementation()!;
    h.adapter.sendMessage.mockImplementation(async (...args) => {
      visible.push(args[1].trim());
      return sendText(...args);
    });
    h.adapter.sendFile.mockImplementation(async (channel, file) => {
      visible.push(file.filename);
      return { channel, id: file.filename };
    });
    for (const file of ["one.txt", "two.txt"]) writeFileSync(path.join(h.dir, file), file);
    h.prompt.mockImplementationOnce(async () => {
      await h.feed(say(["Caption one", attach("one.txt"), "Caption two", attach("two.txt")].join("\n\n")));
      await gate.promise;
      return { stopReason: "end_turn" };
    });
    const turn = h.run();
    try {
      await vi.waitFor(() => expect(visible).toEqual(["Caption one", "one.txt", "Caption two", "two.txt"]));
      expect(h.store.turnAttempts.get("inbound-1")?.state).toBe("active");
    } finally { gate.resolve(); await turn; }
  });

  it.each(["cancel", "timeout", "error", "reauth", "suspended"] as const)("keeps a file written before a human turn ends by %s", async reason => {
    const h = setup();
    const gate = deferred();
    const wrote = deferred();
    writeFileSync(path.join(h.dir, "keep.txt"), "synthetic proof");
    vi.spyOn(h.runtime, "cancel").mockResolvedValue();
    vi.spyOn(h.orch as any, "postReauthCard").mockResolvedValue(undefined);
    vi.spyOn(h.runtime, "prompt").mockImplementationOnce(async () => {
      await h.feed(say(attach("keep.txt")));
      wrote.resolve();
      if (reason === "timeout") await gate.promise;
      if (reason === "error") throw new Error("synthetic prompt failure");
      if (reason === "reauth") throw new ReauthParked({ action: "park", reason: "synthetic sign-in failure",
        park: { errorKind: "auth_required" } }, new Error("synthetic sign-in failure"));
      if (reason === "suspended") throw DispatchSuspendedError.shutdown("inbound-1", "synthetic handover");
      return { stopReason: reason === "cancel" ? "cancelled" : "end_turn", cancelled: reason === "cancel" };
    });
    const turn = h.run().catch(() => {});
    try {
      await wrote.promise;
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(65_000);
      await turn;
      expect(h.adapter.sendFile).toHaveBeenCalledTimes(1);
      expect(h.adapter.sendFile.mock.calls[0]?.[1].filename).toBe("keep.txt");
      if (reason === "timeout") expect(h.store.turnAttempts.get("inbound-1")?.outcome?.error).toBe("turn timed out");
    } finally { gate.resolve(); }
  });

  it.each([false, true])("recovers text and ordered files after the first upload (lost acknowledgement: %s)", async lost => {
    const h = setup();
    const filenames = ["first.txt", "second.txt", "third.txt"];
    for (const filename of filenames) writeFileSync(path.join(h.dir, filename), filename);
    const fences = filenames.map(filename => `\`\`\`seam-attach\n${filename}\n\`\`\``);
    h.prompt.mockImplementationOnce(async () => {
      await h.feed({ sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: [ANSWER, fences[0], "last paragraph", ...fences.slice(1)].join("\n\n") } });
      return { stopReason: "end_turn" };
    });
    const accepted: string[] = [];
    const nonces = new Map<string, string>();
    let interrupted = false;
    let resumed = false;
    h.adapter.findMessageByNonce.mockRejectedValue(new Error("controller stopped"));
    const receipts: unknown[] = [];
    h.adapter.sendFile.mockImplementation(async (channel, file, delivery) => {
      receipts.push(h.store.turnAttempts.get("inbound-1"));
      if (!resumed && (interrupted || (!lost && file.filename === filenames[1]))) {
        interrupted = true;
        throw new Error("restart before upload");
      }
      const id = String(nonces.size);
      accepted.push(file.filename);
      expect(delivery?.nonce).toBeTruthy();
      nonces.set(delivery!.nonce, id);
      if (lost && accepted.length === 1) {
        interrupted = true;
        throw new Error("restart after upload, before acknowledgement");
      }
      return { channel, id };
    });
    await h.run();
    expect(h.messages.map(text => text.trim())).toEqual([ANSWER, "last paragraph"]);
    const attempt = h.store.turnAttempts.get("inbound-1");
    expect(attempt).toMatchObject({ state: "completed", deliveryDone: false, deliveryPayload: { kind: "messages" } });
    if (attempt?.deliveryPayload?.kind === "messages") {
      expect(attempt.deliveryPayload.texts.map(text => text.trim())).toEqual([ANSWER, fences[0], "last paragraph", ...fences.slice(1)]);
    }
    expect(receipts[0]).toMatchObject({ state: "active", deliveryDone: false });
    expect(accepted).toEqual(filenames.slice(0, 1));
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryPayload).toMatchObject({
      stream: lost ? { delivered: 1, acknowledged: [2] } : { delivered: 3 },
    });
    Object.assign(h.adapter, { findMessageByNonce: vi.fn(async (channel, nonce) =>
      nonces.has(nonce) ? { status: "found", message: { channel, id: nonces.get(nonce) } } : { status: "absent" }) });
    const reopened = new SessionStore(path.join(h.dir, "test.db"));
    try {
      resumed = true;
      Object.assign(h.orch, { store: reopened });
      vi.spyOn(h.orch as any, "checkResumePreconditions").mockResolvedValue("ok");
      await (h.orch as any).recoverInboundOutput();
      expect(h.messages.map(text => text.trim())).toEqual([ANSWER, "last paragraph"]);
      expect(accepted).toEqual(filenames);
      expect(reopened.turnAttempts.get("inbound-1")).toMatchObject({ deliveryDone: true,
        deliveryPayload: { stream: { delivered: 5 } } });
    } finally {
      Object.assign(h.orch, { store: h.store });
      reopened.close();
    }
  });

  it.each(["streamed", "final", "audio-only"] as const)("binds explicit speech to the actual %s inbound response", async mode => {
    const h = setup("fast", undefined, "discord");
    const appended = vi.fn(async () => {});
    Object.assign(h.adapter, { appendFile: appended });
    h.adapter.findMessageByNonce.mockImplementation(async (channel, nonce) => {
      const index = h.adapter.sendMessage.mock.calls.findIndex(call => call[2]?.nonce === nonce);
      if (mode === "audio-only") return { status: "found", message: { channel, id: "audio-only" } };
      return index < 0 ? { status: "absent" } : { status: "found", message: { channel, id: `message-${index + 1}` } };
    });
    const auto = vi.spyOn(h.orch as any, "maybeSpeakTurn").mockResolvedValue(undefined);
    h.prompt.mockImplementationOnce(async () => {
      const attempt = h.store.turnAttempts.get("inbound-1")!;
      expect(h.store.turnAttempts.recordReplyAudio(attempt, {
        requestKey: "speech", acpSessionId: "fixture-acp", state: "prepared",
        file: { filename: "speech.ogg", mimeType: "audio/ogg", dataBase64: Buffer.from("OggS").toString("base64") },
      })).toBe(true);
      if (mode !== "audio-only") {
        await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } });
        if (mode === "streamed") await vi.advanceTimersByTimeAsync(4_001);
      }
      return { stopReason: "end_turn" };
    });
    await h.run();
    expect(h.messages).toEqual(mode === "audio-only" ? [] : [ANSWER]);
    expect(appended).toHaveBeenCalledExactlyOnceWith(
      { channel: { platform: "discord", id: "100" }, id: mode === "audio-only" ? "audio-only" : "message-1" },
      { data: Buffer.from("OggS"), filename: "speech.ogg", mimeType: "audio/ogg" });
    expect(h.store.turnAttempts.get("inbound-1")?.replyAudio?.state).toBe("delivered");
    expect(auto).toHaveBeenCalledWith(expect.objectContaining({ alreadyHadAudio: true }));
    if (mode === "audio-only") expect(h.adapter.sendFile).toHaveBeenCalledOnce();
  });

  it.each([1_048_576, 128_000])("uses the latest AGY window %i for end-of-turn compaction", async size => {
    const h = setup("fast", undefined, "google-chat", "agy");
    const compact = vi.spyOn(h.orch as any, "runAgyAutoCompact").mockResolvedValue(undefined);
    h.prompt.mockImplementationOnce(async () => {
      await h.feed({ sessionUpdate: "usage_update", used: 120_000, size: 128_000 } as SessionUpdate);
      await h.feed({ sessionUpdate: "usage_update", used: 120_000, size } as SessionUpdate);
      await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } });
      return { stopReason: "end_turn" };
    });
    await h.run();
    expect(compact).toHaveBeenCalledTimes(size === 128_000 ? 1 : 0);
    expect(h.messages).toEqual([ANSWER]);
  });

  it("does not auto-compact an agy-acp thread, which has no transcript", async () => {
    const h = setup("fast", undefined, "google-chat", "agy-acp", "unknown");
    const compact = vi.spyOn(h.orch as any, "runAgyAutoCompact").mockResolvedValue(undefined);
    h.prompt.mockImplementationOnce(async () => {
      await h.feed({ sessionUpdate: "usage_update", used: 120_000, size: 128_000 } as SessionUpdate);
      await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } });
      return { stopReason: "end_turn" };
    });
    await h.run();
    expect(compact).not.toHaveBeenCalled();
    expect(h.messages).toEqual([ANSWER]);
  });

  it.each([
    { name: "missing host metadata", agentId: "agy", harness: "unknown" },
    { name: "a Google Cloud agent", agentId: "agy-vertex-school", harness: "agy" },
  ])("auto-compacts with $name", async ({ agentId, harness }) => {
    const h = setup("fast", undefined, "google-chat", agentId, harness);
    const compact = vi.spyOn(h.orch as any, "runAgyAutoCompact").mockResolvedValue(undefined);
    h.prompt.mockImplementationOnce(async () => {
      await h.feed({ sessionUpdate: "usage_update", used: 120_000, size: 128_000 } as SessionUpdate);
      await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } });
      return { stopReason: "end_turn" };
    });
    await h.run();
    expect(compact).toHaveBeenCalledOnce();
    expect(h.messages).toEqual([ANSWER]);
  });
  it.each(["google-chat", "discord"] as const)("keeps %s wrap-up owned after early FIFO release, past the old sweep grace", async platform => {
    const h = setup("held-wrap-up", undefined, platform);
    const running = h.run();
    await h.wrapUpStarted;
    await flush();
    expect(h.messages).toEqual([ANSWER]);
    expect(h.runtime.busy).toBe(false);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await h.orch.sweepWedgedQueues()).toEqual([]);
    expect(h.orch.inspectChannelQueue("100")).toMatchObject({ runtimeBusy: true, epoch: 0, ageMs: 0 });
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    expect(h.store.getInbound("1")).toMatchObject({ state: "running", queueEpoch: 0 });
    h.releaseWrapUp();
    await running;
    expect(h.store.getInbound("1")?.state).toBe("completed");
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    expect(h.prompt).toHaveBeenCalledOnce();
    expect(h.messages).toEqual([ANSWER]);
  });

  it("records successful incremental text before the ACP terminal response", async () => {
    const h = setup();
    const terminal = deferred();
    const received = deferred();
    h.prompt.mockImplementationOnce(async () => {
      await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } });
      received.resolve();
      await terminal.promise;
      return { stopReason: "end_turn" };
    });
    const running = h.run();
    await received.promise;
    await vi.advanceTimersByTimeAsync(4_001);
    try {
      expect(h.messages).toEqual([ANSWER]);
      expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "active", deliveryDone: false,
        deliveryNonce: deliveryNonce("inbound-1"), deliveryChannel: "100",
        deliveryPayload: { kind: "messages", texts: [ANSWER], stream: { delivered: 1 } } });
      expect(h.adapter.sendMessage.mock.calls[0]?.[2]).toEqual({
        nonce: deliveryChunkNonce(deliveryNonce("inbound-1"), 0), enforceNonce: true,
      });
    } finally { terminal.resolve(); await running; }
    expect(h.messages).toEqual([ANSWER]);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
  });
  it("drops a permanent 50035 rejection without resending it or logging it again", async () => {
    const logs: Array<Record<string, any>> = [];
    const logger = pino({ level: "warn" }, { write: line => { logs.push(JSON.parse(line)); } });
    const h = setup("fast", logger);
    const paragraph = "a".repeat(900);
    const error = Object.assign(new Error("Invalid Form Body"), { code: 50035, status: 400 });
    const send = h.adapter.sendMessage.getMockImplementation()!;
    const rejected: string[] = [];
    h.adapter.sendMessage.mockImplementation(async (channel, text) => {
      if (text.includes(paragraph)) { rejected.push(text); throw error; }
      return send(channel, text);
    });
    h.prompt.mockImplementationOnce(async () => {
      await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${paragraph}\n\n` } });
      await flush();
      await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Closing reply." } });
      return { stopReason: "end_turn" };
    });
    await h.run();
    expect(rejected).toEqual([paragraph]);
    expect(h.messages).toEqual(["Closing reply."]);
    expect(logs.filter(log => log.err?.message === error.message)).toEqual([
      expect.objectContaining({ msg: "assistant text send failed", thread: "100", turn: "inbound-1",
        chars: paragraph.length, err: expect.objectContaining({ code: 50035 }) }),
    ]);
  });

  it("logs a failed background text send once and delivers its retained source at the end", async () => {
    const logs: Array<Record<string, any>> = [];
    const logger = pino({ level: "warn" }, { write: line => { logs.push(JSON.parse(line)); } });
    const h = setup("fast", logger);
    const paragraph = "a".repeat(900);
    const error = Object.assign(new Error("Missing Access"), { code: 50001 });
    h.adapter.sendMessage.mockRejectedValueOnce(error);
    h.prompt.mockImplementationOnce(async () => {
      await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${paragraph}\n\n` } });
      await flush();
      expect(h.messages).toEqual([]);
      await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Closing reply." } });
      return { stopReason: "end_turn" };
    });
    await h.run();
    expect(h.messages).toEqual([paragraph, "Closing reply."]);
    expect(h.store.turnAttempts.get("inbound-1")?.outcome).toMatchObject({
      output: `${paragraph}\n\nClosing reply.`, status: "completed",
    });
    expect(logs.filter(log => log.msg === "assistant text send failed")).toEqual([
      expect.objectContaining({ thread: "100", turn: "inbound-1", chars: paragraph.length,
        err: expect.objectContaining({ message: "Missing Access", code: 50001 }) }),
    ]);
    expect(logs.filter(log => log.err?.message === error.message)).toHaveLength(1);
  });

  it("delivers and releases the turn while a >5 s status edit remains held, then survives queue recovery", async () => {
    const h = setup("held-status");
    let finished = false;
    const running = h.run().then(() => { finished = true; });
    await h.statusStarted;
    expect(h.heldStatus()).toBe(true);
    await vi.advanceTimersByTimeAsync(6_000);
    await running;

    expect(h.messages).toEqual([ANSWER]);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: true,
      outcome: { output: ANSWER, status: "completed" } });
    expect(finished).toBe(true);
    expect(h.orch.isChannelBusy("100")).toBe(false);
    expect(await h.orch.recoverChannel("100", "force")).toMatchObject({ ok: true, epoch: 1 });

    h.releaseStatus();
    await running;
    await flush();
    expect(h.messages).toEqual([ANSWER]);
    expect(h.store.turnAttempts.get("inbound-1")?.outcome?.output).toBe(ANSWER);
    expect(h.edits.at(-1)?.panel.title).toBe("Done");
    expect(h.edits).toHaveLength(3); // Initial Thinking, held live edit, latest Done.
  });

  it("keeps received answer updates pending rather than completing empty after five seconds", async () => {
    const h = setup("held-file");
    const running = h.run();
    await h.fileStarted;
    expect(h.adapter.sendFile).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(6_000);
    await flush();

    expect(h.store.turnAttempts.get("inbound-1")?.state).toBe("active");
    expect(h.messages).toEqual([]);
    expect(h.orch.inspectChannelQueue("100")).toMatchObject({ state: "runtime_busy", epoch: 0 });
    expect(await h.orch.sweepWedgedQueues()).toEqual([]);
    expect(h.router.abortTurn).not.toHaveBeenCalled();

    h.fileGate.resolve();
    await running;
    expect(h.messages).toEqual([ANSWER]);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: true,
      outcome: { output: ANSWER, status: "completed" } });
  });

  it("does not fail or lose the answer when status edits reject", async () => {
    const h = setup("failed-status");
    await h.run();
    await flush();
    expect(h.messages).toEqual([ANSWER]);
    expect(h.store.turnAttempts.get("inbound-1")?.outcome).toMatchObject({ output: ANSWER, status: "completed" });
    expect(h.orch.isChannelBusy("100")).toBe(false);
  });

  it("drains notifications queued alongside the prompt response before deciding the answer is empty", async () => {
    const h = setup();
    h.prompt.mockImplementationOnce(async () => {
      setImmediate(() => {
        for (const text of ["synthetic", " ", "answer"]) {
          void h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
        }
      });
      return { stopReason: "end_turn" };
    });
    await h.run();
    expect(h.messages).toEqual([ANSWER]);
    expect(h.store.turnAttempts.get("inbound-1")?.outcome?.output).toBe(ANSWER);
  });
});
