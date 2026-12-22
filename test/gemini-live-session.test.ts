import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { AudioPlayerStatus, type AudioPlayer, type AudioResource } from "@discordjs/voice";
import { Collection, ChannelType, type Client } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { GeminiLiveSession } from "../packages/core/src/core/audio/gemini-live.js";
import { runLiveHelpCall } from "../packages/core/src/platforms/discord/live-help-call.js";
import type { LiveHelpSession } from "../packages/core/src/core/live-help/types.js";
import { LIVE_HELP_EMPTY_VC_IDLE_MS, LIVE_HELP_MAX_MS } from "../packages/core/src/core/live-help/types.js";
import { LiveHelpManager } from "../packages/core/src/core/live-help/manager.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { VoiceLeaseManager } from "../packages/core/src/core/voice-lease.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";
import type { Logger } from "../packages/core/src/lib/logger.js";

// Redirect only this fixture's production client. The real ws implementation
// still serializes, parses and closes every frame; no Google connection occurs.
const route = vi.hoisted(() => ({ url: "", requested: [] as string[], clients: [] as import("ws").WebSocket[] }));
vi.mock("ws", async (original) => {
  const actual = await original<typeof import("ws")>();
  return { ...actual, WebSocket: class extends actual.WebSocket {
    constructor(url: string) {
      super(route.url);
      route.requested.push(url);
      route.clients.push(this);
    }
  } };
});
const voice = vi.hoisted(() => ({ connection: undefined as unknown, destroy: vi.fn(), stop: vi.fn(),
  players: [] as AudioPlayer[], resources: [] as AudioResource[] }));
vi.mock("@discordjs/voice", async (original) => {
  const actual = await original<typeof import("@discordjs/voice")>();
  return { ...actual,
    getVoiceConnection: () => undefined,
    joinVoiceChannel: () => voice.connection,
    entersState: async () => voice.connection,
    createAudioPlayer: (...args: Parameters<typeof actual.createAudioPlayer>) => {
      const player = actual.createAudioPlayer(...args);
      voice.players.push(player);
      const stop = player.stop.bind(player);
      vi.spyOn(player, "stop").mockImplementation(force => { voice.stop(); return stop(force); });
      return player;
    },
    createAudioResource: (stream: PassThrough, options: Parameters<typeof actual.createAudioResource>[1]) => {
      const resource = actual.createAudioResource(stream, options);
      voice.resources.push(resource);
      return resource;
    },
  };
});

type Frame = Record<string, any>;
let http: ReturnType<typeof createServer>;
let server: WebSocketServer;
let peer: WebSocket;
let wire: Socket;
let frames: Frame[];
let historyPending: boolean;
let receipts: Array<{ accepted: boolean; cause?: string }>;
let replyToSetup: boolean;
let upgradeRefused: boolean;
let received: EventEmitter;

