import { testSessionRouter, testSessionStore } from "./helpers/session-fixture.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { pino } from "pino";
import * as voiceReplies from "../packages/core/src/core/audio/voice-replies.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { dispatchDirs, type DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import type { SessionRecord, StructuredPanel } from "../packages/core/src/core/types.js";
import type { ChannelRef, MessageRef } from "../packages/core/src/platforms/chat-adapter.js";
import { discordHistory } from "./helpers/discord-history.js";

const silent = pino({ level: "silent" }) as unknown as Logger;

const record = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "discord:thread-w",
  platform: "discord",
  channelRef: "thread-w",
  parentRef: null,
  agentId: "claude",
  acpSessionId: "acp-1",
  repoPath: "/repo",
  configJson: "{}",
  createdUtc: "2026-01-01T00:00:00Z",
  updatedUtc: "2026-01-01T00:00:00Z",
  ...over,
});

/** A fake ACP runtime whose `prompt` streams `chunks` through the handler the
 *  orchestrator registers, then returns a clean stop. Records ordering into a
 *  shared log so a test can prove the indicator posts BEFORE the turn runs. */
function fakeRuntime(chunks: string[], log: string[], alreadyProvidesAudio = false) {
  let handler: ((e: unknown) => void | Promise<void>) | undefined;
  return {
    onEvent(h: (e: unknown) => void | Promise<void>) {
      handler = h;
    },
    async prompt() {
      log.push("prompt-start");
      for (const text of chunks) {
        await handler?.({ kind: "agent-text", text });
      }
      if (alreadyProvidesAudio) {
        await handler?.({
          kind: "agent-file",
          filename: "agent-audio.ogg",
          mimeType: "audio/ogg",
          base64: false,
          data: "agent audio",
        });
      }
      return { stopReason: "end_turn" };
    },
    async idle() {},
    getSessionInfo() {
      return { sessionId: "acp-1" };
    },
    async dispose() {},
  };
}

/** A spy adapter recording every render call, in order. */
function spyAdapter(log: string[]) {
  const calls = {
    sendPanel: [] as Array<{ channel: ChannelRef; panel: StructuredPanel }>,
    editPanel: [] as Array<{ ref: MessageRef; panel: StructuredPanel }>,
    sendMessage: [] as Array<{ channel: ChannelRef; text: string }>,
    editMessage: [] as Array<{ ref: MessageRef; text: string }>,
    sendFile: [] as Array<{ channel: ChannelRef; filename: string; body: string }>,
  };
  const adapter = {
    async sendPanel(channel: ChannelRef, panel: StructuredPanel): Promise<MessageRef> {
      calls.sendPanel.push({ channel, panel });
      log.push(`sendPanel:${panel.title.slice(0, 12)}`);
      return { channel, id: `msg-${calls.sendPanel.length}` };
    },
    async editPanel(ref: MessageRef, panel: StructuredPanel): Promise<void> {
      calls.editPanel.push({ ref, panel });
      log.push(`editPanel:${panel.title.slice(0, 12)}`);
    },
    async sendMessage(channel: ChannelRef, text: string): Promise<MessageRef> {
      calls.sendMessage.push({ channel, text });
      log.push(`sendMessage:${text.slice(0, 12)}`);
      return { channel, id: `msg-txt-${calls.sendMessage.length}` };
    },
    async editMessage(ref: MessageRef, text: string): Promise<void> {
      calls.editMessage.push({ ref, text });
      log.push(`editMessage:${text.slice(0, 12)}`);
    },
    async sendFile(
      channel: ChannelRef,
      file: { data: Buffer; filename: string; mimeType: string }
    ): Promise<MessageRef> {
      calls.sendFile.push({ channel, filename: file.filename, body: file.data.toString("utf8") });
      return { channel, id: `msg-file-${calls.sendFile.length}` };
    },
  };
  return { adapter, calls };
}

/** Build an Orchestrator whose router hands out `rt` for the live turn. */
function makeOrch(opts: {
  dataDir: string;
  rt: ReturnType<typeof fakeRuntime>;
  adapter: ReturnType<typeof spyAdapter>["adapter"];
  style?: "messages" | "card";
  voiceConsole?: any;
  tts?: boolean;
  logger?: Logger;
  store?: ReturnType<typeof testSessionStore>;
}): Orchestrator {
  const router = testSessionRouter({
    listProfiles: () => [],
    describeConfig: (row: SessionRecord) => ({
      agent: { value: row.agentId, source: "session config" },
      model: { value: "default", source: "default" },
      effort: { value: null, source: "default" },
      location: { value: "local", source: "default" },
      cwd: { value: row.repoPath, source: "default" },
    }),
    ensureSessionRecord: ({ channelRef }: { channelRef: string }) =>
      record({ id: `discord:${channelRef}`, channelRef }),
    getProfile: () => undefined,
    getOrStartRuntime: async () => opts.rt,
  });
  const store = opts.store ?? testSessionStore({
    getByChannel: () => null,
    getPresetByName: () => null,
    recordDelegation: () => {},
    // #170: dispatchInjectTurn now looks the spec up by exact id before
    // recording, so a pre-claimed report-back is not re-inserted. These
    // specs are never pre-ledgered, so the lookup finds nothing.
    getDelegation: () => null,
    updateDelegationStatus: () => {},
    getReportBackByCorrelation: () => null,
    tryRecordReportBack: (e: unknown) => e,
    getParkedByChannel: () => null,
  });
  const config = {
    DATA_DIR: opts.dataDir,
    REPOS_ROOT: "/repo",
    ATTACH_ROOTS: [],
    TURN_TIMEOUT_SECONDS: 60,
    DEFAULT_MODEL: "default",
    CHANNEL_PRESETS_FILE: undefined,
    SEAM_CONFIG_MUTATION_TIER_C_ENABLED: false,
    SEAM_DISPATCH_OUTPUT_STYLE: opts.style ?? "messages",
    // These tests exercise the PLAIN OUTPUT streaming path in isolation, so the
    // additive status panel is off — which is also the contract that "false
    // restores the ▶ line". Panel-on behavior is covered in
    // dispatch-status-panel.test.ts.
    SEAM_DISPATCH_STATUS_PANEL: false,
    channelPresets: new Map(),
    threadPresets: new Map(opts.tts ? [["thread-w", { tts: true, ttsVoice: "Kore", ttsPace: "fast" }]] : []),
    SEAM_GEMINI_SPEECH_PROVIDER: "vertex",
  };
  const orchestrator = new Orchestrator({
    logger: opts.logger ?? silent,
    config: config as any,
    adapter: opts.adapter as any,
    router: router as any,
    store: store as any,
    renderer: {} as any,
    modelCatalog: fixtureModelCatalog([]),
  });
  if (opts.voiceConsole) orchestrator.setVoiceConsoleController(opts.voiceConsole);
  return orchestrator;
}