beforeEach(async () => {
  frames = []; receipts = []; route.requested = []; route.clients = [];
  voice.players = []; voice.resources = [];
  historyPending = false; replyToSetup = true; upgradeRefused = false;
  received = new EventEmitter();
  http = createServer();
  server = new WebSocketServer({ noServer: true });
  http.on("upgrade", (request, socket, head) => {
    wire = socket as Socket;
    if (upgradeRefused) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    server.handleUpgrade(request, socket, head, (socket) => server.emit("connection", socket, request));
  });
  server.on("connection", (socket) => {
    peer = socket;
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as Frame;
      frames.push(message);
      received.emit("frame", message);
      if (message.setup) {
        historyPending = message.setup.historyConfig?.initialHistoryInClientContent === true;
        if (replyToSetup) socket.send(JSON.stringify({ setupComplete: {} }));
      } else if (message.clientContent?.turnComplete) historyPending = false;
      else if (message.realtimeInput?.activityEnd) {
        receipts.push(historyPending
          ? { accepted: false, cause: "initial clientContent has no turnComplete" }
          : { accepted: true });
        if (!historyPending) socket.send(JSON.stringify({ serverContent: {
          modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQI=" } }] },
          outputTranscription: { text: "fixture answer" }, turnComplete: true,
        } }));
      }
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("fixture did not listen");
  route.url = `ws://127.0.0.1:${address.port}`;
});
afterEach(async () => {
  vi.useRealTimers();
  for (const player of voice.players) player.stop(true);
  for (const socket of route.clients) socket.terminate();
  for (const socket of server.clients) socket.terminate();
  wire?.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => http.close(() => resolve()));
});
const connect = (extra: Partial<Parameters<typeof GeminiLiveSession.connect>[0]> = {}) =>
  GeminiLiveSession.connect({ apiKey: "fixture-key", system: "synthetic tutor", ...extra });
const send = (message: Frame) => peer.send(JSON.stringify(message));

async function utterance(session: GeminiLiveSession, pcm = Buffer.alloc(6404, 7)) {
  session.sendActivityStart(); session.sendPcm16k(pcm); session.sendActivityEnd();
  await vi.waitFor(() => expect(receipts).toHaveLength(1));
  return receipts[0];
}

describe("production Live Help socket contract", () => {
  it.each([undefined, "   "])("admits the first utterance without history (%j)", async (historySummary) => {
    const audio: Buffer[] = [];
    const session = await connect({ historySummary, handlers: { onAudio: pcm => audio.push(pcm) } });
    expect(await utterance(session)).toEqual({ accepted: true });
    await vi.waitFor(() => expect(audio).toEqual([Buffer.from([1, 2])]));
    expect(frames.some(frame => frame.clientContent)).toBe(false);
  });

  it("sends setup then history-only seed before PCM and manual boundaries", async () => {
    const session = await connect({ historySummary: "  prior synthetic lesson  " });
    expect(await utterance(session)).toEqual({ accepted: true });
    expect(route.requested).toEqual([
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=fixture-key",
    ]);
    expect(frames[0]).toMatchObject({ setup: {
      model: "models/gemini-3.1-flash-live-preview",
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } } },
      systemInstruction: { parts: [{ text: "synthetic tutor" }] },
      historyConfig: { initialHistoryInClientContent: true },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      inputAudioTranscription: {}, outputAudioTranscription: {},
    } });
    expect(frames[0]!.setup.responseModalities).toBeUndefined();
    expect(frames[0]!.setup.generationConfig.thinkingConfig).toBeUndefined();
    expect(frames[1]).toEqual({ clientContent: { turns: [{ role: "user", parts: [{ text: "prior synthetic lesson" }] }], turnComplete: true } });
    expect(frames[2]).toEqual({ realtimeInput: { activityStart: {} } });
    const audio = frames.slice(3, 6).map(frame => frame.realtimeInput.audio);
    expect(audio.map(part => part.mimeType)).toEqual(Array(3).fill("audio/pcm;rate=16000"));
    expect(audio.map(part => Buffer.from(part.data, "base64").length)).toEqual([3200, 3200, 4]);
    expect(Buffer.concat(audio.map(part => Buffer.from(part.data, "base64")))).toEqual(Buffer.alloc(6404, 7));
    expect(frames[6]).toEqual({ realtimeInput: { activityEnd: {} } });
  });

  it("does not send history or audio until setupComplete", async () => {
    replyToSetup = false;
    const pending = connect({ historySummary: "context" });
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(route.clients[0]!.readyState).toBe(WebSocket.OPEN);
    send({ setupComplete: {} });
    const session = await pending;
    expect(await utterance(session)).toEqual({ accepted: true });
    expect(frames[1]!.clientContent.turns[0].parts[0].text).toBe("context");
  });

  it("delivers every audio/transcript part before one actual turn completion", async () => {
    const events: string[] = [];
    await connect({ handlers: {
      onAudio: pcm => events.push(`pcm:${pcm.toString("hex")}`),
      onTranscript: (side, text) => events.push(`${side}:${text}`),
      onTurnComplete: () => events.push("complete"),
    } });
    send({ serverContent: { modelTurn: { parts: [
      { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQI=" } },
      { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AwQ=" } },
    ] }, inputTranscription: { text: "question" }, outputTranscription: { text: "answer" }, turnComplete: true } });
    await vi.waitFor(() => expect(events).toHaveLength(5));
    expect(events).toEqual(["pcm:0102", "pcm:0304", "input:question", "output:answer", "complete"]);
  });

  it("keeps generation completion distinct, clears interruption before replacement audio, and stays duplex", async () => {
    const events: string[] = [];
    const session = await connect({ handlers: {
      onAudio: () => events.push("pcm"), onInterrupted: () => events.push("interrupted"),
      onTurnComplete: () => events.push("complete"), onGoAway: () => events.push("goaway"),
    } });
    send({ server_content: { generation_complete: true } });
    send({ server_content: { interrupted: true, model_turn: { parts: [{ inline_data: { mime_type: "audio/pcm;rate=24000", data: "AQI=" } }] }, turn_complete: true } });
    send({ go_away: { time_left: "10s" } });
    await vi.waitFor(() => expect(events).toContain("goaway"));
    expect(events).toEqual(["interrupted", "pcm", "complete", "goaway"]);
    expect(session.readyState).toBe(WebSocket.OPEN);
    // Another client activity uses the same socket; no model turn is sent as text.
    session.sendActivityStart(); session.sendPcm16k(Buffer.from([1, 2])); session.sendActivityEnd();
    await vi.waitFor(() => expect(receipts).toHaveLength(1));
    expect(route.clients).toHaveLength(1);
  });

  it("preserves provider close code/reason and stops writing to the closed socket", async () => {
    const onClose = vi.fn();
    const session = await connect({ handlers: { onClose } });
    peer.close(1011, "fixture quota unavailable");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledWith(1011, "fixture quota unavailable"));
    const before = frames.length;
    session.sendActivityStart(); session.sendPcm16k(Buffer.from([1, 2])); session.sendActivityEnd();
    expect(session.readyState).toBe(WebSocket.CLOSED);
    expect(frames).toHaveLength(before);
  });

  it("rejects the real upgrade error rather than replacing it with a timeout", async () => {
    upgradeRefused = true;
    await expect(connect()).rejects.toThrow("Unexpected server response: 403");
  });

  it("rejects a provider close during setup with its actual cause", async () => {
    replyToSetup = false;
    const outcome = connect().catch(error => error);
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    peer.close(1008, "fixture invalid setup");
    expect(await outcome).toMatchObject({ message: expect.stringContaining("code=1008 reason=fixture invalid setup") });
  });

  it("releases the timed-out setup socket and timers before fixture teardown", async () => {
    replyToSetup = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const setupReceived = once(received, "frame");
    let settled = false;
    const pending = connect().then(
      session => { settled = true; return { session, error: undefined }; },
      error => { settled = true; return { session: undefined, error }; },
    );
    await setupReceived;
    const socket = route.clients[0]!;
    const clientClosed = new Promise<void>(resolve => socket.once("close", () => resolve()));
    const providerClosed = new Promise<void>(resolve => peer.once("close", () => resolve()));
    await vi.advanceTimersByTimeAsync(11_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await pending;
    expect(outcome.error?.message).toBe("live setupComplete timed out (closed=false code=n/a reason=none)");
    // Only a product-initiated close may complete these promises. afterEach has
    // not restored clocks, terminated either socket or closed the HTTP server.
    if (socket.readyState !== WebSocket.OPEN) await Promise.all([clientClosed, providerClosed]);
    expect({ timers: vi.getTimerCount(), client: socket.readyState, provider: peer.readyState })
      .toEqual({ timers: 0, client: WebSocket.CLOSED, provider: WebSocket.CLOSED });
  });

  it.each(["close", "parser error"])("does not declare setup live after an ACK followed immediately by %s", async (ending) => {
    replyToSetup = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const setupReceived = once(received, "frame");
    const live = vi.fn();
    const pending = connect({ historySummary: "must not send this seed after closure" }).then(
      session => { live(); return { session, error: undefined }; },
      error => ({ session: undefined, error }),
    );
    await setupReceived;
    const socket = route.clients[0]!;
    const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
    send({ setupComplete: {} });
    if (ending === "close") peer.close(1008, "fixture rejected after ACK");
    else wire.write(Buffer.from([0x83, 0x00]));
    // Let real I/O deliver ACK and terminal state while the production 20ms
    // readiness poll is held. The next tick must observe terminal state first.
    await closed;
    await vi.advanceTimersByTimeAsync(20);
    const outcome = await pending;
    expect(live).not.toHaveBeenCalled();
    if (ending === "close") expect(outcome.error?.message).toContain("code=1008 reason=fixture rejected after ACK");
    else expect(outcome.error).toMatchObject({ code: "WS_ERR_INVALID_OPCODE", message: "Invalid WebSocket frame: invalid opcode 3" });
    expect(frames.some(frame => frame.clientContent)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates a real WebSocket parser error after setup", async () => {
    const errors: Error[] = [];
    const handlers = { onError: (error: Error) => errors.push(error) };
    await connect({ handlers });
    // Invalid reserved opcode, written through the fixture's owned upgrade socket.
    wire.write(Buffer.from([0x83, 0x00]));
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatchObject({ code: "WS_ERR_INVALID_OPCODE", message: "Invalid WebSocket frame: invalid opcode 3" });
  });
});

it.each(["close", "parser error", "cancel"])("ends the actual voice-call loop on %s and releases its voice connection", async (ending) => {
  const speaking = Object.assign(new EventEmitter(), { users: new Map() });
  voice.destroy.mockReset(); voice.stop.mockReset();
  voice.connection = { receiver: { speaking, subscriptions: new Map() }, destroy: voice.destroy };
  const channel = { id: "123456789012345678", type: ChannelType.GuildVoice, name: "Fixture Voice", parentId: null,
    isVoiceBased: () => true, members: new Collection([["human", { id: "human", user: { bot: false } }]]),
    guild: { id: "fixture-guild", voiceAdapterCreator: {}, voiceStates: { cache: new Collection() } } };
  const client = Object.assign(new EventEmitter(), { user: { id: "bot" }, channels: { fetch: async () => channel } });
  const abort = new AbortController();
  const log = { info() {}, warn() {}, debug() {} } as unknown as Logger;
  let live = false, finished = false;
  const running = runLiveHelpCall({ client: client as unknown as Client, apiKey: "fixture-key",
    row: { id: "lh_fixture", voiceChannelId: channel.id, system: "tutor" } as LiveHelpSession,
    signal: abort.signal, logger: log, onLive: () => { live = true; }, onTranscript() {} });
  void running.then(() => { finished = true; });
  try {
    await vi.waitFor(() => expect(live).toBe(true));
    if (ending === "close") peer.close(1011, "fixture quota unavailable");
    else if (ending === "parser error") wire.write(Buffer.from([0x83, 0x00]));
    else abort.abort();
    await vi.waitFor(() => expect(finished).toBe(true), { timeout: 1800 });
    expect(await running).toEqual({ reason: ending === "close"
      ? "live provider closed (code=1011 reason=fixture quota unavailable)"
      : ending === "parser error" ? "live provider error: Invalid WebSocket frame: invalid opcode 3" : "cancelled" });
    expect(voice.destroy).toHaveBeenCalledTimes(1);
    expect(client.listenerCount("voiceStateUpdate")).toBe(0);
  } finally { abort.abort(); await running; }
});

async function playbackCall() {
  const speaking = Object.assign(new EventEmitter(), { users: new Map() });
  const microphone = new PassThrough();
  voice.destroy.mockReset(); voice.stop.mockReset();
  voice.connection = { receiver: { speaking, subscriptions: new Map(), subscribe: () => microphone },
    subscribe() {}, destroy: voice.destroy };
  const channel = { id: "123456789012345678", type: ChannelType.GuildVoice, name: "Fixture Voice", parentId: null,
    isVoiceBased: () => true, members: new Collection([["human", { id: "human", user: { bot: false } }]]),
    guild: { id: "fixture-guild", voiceAdapterCreator: {}, voiceStates: { cache: new Collection([
      ["human", { channelId: "123456789012345678", selfMute: false, serverMute: false }],
    ]) } } };
  const client = Object.assign(new EventEmitter(), { user: { id: "bot" }, channels: { fetch: async () => channel } });
  const abort = new AbortController();
  const log = { info() {}, warn() {}, debug() {} } as unknown as Logger;
  let live = false, finished = false;
  const running = runLiveHelpCall({ client: client as unknown as Client, apiKey: "fixture-key",
    row: { id: "lh_playback", voiceChannelId: channel.id, system: "tutor" } as LiveHelpSession,
    signal: abort.signal, logger: log, onLive: () => { live = true; }, onTranscript() {} });
  void running.then(() => { finished = true; });
  await vi.waitFor(() => expect(live).toBe(true));
  return { running, abort, speaking, microphone, channel, finished: () => finished,
    async dispose() { abort.abort(); await running; microphone.destroy(); } };
}

function queueThreeSeconds() {
  const pcm = Buffer.alloc(150 * 960);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 12)), i * 2);
  send({ serverContent: { modelTurn: { parts: [{ inlineData: {
    mimeType: "audio/pcm;rate=24000", data: pcm.toString("base64"),
  } }] }, turnComplete: true } });
}