function baseSpec(over: Partial<DispatchSpec> = {}): DispatchSpec {
  return {
    id: "disp-1",
    target: "thread-w",
    prompt: "do the thing",
    session: "live",
    kind: "handoff",
    correlationId: "corr-1",
    createdUtc: "2026-01-01T00:00:00Z",
    ...over,
  };
}

let dataDir: string;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-stream-test-"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("bounded dispatch streaming", () => {
  it("keeps streaming both captions and files during a handoff", async () => {
    const log: string[] = [];
    const rt = fakeRuntime([], log);
    let feed: (update: unknown) => void | Promise<void>;
    rt.onEvent = handler => { feed = handler; };
    const { adapter } = spyAdapter(log);
    const visible: string[] = [];
    const originalText = adapter.sendMessage;
    const originalFile = adapter.sendFile;
    vi.spyOn(adapter, "sendMessage").mockImplementation(async (channel, text) => {
      if (text.includes("Caption")) visible.push(text.trim());
      return originalText(channel, text);
    });
    vi.spyOn(adapter, "sendFile").mockImplementation(async (channel, file) => {
      visible.push(file.filename);
      return originalFile(channel, file);
    });
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    for (const file of ["one.txt", "two.txt"]) fs.writeFileSync(path.join(dataDir, file), file);
    vi.spyOn(rt, "prompt").mockImplementation(async () => {
      await feed({ kind: "agent-text", text: "Caption one\n\n\`\`\`seam-attach\none.txt\n\`\`\`\n\nCaption two\n\n\`\`\`seam-attach\ntwo.txt\n\`\`\`" });
      await hold;
      return { stopReason: "end_turn" };
    });
    const orch = makeOrch({ dataDir, rt, adapter });
    (orch as any).config.REPOS_ROOT = dataDir;
    const turn = orch.dispatchInjectTurn(baseSpec());
    void turn.catch(() => {});
    try {
      await vi.waitFor(() => expect(visible).toEqual(["Caption one", "one.txt", "Caption two", "two.txt"]));
    } finally { release(); await turn; }
  });

  it.each([
    { name: "queued soft callback", body: "A".repeat(9951) + "\n\nTAIL-1211" },
    { name: "forced long prefix before an open link", body: "B".repeat(8957) + "[open](https://example.test/unfinished" },
    { name: "ordinary closed link", body: "Normal line\nwith [closed](https://example.test/ok) and terminal text." },
    { name: "terminal open link", body: "[open](https://example.test/" + "u".repeat(4300) },
  ])("records and acknowledges the complete intended output once for $name", async ({ body }) => {
    const gate = () => {
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { release = resolve; });
      return { waiting, release };
    };
    const first = gate(), ack = gate(), fed = gate();
    const lead = "START-1211 " + "s".repeat(900);
    const log: string[] = [], warnings: any[] = [];
    const logger = pino({ level: "warn" }, { write: line => { warnings.push(JSON.parse(line)); } }) as unknown as Logger;
    const rt = fakeRuntime([], log);
    let handler: any;
    rt.onEvent = h => { handler = h; };
    const chunks = [lead + "\n\n", body.slice(0, 1), body.slice(1)];
    const prompt = vi.spyOn(rt, "prompt").mockImplementation(async (_text: string, _attachments: unknown, opts: any) => {
      await opts.onRemoteRecovery({ version: 1, slot: 11, submissionId: "synthetic-bounds-1211",
        acpSessionId: "acp-1", delegatedUtc: new Date().toISOString() });
      await handler({ kind: "agent-text", text: chunks[0] });
      await first.waiting;
      for (const text of chunks.slice(1)) await handler({ kind: "agent-text", text });
      fed.release();
      return { stopReason: "end_turn" };
    });
    const { adapter } = spyAdapter(log);
    const attempted: Array<{ text: string; nonce: string }> = [], visible: string[] = [];
    const history = discordHistory();
    vi.spyOn(adapter, "sendMessage").mockImplementation(async (channel, text, delivery?: any) => {
      if (delivery?.nonce) {
        attempted.push({ text, nonce: delivery.nonce });
        if (text.length > 2000) throw Object.assign(new Error("synthetic content exceeds 2000"), { code: 50035, status: 400 });
        if (text === lead) { first.release(); await ack.waiting; }
        visible.push(text);
        history.post(channel.id, { content: text });
      }
      return { channel, id: `message-${visible.length}` };
    });
    Object.assign(adapter, { findMessageByNonce: history.find });
    const orch = makeOrch({ dataDir, rt, adapter, logger });
    const turn = orch.dispatchInjectTurn(baseSpec({ id: "bounds-1211", returnTo: "thread-caller" }));
    try { await fed.waiting; }
    finally { ack.release(); await turn; }
    const result = await turn;
    await orch.reconcileRemoteRecoveries();
    const attempt = (orch as any).store.turnAttempts.get("bounds-1211");
    const expected = lead + body;
    expect(Math.max(...attempted.map(part => part.text.length))).toBeLessThanOrEqual(1800);
    expect(visible.join("")).toBe(expected);
    expect(attempted.map(part => part.text)).toEqual(visible);
    expect(new Set(attempted.map(part => part.nonce)).size).toBe(visible.length);
    expect(prompt).toHaveBeenCalledOnce();
    expect(result.output).toBe(chunks.join(""));
    expect(attempt).toMatchObject({ state: "completed", deliveryDone: true, deliveryAbandonedReason: null, deliveryUncertainReason: null });
    expect(attempt.outcome.output).toBe(chunks.join(""));
    expect(attempt.deliveryPayload).toMatchObject({ kind: "messages", texts: visible, stream: { delivered: visible.length } });
    expect(attempt.deliveryPayload.texts.join("")).toBe(expected);
    expect(warnings.filter(row => row.msg === "assistant text send failed")).toEqual([]);
    const pending = (await readdir(dispatchDirs(dataDir).pending)).filter(f => f.endsWith(".json"));
    expect(pending).toHaveLength(1);
    const onward = JSON.parse(await readFile(path.join(dispatchDirs(dataDir).pending, pending[0]!), "utf8"));
    expect(onward.prompt).toContain(chunks.join(""));
  });
});

describe("completed dispatch voice replies", () => {
  const reply = "The destination thread gets a voice reply.";
  const ogg = Buffer.from("voice fixture");
  const mockSpeech = () => vi.spyOn(voiceReplies, "speakReplyToOgg").mockResolvedValue({
    ok: true,
    ogg,
    filename: "reply.ogg",
    mimeType: "audio/ogg",
    voiceMessage: { durationSeconds: 2, waveform: "AQID" },
  });

  it.each([
    { kind: "forward", stream: true, style: "messages" },
    { kind: "handoff", stream: false, style: "card" },
    { kind: "report_back", stream: true, style: "card" },
  ] as const)("speaks a completed $kind in its destination", async ({ kind, stream, style }) => {
    const log: string[] = [];
    const rt = fakeRuntime([reply], log);
    const { adapter, calls } = spyAdapter(log);
    const sendFile = vi.spyOn(adapter, "sendFile");
    const speak = mockSpeech();
    const orch = makeOrch({ dataDir, rt, adapter, style, tts: true });
    await orch.dispatchInjectTurn(baseSpec({ kind, stream, originThreadRef: "caller" }));
    const text = [...calls.sendMessage, ...calls.editMessage].map(call => call.text);
    const panels = [...calls.sendPanel, ...calls.editPanel].map(call => call.panel.description);
    expect([...text, ...panels].some(body => body?.includes(reply))).toBe(true);
    expect(speak).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: reply,
      voice: "Kore",
      pace: "fast",
    }));
    expect(sendFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "thread-w" }), {
      data: ogg,
      filename: "reply.ogg",
      mimeType: "audio/ogg",
      speech: true,
      voiceMessage: { durationSeconds: 2, waveform: "AQID" },
    });
  });

  it("keeps disabled TTS silent", async () => {
    const log: string[] = [];
    const rt = fakeRuntime([reply], log);
    const { adapter } = spyAdapter(log);
    const speak = mockSpeech();
    const orch = makeOrch({ dataDir, rt, adapter });
    await orch.dispatchInjectTurn(baseSpec());
    expect(speak).not.toHaveBeenCalled();
  });

  it("uses visible prose without reading an attachment fence aloud", async () => {
    const log: string[] = [];
    const rt = fakeRuntime([reply + "\n\n```seam-attach\n/path/to/an/attachment\n```"], log);
    const { adapter } = spyAdapter(log);
    const speak = mockSpeech();
    const orch = makeOrch({ dataDir, rt, adapter, tts: true });
    await orch.dispatchInjectTurn(baseSpec());
    expect(speak).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: reply }));
  });

  it("keeps the agent's own audio as the only audio file", async () => {
    const log: string[] = [];
    const rt = fakeRuntime([reply], log, true);
    const { adapter, calls } = spyAdapter(log);
    const speak = mockSpeech();
    const orch = makeOrch({ dataDir, rt, adapter, tts: true });
    await orch.dispatchInjectTurn(baseSpec());
    expect(speak).not.toHaveBeenCalled();
    expect(calls.sendFile.map(file => file.filename)).toEqual(["agent-audio.ogg"]);
  });

  it("keeps cancelled partial replies silent", async () => {
    const log: string[] = [];
    const rt = fakeRuntime([reply], log);
    const prompt = rt.prompt;
    vi.spyOn(rt, "prompt").mockImplementation(async () => ({ ...await prompt(), cancelled: true }));
    const { adapter } = spyAdapter(log);
    const speak = mockSpeech();
    const orch = makeOrch({ dataDir, rt, adapter, tts: true });
    await orch.dispatchInjectTurn(baseSpec());
    expect(speak).not.toHaveBeenCalled();
  });
});