it.each(["close", "parser error"])("drains all received speech and the actual player after provider %s", async (ending) => {
  const call = await playbackCall();
  const sendPcm = vi.spyOn(GeminiLiveSession.prototype, "sendPcm16k");
  try {
    // Start a real microphone activity before the answer, so further microphone
    // frames during drain exercise socket sends without starting a barge-in.
    const { OpusEncoder } = createRequire(import.meta.url)("@discordjs/opus");
    const encoder = new OpusEncoder(48_000, 2);
    const pcm = Buffer.alloc(3840);
    for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 12)), i * 2);
    const packet: Buffer = encoder.encode(pcm);
    call.speaking.emit("start", "human");
    for (let i = 0; i < 10; i++) call.microphone.write(packet);
    await vi.waitFor(() => expect(frames.some(frame => frame.realtimeInput?.audio)).toBe(true));
    queueThreeSeconds();
    await vi.waitFor(() => expect(voice.players[0]!.state.status).toBe(AudioPlayerStatus.Playing));
    const player = voice.players[0]!;
    const resource = voice.resources[0]!;
    // Hold the real player while the producer empties its finite queue. Empty
    // playQueue/playing alone must not end the call with handed-off audio left.
    expect(player.pause(false)).toBe(true);
    const closed = new Promise<void>(resolve => route.clients[0]!.once("close", () => resolve()));
    if (ending === "close") peer.close(1011, "fixture answer finished");
    else wire.write(Buffer.from([0x83, 0x00]));
    await closed;
    const framesBefore = frames.length, sendsBefore = sendPcm.mock.calls.length;
    call.microphone.write(packet);
    await vi.waitFor(() => expect(sendPcm.mock.calls.length).toBeGreaterThan(sendsBefore));
    expect(frames).toHaveLength(framesBefore);
    await delay(3300);
    expect(call.finished()).toBe(false);
    expect(resource.playbackDuration).toBeLessThan(3000);
    expect(player.state.status).toBe(AudioPlayerStatus.Paused);
    expect(player.unpause()).toBe(true);
    await vi.waitFor(() => expect(call.finished()).toBe(true), { timeout: 5000 });
    expect(await call.running).toEqual({ reason: ending === "close"
      ? "live provider closed (code=1011 reason=fixture answer finished)"
      : "live provider error: Invalid WebSocket frame: invalid opcode 3" });
    expect(resource.playbackDuration).toBe(3000);
    expect(resource.playStream.readableEnded).toBe(true);
    expect(voice.destroy).toHaveBeenCalledTimes(1);
  } finally { sendPcm.mockRestore(); await call.dispose(); }
}, 15_000);

it("cancels immediately during provider-close playback drain", async () => {
  const call = await playbackCall();
  try {
    queueThreeSeconds();
    await vi.waitFor(() => expect(voice.players[0]!.state.status).toBe(AudioPlayerStatus.Playing));
    const closed = once(route.clients[0]!, "close");
    peer.close(1011, "fixture answer finished");
    await closed;
    expect(call.finished()).toBe(false);
    call.abort.abort();
    expect(await call.running).toEqual({ reason: "cancelled" });
    expect(voice.resources[0]!.playbackDuration).toBeLessThan(3000);
    expect(voice.players[0]!.state.status).toBe(AudioPlayerStatus.Idle);
    expect(voice.destroy).toHaveBeenCalledTimes(1);
  } finally { await call.dispose(); }
});

it.each(["goaway", "empty-vc", "max-duration", "interrupted"])("keeps %s ahead of provider-close playback drain", async (ending) => {
  const call = await playbackCall();
  const now = Date.now;
  let clock: ReturnType<typeof vi.spyOn> | undefined;
  try {
    queueThreeSeconds();
    await vi.waitFor(() => expect(voice.players[0]!.state.status).toBe(AudioPlayerStatus.Playing));
    if (ending === "goaway") send({ goAway: { timeLeft: "10s" } });
    if (ending === "interrupted") send({ serverContent: { interrupted: true } });
    if (ending === "empty-vc") {
      call.channel.members.clear(); call.channel.guild.voiceStates.cache.clear();
      clock = vi.spyOn(Date, "now").mockImplementation(() => now() + LIVE_HELP_EMPTY_VC_IDLE_MS + 1);
    }
    if (ending === "max-duration") clock = vi.spyOn(Date, "now").mockImplementation(() => now() + LIVE_HELP_MAX_MS + 1);
    peer.close(1011, "fixture answer finished");
    await vi.waitFor(() => expect(call.finished()).toBe(true), { timeout: 1800 });
    expect(await call.running).toEqual({ reason: ending === "interrupted"
      ? "live provider closed (code=1011 reason=fixture answer finished)" : ending });
    expect(voice.resources[0]!.playbackDuration).toBeLessThan(3000);
    expect(voice.destroy).toHaveBeenCalledTimes(1);
  } finally { clock?.mockRestore(); await call.dispose(); }
});