describe('dispatchInjectTurn: start indicator + live streaming ("card" style)', () => {
  it("drops a permanent 50035 rejection without resending the rejected segment", async () => {
    const logs: Array<Record<string, any>> = [];
    const logger = pino({ level: "warn" }, { write: line => { logs.push(JSON.parse(line)); } });
    const log: string[] = [];
    const paragraph = "a".repeat(900);
    const rt = fakeRuntime([`${paragraph}\n\n`, "Closing reply."], log);
    const { adapter, calls } = spyAdapter(log);
    const send = adapter.sendMessage.bind(adapter);
    const error = Object.assign(new Error("Invalid Form Body"), { code: 50035, status: 400 });
    const rejected: string[] = [];
    vi.spyOn(adapter, "sendMessage").mockImplementation(async (channel, text) => {
      if (text.includes(paragraph)) { rejected.push(text); throw error; }
      return send(channel, text);
    });
    const orch = makeOrch({ dataDir, rt, adapter, logger });
    await orch.dispatchInjectTurn(baseSpec());
    expect(rejected).toEqual([paragraph]);
    expect(calls.sendMessage.slice(1).map(call => call.text)).toEqual(["Closing reply."]);
    expect(logs.filter(line => line.err?.message === error.message)).toEqual([
      expect.objectContaining({ msg: "assistant text send failed", thread: "thread-w", dispatch: "disp-1",
        chars: paragraph.length, err: expect.objectContaining({ code: 50035 }) }),
    ]);
  });

  it("logs a rejected message once with its Discord cause and retains it for the final drain", async () => {
    const logs: Array<Record<string, any>> = [];
    const logger = pino({ level: "warn" }, { write: line => { logs.push(JSON.parse(line)); } });
    const log: string[] = [];
    const paragraph = "a".repeat(900);
    const rt = fakeRuntime([`${paragraph}\n\n`, "Closing reply."], log);
    const { adapter, calls } = spyAdapter(log);
    const send = adapter.sendMessage.bind(adapter);
    const error = Object.assign(new Error("Missing Access"), { code: 50001 });
    let rejected = false;
    vi.spyOn(adapter, "sendMessage").mockImplementation(async (channel, text) => {
      if (text === paragraph && !rejected) { rejected = true; throw error; }
      return send(channel, text);
    });
    const orch = makeOrch({ dataDir, rt, adapter, logger });
    const result = await orch.dispatchInjectTurn(baseSpec());
    expect(result.output).toBe(`${paragraph}\n\nClosing reply.`);
    expect(calls.sendMessage.slice(1).map(call => call.text))
      .toEqual([paragraph, "Closing reply."]);
    expect(logs.filter(line => line.err?.message === error.message)).toEqual([
      expect.objectContaining({ msg: "assistant text send failed", thread: "thread-w", dispatch: "disp-1",
        chars: paragraph.length, err: expect.objectContaining({ code: 50001 }) }),
    ]);
  });

  it("adds thread and character count to the existing failed-edit warning", async () => {
    const logs: Array<Record<string, any>> = [];
    const logger = pino({ level: "warn" }, { write: line => { logs.push(JSON.parse(line)); } });
    const log: string[] = [];
    const paragraph = "a".repeat(900);
    const rt = fakeRuntime([`${paragraph}\n\n`, "Closing reply."], log);
    const { adapter } = spyAdapter(log);
    const error = Object.assign(new Error("Unknown Message"), { code: 10008 });
    vi.spyOn(adapter, "editPanel").mockRejectedValueOnce(error);
    const orch = makeOrch({ dataDir, rt, adapter, logger, style: "card" });
    const result = await orch.dispatchInjectTurn(baseSpec());
    expect(result.output).toBe(`${paragraph}\n\nClosing reply.`);
    expect(logs.filter(line => line.err?.message === error.message)).toEqual([
      expect.objectContaining({ msg: "dispatch: stream edit failed", thread: "thread-w", dispatch: "disp-1",
        chars: paragraph.length, err: expect.objectContaining({ code: 10008 }) }),
    ]);
  });

  it.each([
    { style: "messages" as const, stream: true },
    { style: "card" as const, stream: true },
    { style: "messages" as const, stream: false },
    { style: "card" as const, stream: false },
  ])("returns a handoff choice question to its caller for $style / stream=$stream", async ({ style, stream }) => {
    const log: string[] = [];
    const rt = fakeRuntime(["Before\n\n```seam-", 'choice\n{"title":"Pick","options":[{"label":"Continue","kind":"prompt","payload":"continue"}]}\n', "```\n\nAfter"], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter, style });
    (orch as any).store.getByChannel = () => record();
    (orch as any).effectiveCwd = () => "/repo";
    const publish = vi.spyOn(orch, "createChoice").mockResolvedValue({ ok: true, choiceId: "choice", messageId: "card" });
    const prompt = vi.spyOn(rt, "prompt");
    const result = await orch.dispatchInjectTurn(baseSpec({ kind: "handoff", originThreadRef: "caller", stream }));
    expect(publish).not.toHaveBeenCalled();
    expect(result.output).toContain("Question for you: Pick");
    expect(result.output).toContain("- Continue");
    expect(result.output).not.toContain("seam-choice");
    expect(prompt).toHaveBeenCalledOnce();
    const harness = String(prompt.mock.calls[0]?.[0]);
    expect(harness).toContain("thread caller (an agent)");
    expect(harness).not.toContain("To publish a frozen click-card");
    const displayed = [...calls.sendMessage.map(m => m.text), ...calls.sendPanel.map(m => m.panel.description),
      ...calls.editPanel.map(m => m.panel.description)].join("");
    expect(displayed).not.toContain("seam-choice");
    expect(displayed).toContain("Before");
    expect(displayed).toContain("After");
  });

  it.each(["forward", "report_back", "wake", "scheduled"] as const)("a %s advertises and publishes choice fences", async kind => {
    const log: string[] = [];
    const rt = fakeRuntime(['```seam-choice\n{"title":"Pick","options":[{"label":"Continue","kind":"prompt","payload":"continue"}]}\n```'], log);
    const { adapter } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter });
    (orch as any).store.getByChannel = () => record();
    (orch as any).effectiveCwd = () => "/repo";
    // A live schedule runs as its creator, read from the stored occurrence.
    if (kind === "scheduled") (orch as any).store.scheduledOccurrences.get = () => ({ row: { createdBy: "owner" } });
    const publish = vi.spyOn(orch, "createChoice").mockResolvedValue({ ok: true, choiceId: "choice", messageId: "card" });
    const prompt = vi.spyOn(rt, "prompt");
    const result = await orch.dispatchInjectTurn(baseSpec({ kind, originThreadRef: "caller" }));
    expect(publish).toHaveBeenCalledOnce();
    expect(String(prompt.mock.calls[0]?.[0])).toContain("To publish a frozen click-card");
    expect(result.output).toContain("seam-choice");
  });

  it("publishes visible generic-dispatch prose exactly once and awaits source-local drain", async () => {
    const log: string[] = [];
    const rt = fakeRuntime(["First visible sentence. ", "Second visible sentence."], log);
    const { adapter } = spyAdapter(log);
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => { releaseDrain = resolve; });
    const voiceConsole = {
      hasActiveBinding: () => true,
      beginVisibleTurn: vi.fn(() => ({ consoleId: "c", bindingId: "b", turnId: "dispatch:disp-1" })),
      acceptVisibleAgentText: vi.fn(),
      finishVisibleTurn: vi.fn(async () => drain),
      cancelVisibleTurn: vi.fn(async () => {}),
      markBindingActivitySettled: vi.fn(async () => {}),
    };
    const speak = vi.spyOn(voiceReplies, "speakReplyToOgg");
    const orch = makeOrch({ dataDir, rt, adapter, style: "card", voiceConsole, tts: true });

    let settled = false;
    const turn = orch.dispatchInjectTurn(baseSpec()).then((result) => {
      settled = true;
      return result;
    });
    await vi.waitFor(() => expect(voiceConsole.finishVisibleTurn).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    expect(voiceConsole.beginVisibleTurn).toHaveBeenCalledWith("thread-w", "dispatch:disp-1");
    expect(voiceConsole.acceptVisibleAgentText.mock.calls).toEqual([
      [expect.any(Object), 1, "First visible sentence. "],
      [expect.any(Object), 2, "Second visible sentence."],
    ]);
    releaseDrain();
    await expect(turn).resolves.toMatchObject({ output: "First visible sentence. Second visible sentence." });
    expect(voiceConsole.markBindingActivitySettled).toHaveBeenCalledWith("thread-w");
    expect(speak).not.toHaveBeenCalled();
  });

  it("keeps quiet/non-streamed dispatch completely out of the VC speech hook", async () => {
    const log: string[] = [];
    const rt = fakeRuntime(["Captured but intentionally quiet."], log);
    const { adapter } = spyAdapter(log);
    const voiceConsole = {
      hasActiveBinding: () => true,
      beginVisibleTurn: vi.fn(),
      acceptVisibleAgentText: vi.fn(),
      finishVisibleTurn: vi.fn(async () => {}),
      cancelVisibleTurn: vi.fn(async () => {}),
      markBindingActivitySettled: vi.fn(async () => {}),
    };
    const orch = makeOrch({ dataDir, rt, adapter, style: "card", voiceConsole });
    await orch.dispatchInjectTurn(baseSpec({ stream: false }));
    expect(voiceConsole.beginVisibleTurn).not.toHaveBeenCalled();
    expect(voiceConsole.acceptVisibleAgentText).not.toHaveBeenCalled();
    expect(voiceConsole.finishVisibleTurn).not.toHaveBeenCalled();
  });

  it("posts a start indicator BEFORE the turn runs", async () => {
    const log: string[] = [];
    const rt = fakeRuntime(["Hello ", "world"], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter, style: "card" });

    await orch.dispatchInjectTurn(baseSpec());

    // The indicator was posted, and its title is the kind-aware header.
    expect(calls.sendPanel.length).toBe(1);
    const indicator = calls.sendPanel[0]!.panel;
    expect(indicator.title).toMatch(/^▶ handoff/);
    // It reached the worker thread.
    expect(calls.sendPanel[0]!.channel.id).toBe("thread-w");
    // ...and it landed BEFORE the turn's prompt started running.
    expect(log.indexOf("sendPanel:▶ handoff")).toBeLessThan(log.indexOf("prompt-start"));
  });

  it("streams progressively (panel edited >1x) and does NOT double-post the body", async () => {
    const log: string[] = [];
    const rt = fakeRuntime(["Hello ", "world"], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter, style: "card" });

    const res = await orch.dispatchInjectTurn(baseSpec());

    // The single indicator message was edited more than once (progressive
    // stream + terminal render) — no per-chunk editMessage storm required.
    expect(calls.editPanel.length).toBeGreaterThan(1);
    // The final edit shows the done state with the full body.
    const last = calls.editPanel[calls.editPanel.length - 1]!.panel;
    expect(last.title).toMatch(/^✅ handoff/);
    expect(last.description).toContain("Hello world");
    // No second card was posted with the whole body — sendPanel fired ONCE
    // (the indicator). Streaming replaces postDispatchOutput, never duplicates.
    expect(calls.sendPanel.length).toBe(1);
    // The full captured text is still returned (report-back / done-file safe).
    expect(res.output).toBe("Hello world");
  });

  it("stream:false runs quiet — indicator shown, no intermediate edits", async () => {
    const log: string[] = [];
    const rt = fakeRuntime(["Hello ", "world"], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter, style: "card" });

    const res = await orch.dispatchInjectTurn(baseSpec({ stream: false }));

    // The panel was never progressively edited.
    expect(calls.editPanel.length).toBe(0);
    // The indicator still posted, plus the quiet capture-and-post body card.
    expect(calls.sendPanel.length).toBe(2);
    expect(calls.sendPanel[0]!.panel.title).toMatch(/^▶ handoff/);
    expect(calls.sendPanel[1]!.panel.description).toContain("Hello world");
    // Still lossless.
    expect(res.output).toBe("Hello world");
  });

  it("report-back to a different thread delivers the complete bundled text", async () => {
    const log: string[] = [];
    const rt = fakeRuntime(["Full ", "answer ", "here"], log);
    const { adapter } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter, style: "card" });

    await orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-caller" }));

    // A report-back spec was enqueued into a DIFFERENT thread with the WHOLE
    // captured answer bundled (streaming changed live visibility, not delivery).
    const dirs = dispatchDirs(dataDir);
    const pending = (await readdir(dirs.pending)).filter((f) => f.endsWith(".json"));
    expect(pending.length).toBe(1);
    const spec = JSON.parse(await readFile(path.join(dirs.pending, pending[0]!), "utf8"));
    expect(spec.target).toBe("thread-caller");
    expect(spec.kind).toBe("report_back");
    expect(spec.prompt).toContain("Full answer here");
  });

  it("spills an overflowing body to a file once, without a duplicate card", async () => {
    const log: string[] = [];
    const big = "x".repeat(5000); // > DISPATCH_STREAM_DESC_MAX
    const rt = fakeRuntime([big], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter, style: "card" });

    const res = await orch.dispatchInjectTurn(baseSpec());

    // Full body still returned…
    expect(res.output).toBe(big);
    // …attached exactly once as a file (the whole body, losslessly)…
    expect(calls.sendFile.length).toBe(1);
    expect(calls.sendFile[0]!.body).toBe(big);
    // …and still no duplicate body card (only the indicator via sendPanel).
    expect(calls.sendPanel.length).toBe(1);
    const last = calls.editPanel[calls.editPanel.length - 1]!.panel;
    expect(last.description).toContain("full output attached");
  });
});

describe("scheduled visible output speech", () => {
  it("speaks the non-streamed agent body once and gates binding settlement on source drain", async () => {
    const log: string[] = [];
    const rt = fakeRuntime([], log);
    const { adapter, calls } = spyAdapter(log);
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => { releaseDrain = resolve; });
    const handle = { consoleId: "c", bindingId: "b", turnId: "scheduled:schedule-1:now" };
    const voiceConsole = {
      hasActiveBinding: () => true,
      beginVisibleTurn: vi.fn(() => handle),
      acceptVisibleAgentText: vi.fn(),
      finishVisibleTurn: vi.fn(async () => drain),
      cancelVisibleTurn: vi.fn(async () => {}),
      markBindingActivitySettled: vi.fn(async () => {}),
    };
    const orch = makeOrch({ dataDir, rt, adapter, voiceConsole });
    const post = (orch as unknown as {
      postScheduledVisibleResult(
        target: ChannelRef,
        scheduleId: string,
        name: string,
        text: string,
        outputType: "card" | "messages"
      ): Promise<void>;
    }).postScheduledVisibleResult(
      { platform: "discord", id: "thread-w" },
      "schedule-1",
      "Daily summary",
      "One visible scheduled sentence.",
      "messages"
    );

    await vi.waitFor(() => expect(voiceConsole.finishVisibleTurn).toHaveBeenCalledOnce());
    expect(calls.sendMessage.map((entry) => entry.text)).toEqual([
      "One visible scheduled sentence.",
    ]);
    expect(voiceConsole.beginVisibleTurn).toHaveBeenCalledWith(
      "thread-w",
      expect.stringMatching(/^scheduled:schedule-1:/)
    );
    expect(voiceConsole.acceptVisibleAgentText).toHaveBeenCalledWith(
      handle,
      1,
      "One visible scheduled sentence."
    );
    expect(voiceConsole.markBindingActivitySettled).not.toHaveBeenCalled();

    releaseDrain();
    await post;
    expect(voiceConsole.markBindingActivitySettled).toHaveBeenCalledWith("thread-w");
  });
});