it.each(["close", "parser error", "setup refusal"])("posts the actual %s cause in the originating Live Help thread", async (ending) => {
  const speaking = Object.assign(new EventEmitter(), { users: new Map() });
  voice.destroy.mockReset(); voice.stop.mockReset();
  voice.connection = { receiver: { speaking, subscriptions: new Map() }, destroy: voice.destroy };
  const channel = { id: "123456789012345678", type: ChannelType.GuildVoice, name: "Fixture Voice", parentId: null,
    isVoiceBased: () => true, members: new Collection([["human", { id: "human", user: { bot: false } }]]),
    guild: { id: "fixture-guild", voiceAdapterCreator: {}, voiceStates: { cache: new Collection() } } };
  const client = Object.assign(new EventEmitter(), { user: { id: "bot" }, channels: { fetch: async () => channel } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-live-help-notice-"));
  const store = new SessionStore(path.join(dir, "test.db"));
  const leases = new VoiceLeaseManager();
  const notify = vi.fn(async (_thread: string, _text: string) => {});
  const logger = { child() { return this; }, info() {}, warn() {}, debug() {}, error() {} } as unknown as Logger;
  const manager = new LiveHelpManager({ store, leases, logger, apiKey: () => "fixture-key", host: {
    inspectVoiceChannel: async () => ({ ok: true, guildId: channel.guild.id, channelName: channel.name,
      type: channel.type, obfuscated: false }),
    runCall: opts => runLiveHelpCall({ ...opts, client: client as unknown as Client, apiKey: "fixture-key", logger }),
    notify,
  } });
  const record: SessionRecord = { id: "discord:fixture-thread", platform: "discord", channelRef: "fixture-thread",
    parentRef: "fixture-parent", agentId: "copilot", acpSessionId: "existing-text-session", repoPath: null,
    configJson: "{}", createdUtc: "2026-01-01T00:00:00Z", updatedUtc: "2026-01-01T00:00:00Z" };
  store.upsert(record);
  const original = store.get(record.id);
  if (ending === "setup refusal") upgradeRefused = true;
  try {
    const minted = await manager.mint(record, { voiceChannelId: channel.id, system: "synthetic tutor" }, "fixture-user");
    if (!minted.ok) throw new Error(minted.error);
    if (ending !== "setup refusal") {
      await vi.waitFor(() => expect(store.getLiveHelp(minted.liveId)?.status).toBe("live"));
      if (ending === "close") peer.close(1011, "fixture quota unavailable");
      else wire.write(Buffer.from([0x83, 0x00]));
    }
    const reason = ending === "close" ? "live provider closed (code=1011 reason=fixture quota unavailable)"
      : ending === "parser error" ? "live provider error: Invalid WebSocket frame: invalid opcode 3"
      : "Unexpected server response: 403";
    await vi.waitFor(() => expect(notify).toHaveBeenCalledExactlyOnceWith(record.channelRef,
      `🎙️ Live help ended in **Fixture Voice** (\`${minted.liveId}\`): ${reason}.`), { timeout: 1800 });
    expect(store.getLiveHelp(minted.liveId)).toMatchObject({ status: "ended", endReason: reason });
    expect(store.get(record.id)).toEqual(original);
    expect(leases.get(channel.guild.id)).toBeUndefined();
    expect(voice.destroy).toHaveBeenCalledTimes(1);
    expect(client.listenerCount("voiceStateUpdate")).toBe(0);
  } finally {
    await manager.stopAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