describe('dispatchInjectTurn: plain "messages" style (default)', () => {
  it("keeps a dispatch's post-release presentation owned across sweeps", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const log: string[] = [];
    const rt = fakeRuntime(["finished answer"], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const presenting = new Promise<void>(resolve => { entered = resolve; });
    const internal = orch as any;
    const finalize = internal.finalizeMessagesStream.bind(orch);
    vi.spyOn(internal, "finalizeMessagesStream").mockImplementation(async (...args: unknown[]) => {
      entered(); await gate; return finalize(...args);
    });
    const abort = vi.spyOn(internal.router, "abortTurn");
    const turn = orch.dispatchInjectTurn(baseSpec());
    try {
      await presenting;
      // Let the released FIFO link settle; the presentation promise stays held.
      for (let tick = 0; tick < 8; tick++) await new Promise(resolve => setImmediate(resolve));
      expect(internal.channelQueues.has("thread-w")).toBe(false);
      vi.setSystemTime(Date.now() + 45_000);
      expect(orch.inspectChannelQueue("thread-w")).toMatchObject({ runtimeBusy: true, epoch: 0, ageMs: 0 });
      expect(await orch.sweepWedgedQueues()).toEqual([]);
      expect(abort).not.toHaveBeenCalled();
    } finally { release(); await turn; }
    expect(log.filter(entry => entry === "prompt-start")).toHaveLength(1);
    expect(calls.sendMessage.filter(call => call.text === "finished answer")).toHaveLength(1);
    expect(orch.inspectChannelQueue("thread-w").runtimeBusy).toBe(false);
  });

  it("posts a PLAIN start indicator and streams a short answer as ONE real message — no embeds, no tail-capped edit", async () => {
    const log: string[] = [];
    const rt = fakeRuntime(["Hello ", "world"], log);
    const { adapter, calls } = spyAdapter(log);
    // No style passed → default "messages".
    const orch = makeOrch({ dataDir, rt, adapter });

    const res = await orch.dispatchInjectTurn(baseSpec());

    // No embed cards at all — neither the start indicator nor the stream.
    expect(calls.sendPanel.length).toBe(0);
    expect(calls.editPanel.length).toBe(0);
    // The start indicator is a plain italic one-liner posted BEFORE the turn.
    expect(calls.sendMessage[0]!.text).toBe("_▶ handoff · do the thing_");
    expect(log.indexOf("sendMessage:_▶ handoff")).toBeLessThan(log.indexOf("prompt-start"));
    // The ANSWER is posted as its own fresh REAL message (parity with a normal
    // turn) — not edited into the indicator. "Hello " + "world" has no boundary,
    // so it drains as a single message at finalize.
    const body = calls.sendMessage.slice(1);
    expect(body.map((m) => m.text)).toEqual(["Hello world"]);
    // The indicator flipped to ✅ in place with a SINGLE terminal edit — no
    // per-token editMessage storm, and the body was never a tail-capped edit.
    expect(calls.editMessage.length).toBe(1);
    expect(calls.editMessage[0]!.text).toBe("_✅ handoff · do the thing_");
    expect(calls.editMessage.every((e) => !e.text.includes("Hello world"))).toBe(true);
    // Lossless capture preserved for report-back / done-file.
    expect(res.output).toBe("Hello world");
  });

  it("streams multi-paragraph output as MULTIPLE real messages at clean boundaries, linebreaks preserved", async () => {
    const log: string[] = [];
    // Three paragraphs, each past SOFT_MIN (800) so the paragraph boundary soft-
    // flushes mid-stream. Each carries an internal "\n" to prove linebreaks survive.
    const p1 = "A.\n" + "x".repeat(900);
    const p2 = "B.\n" + "y".repeat(900);
    const p3 = "C.";
    const rt = fakeRuntime([`${p1}\n\n`, `${p2}\n\n`, p3], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter });

    const res = await orch.dispatchInjectTurn(baseSpec());

    // No embeds anywhere.
    expect(calls.sendPanel.length).toBe(0);
    expect(calls.editPanel.length).toBe(0);
    // Body streamed as SEVERAL fresh messages (indicator is sendMessage[0]).
    const body = calls.sendMessage.slice(1).map((m) => m.text);
    expect(body.length).toBeGreaterThan(1);
    expect(body).toEqual([p1, p2, p3]);
    // Linebreaks are intact inside each streamed message — not stripped.
    expect(body[0]).toContain("A.\n");
    expect(body[1]).toContain("B.\n");
    // Nothing was tail-capped into an edit; the only edit is the ✅ indicator flip.
    expect(calls.editMessage.length).toBe(1);
    expect(calls.editMessage[0]!.text).toMatch(/^_✅ handoff/);
    expect(calls.editMessage.every((e) => !e.text.includes("xxxx"))).toBe(true);
    // Lossless full text unaffected by display chunking.
    expect(res.output).toBe(`${p1}\n\n${p2}\n\n${p3}`);
  });

  it("keeps a code fence intact as its own message while streaming", async () => {
    const log: string[] = [];
    const fence = "```ts\nconst a = 1;\nconst b = 2;\n```";
    const rt = fakeRuntime(["Here is code:\n\n", fence, "\n\nDone."], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter });

    const res = await orch.dispatchInjectTurn(baseSpec());

    const body = calls.sendMessage.slice(1).map((m) => m.text);
    // The fence is re-emitted verbatim as ONE message — never split across flushes.
    expect(body).toContain("```ts\nconst a = 1;\nconst b = 2;\n```");
    // The lossless capture still holds the whole answer including the fence.
    expect(res.output).toBe("Here is code:\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\nDone.");
  });

  it("stream:false runs quiet — plain indicator + plain body messages, no cards", async () => {
    const log: string[] = [];
    const rt = fakeRuntime(["Hello ", "world"], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter });

    const res = await orch.dispatchInjectTurn(baseSpec({ stream: false }));

    // Never streamed (no in-place edits) and never a card.
    expect(calls.editMessage.length).toBe(0);
    expect(calls.sendPanel.length).toBe(0);
    expect(calls.editPanel.length).toBe(0);
    // Plain indicator, then the captured body as a plain message.
    expect(calls.sendMessage.map((m) => m.text)).toEqual([
      "_▶ handoff · do the thing_",
      "Hello world",
    ]);
    expect(res.output).toBe("Hello world");
  });

  it("empty output finalizes to a short plain done line, no card", async () => {
    const log: string[] = [];
    const rt = fakeRuntime([], log); // worker produced nothing
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter, style: "messages" });

    const res = await orch.dispatchInjectTurn(baseSpec({ stream: false }));

    expect(res.output).toBe("");
    expect(calls.sendPanel.length).toBe(0);
    // Indicator plus a plain "no output" done line — both plain messages.
    expect(calls.sendMessage.map((m) => m.text)).toEqual([
      "_▶ handoff · do the thing_",
      "✅ Done — no output.",
    ]);
  });

  it("long unbroken output force-drains into many real messages at the hard cap (no file, no cap)", async () => {
    const log: string[] = [];
    // No paragraph/line boundaries anywhere — the flush renderer force-drains at
    // HARD_MAX (1800), exactly like a normal turn. It does NOT spill to a file or
    // cap the streamed body.
    const big = "y".repeat(6000);
    const rt = fakeRuntime([big], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter });

    const res = await orch.dispatchInjectTurn(baseSpec());

    expect(res.output).toBe(big);
    // No embeds, no file — the whole body posted as fresh plain messages.
    expect(calls.sendPanel.length).toBe(0);
    expect(calls.sendFile.length).toBe(0);
    const bodyMsgs = calls.sendMessage.filter((m) => m.text.startsWith("y"));
    expect(bodyMsgs.length).toBe(Math.ceil(big.length / 1800));
    expect(bodyMsgs.map((m) => m.text).join("")).toBe(big); // lossless in display too
    // The streamed indicator terminal edit is just the ✅ header (body is above/below).
    const last = calls.editMessage[calls.editMessage.length - 1]!.text;
    expect(last).toMatch(/^_✅ handoff/);
    expect(last).not.toContain("yyyy");
  });

  it("very long output keeps streaming as real messages — never a single file dump", async () => {
    const log: string[] = [];
    const big = "z".repeat(20000);
    const rt = fakeRuntime([big], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter });

    const res = await orch.dispatchInjectTurn(baseSpec());

    expect(res.output).toBe(big);
    expect(calls.sendPanel.length).toBe(0);
    // The streamed body is NOT capped to a file — it posts as many real messages
    // (a normal turn doesn't cap). Report-back/done-file capture is separate.
    expect(calls.sendFile.length).toBe(0);
    const bodyMsgs = calls.sendMessage.filter((m) => m.text.startsWith("z"));
    expect(bodyMsgs.length).toBe(Math.ceil(big.length / 1800));
    expect(bodyMsgs.map((m) => m.text).join("")).toBe(big);
  });

  it("report-back to a different thread: plain local render, delivery unchanged", async () => {
    const log: string[] = [];
    const rt = fakeRuntime(["Full ", "answer ", "here"], log);
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter });

    await orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-caller" }));

    // Local rendering in the worker thread is plain (no embeds).
    expect(calls.sendPanel.length).toBe(0);
    expect(calls.editPanel.length).toBe(0);
    // Delivery semantics unchanged: a report-back spec was still enqueued into
    // the DIFFERENT caller thread with the WHOLE captured answer bundled.
    const dirs = dispatchDirs(dataDir);
    const pending = (await readdir(dirs.pending)).filter((f) => f.endsWith(".json"));
    expect(pending.length).toBe(1);
    const spec = JSON.parse(await readFile(path.join(dirs.pending, pending[0]!), "utf8"));
    expect(spec.target).toBe("thread-caller");
    expect(spec.kind).toBe("report_back");
    expect(spec.prompt).toContain("Full answer here");
  });
});


describe("dispatch stream delivery ownership", () => {
  function gate() {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    return { waiting, release };
  }

  function heldStream(remote = true, holdProvider = false) {
    const logs: any[] = [], log: string[] = [];
    const logger = pino({ level: "warn" }, { write: line => { logs.push(JSON.parse(line)); } });
    const rt = fakeRuntime([], log);
    const { adapter } = spyAdapter(log);
    const started = gate(), ack = gate(), fed = gate(), provider = gate();
    const prefix = "PREFIX " + "p".repeat(900);
    const tail = "DISTINCT TAIL " + "t".repeat(900);
    const chunks = [prefix + "\n\n", ...Array.from({ length: 80 }, (_, i) => `queued ${i} ` + "q".repeat(90)), tail];
    const visible: string[] = [], receipts = new Set<string>(), history = discordHistory();
    const send = vi.spyOn(adapter, "sendMessage").mockImplementation(async (channel, text, delivery?: any) => {
      if (delivery?.nonce) {
        if (!receipts.has(delivery.nonce)) { visible.push(text); receipts.add(delivery.nonce); history.post(channel.id, { content: text }); }
        if (text === prefix) { started.release(); await ack.waiting; }
      }
      return { channel, id: `visible-${visible.length}` };
    });
    const find = vi.fn(history.find);
    Object.assign(adapter, { findMessageByNonce: find });
    let handler: any;
    rt.onEvent = h => { handler = h; };
    Object.assign(rt, { prompt: vi.fn(async (_text: string, _attachments: unknown, opts: any) => {
      if (remote) await opts.onRemoteRecovery({ version: 1, slot: 8, submissionId: "synthetic-submission",
        acpSessionId: "acp-1", delegatedUtc: new Date().toISOString() });
      await handler({ kind: "agent-text", text: chunks[0] });
      await started.waiting;
      for (const text of chunks.slice(1)) await handler({ kind: "agent-text", text });
      fed.release();
      if (holdProvider) await provider.waiting;
      return { stopReason: "end_turn" };
    }) });
    const orch = makeOrch({ dataDir, rt, adapter, logger });
    const store = (orch as any).store;
    const terminalWriters: string[] = [];
    const mark = store.turnAttempts.markDeliveryDone.bind(store.turnAttempts);
    vi.spyOn(store.turnAttempts, "markDeliveryDone").mockImplementation((id: string, ...args: any[]) => {
      terminalWriters.push(new Error().stack ?? ""); return mark(id, ...args);
    });
    return { orch, store, rt, adapter, visible, receipts, chunks, prefix, tail, send, find, logs,
      terminalWriters, started, ack, fed, provider };
  }

  it.each([true, false])("keeps queued output owned through normal reconciliation (remoteRecovery=%s)", async remote => {
    const h = heldStream(remote);
    const turn = h.orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-caller" }));
    try {
      await h.started.waiting;
      await vi.waitFor(() => expect(h.store.turnAttempts.get("disp-1")?.state).toBe("completed"));
      // The provider ended; independent onward work and the next queue task must not wait for Discord.
      await vi.waitFor(async () => expect((await readdir(dispatchDirs(dataDir).pending)).filter(f => f.endsWith(".json"))).toHaveLength(1));
      let next = false;
      await (h.orch as any).queueOnChannel("thread-w", async () => { next = true; });
      expect(next).toBe(true);
      await h.orch.reconcileRemoteRecoveries();
      expect(h.store.turnAttempts.get("disp-1")?.deliveryDone, h.terminalWriters.join("\n")).toBe(false);
    } finally { h.ack.release(); await turn; }
    expect(h.visible.join("")).toBe(h.chunks.join("").replaceAll("\n\n", ""));
    expect(h.visible.filter(text => text === h.prefix)).toHaveLength(1);
    expect(h.send.mock.calls.filter(call => (call[2] as any)?.nonce)).toHaveLength(h.visible.length);
    expect(h.visible.join("")).toContain(h.tail);
    expect(h.logs.filter(row => row.msg === "assistant text send failed")).toEqual([]);
    expect(h.rt.prompt).toHaveBeenCalledOnce();
    expect((await readdir(dispatchDirs(dataDir).pending)).filter(f => f.endsWith(".json"))).toHaveLength(1);
    await h.orch.reconcileRemoteRecoveries();
    if (remote) expect(h.store.turnAttempts.get("disp-1")?.deliveryDone).toBe(true);
  });

  it.each(["cancel", "supersede"])("retires queued renderer work once after genuine %s", async action => {
    const h = heldStream(true, true);
    const turn = h.orch.dispatchInjectTurn(baseSpec()).catch(error => error);
    await h.fed.waiting;
    const original = h.store.turnAttempts.get("disp-1");
    let replacement: any;
    if (action === "cancel") expect(h.store.turnAttempts.cancel(original.id)).toBe(true);
    else {
      expect(h.store.turnAttempts.suspend(original.id, original.ownerBoot)).toBe(true);
      replacement = h.store.turnAttempts.claim(original.spec, original.identity, original.ownerBoot, "dispatch", true);
      expect(replacement.generation).toBe(original.generation + 1);
    }
    h.provider.release();
    const error = await turn;
    expect(error).toBeInstanceOf(Error);
    h.ack.release();
    // Every already-queued renderer callback runs in microtasks before this boundary.
    await new Promise(resolve => setImmediate(resolve));
    expect(h.visible).toEqual([h.prefix]);
    expect(h.logs.filter(row => row.msg === "assistant text send failed")).toHaveLength(1);
    expect(h.rt.prompt).toHaveBeenCalledOnce();
    expect(h.store.turnAttempts.get(original.id)).toMatchObject(action === "cancel"
      ? { state: "cancelled", deliveryDone: false }
      : { state: "active", generation: replacement.generation, outcome: null, deliveryDone: false });
  });

  it.each(["append", "ack"])("reconciles %s advancement against the captured receipt and recovers after interruption", async advance => {
    const h = heldStream();
    const spec = baseSpec({ id: "interrupted-stream" });
    h.store.turnAttempts.registerOwner("fixture-owner");
    const attempt = h.store.turnAttempts.claim(spec, "synthetic-identity", "fixture-owner", "dispatch");
    h.store.turnAttempts.bind(attempt, "acp-1");
    h.store.turnAttempts.startPrompt(attempt);
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, slot: 8, submissionId: "interrupted-submission",
      acpSessionId: "acp-1", delegatedUtc: new Date().toISOString(), location: "local" });
    const channel = { platform: "discord", id: "thread-w" };
    const prefix = h.store.turnAttempts.prepareStreamDelivery(attempt, channel.id, "retained prefix");
    await h.adapter.sendMessage(channel, "retained prefix", { nonce: prefix.nonce } as any);
    h.store.turnAttempts.complete(attempt, { id: spec.id, target: spec.target, status: "completed",
      output: advance === "append" ? "retained prefixnew tail" : "retained prefix", finishedUtc: new Date().toISOString() });
    const querying = gate(), lookup = gate();
    h.find.mockImplementationOnce(async () => { querying.release(); await lookup.waiting;
      return { status: "found", message: { channel, id: "found" } }; });
    const recovering = h.orch.reconcileRemoteRecoveries();
    try {
      await querying.waiting;
      if (advance === "append") h.store.turnAttempts.prepareStreamDelivery(attempt, channel.id, "new tail", 1);
      else h.store.turnAttempts.acknowledgeStreamDelivery(attempt, 0);
    } finally { lookup.release(); await recovering; }
    expect(h.store.turnAttempts.get(attempt.id)?.deliveryDone).toBe(advance === "ack");
    // A replacement controller has no local renderer; its ordinary reconciliation owns the receipt.
    const next = makeOrch({ dataDir, rt: h.rt, adapter: h.adapter, store: h.store });
    await next.reconcileRemoteRecoveries();
    expect(h.visible).toEqual(advance === "append" ? ["retained prefix", "new tail"] : ["retained prefix"]);
    expect(h.store.turnAttempts.get(attempt.id)).toMatchObject({ generation: attempt.generation,
      deliveryDone: true, outcome: { status: "completed", output: advance === "append" ? "retained prefixnew tail" : "retained prefix" } });
    expect(h.rt.prompt).not.toHaveBeenCalled();
  });

});

describe("a failed dispatch's error (#1510)", () => {
  const KEY = "AIzaFixtureKey0123456789abcdef";
  const RAW = `API Error: 400 /v1?key=fixture-secret-value ${KEY} <users/all>\nPrompt is too long ${"x".repeat(400)} END`;
  const REDACTED = "API Error: 400 /v1?key=[redacted] [redacted]";
  const HINT = "This conversation is too long for the model. `/seam config reset`";

  async function failing(style: "messages" | "card", over: Partial<DispatchSpec> = {}, raw = RAW) {
    const log: string[] = [];
    const rt = fakeRuntime([], log);
    rt.prompt = async () => { throw new Error(raw); };
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt, adapter, style });
    await expect(orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-caller", ...over }))).rejects.toThrow(raw);
    const shown = JSON.stringify([calls.sendMessage, calls.editMessage, calls.sendPanel, calls.editPanel]);
    const pending = dispatchDirs(dataDir).pending;
    const [file] = (await readdir(pending)).filter((f) => f.endsWith(".json"));
    return { calls, shown, reportBack: JSON.parse(await readFile(path.join(pending, file!), "utf8")).prompt as string };
  }

  it.each([
    ["messages", true], ["messages", false], ["card", true], ["card", false],
  ] as const)("is cleaned in the thread (%s, stream %s)", async (style, stream) => {
    const { shown } = await failing(style, { stream });
    expect(shown).toContain("[redacted]");
    expect(shown).toContain("‹users/all>");
    expect(shown).toContain(HINT);
    for (const hidden of ["fixture-secret-value", KEY, "<users/all>", "END"]) expect(shown).not.toContain(hidden);
  });

  it("reaches the calling agent whole, apart from redaction", async () => {
    const { reportBack } = await failing("messages");
    expect(reportBack).toContain(`${REDACTED} <users/all>\nPrompt is too long ${"x".repeat(400)} END`);
    expect(reportBack).not.toContain(KEY);
  });

  it.each(["messages", "card"] as const)("leaves a branch and path starting sk- unchanged (%s)", async (style) => {
    const raw = "cannot switch to fix/sk-redaction-patterns-1510: /repo/packages/sk-translation-bundle-v2/index.ts";
    const { shown, reportBack } = await failing(style, {}, raw);
    expect(shown).toContain(raw);
    expect(reportBack).toContain(raw);
  });

  it("offers no reset for an isolated worker, whose conversation is not the thread's", async () => {
    const log: string[] = [];
    const { adapter, calls } = spyAdapter(log);
    const orch = makeOrch({ dataDir, rt: fakeRuntime([], log), adapter });
    // An isolated turn needs a bridge; the output step is what differs.
    await (orch as any).postDispatchOutput({ platform: "discord", id: "thread-w" },
      baseSpec({ session: "isolated" }), "", "Prompt is too long");
    expect(calls.sendMessage.map((call) => call.text)).toEqual(["❌ Prompt is too long"]);
  });
});
