import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import pino from "pino";
import { WebSocket } from "ws";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { GeminiLiveTranscribeClient } from "../packages/core/src/core/audio/gemini-live-transcribe.js";
import { loadConfig } from "../packages/core/src/config.js";

const fixture = vi.hoisted(() => ({ consoleOptions: [] as any[], connection: undefined as any }));
vi.mock("@discordjs/voice", async original => ({
  ...await original<typeof import("@discordjs/voice")>(),
  getVoiceConnection: () => undefined,
  joinVoiceChannel: () => fixture.connection,
  entersState: async () => fixture.connection,
}));
vi.mock("../packages/core/src/platforms/discord/voice-console-capture.js", () => ({
  DiscordVoiceConsoleCaptureHost: class {
    sharedConnection: unknown;
    constructor(opts: any) { fixture.consoleOptions.push(opts); this.sharedConnection = opts.connection; }
    async destroy() {}
  },
}));
vi.mock("../packages/core/src/platforms/discord/voice-console-playback.js", () => ({
  DiscordVoiceConsolePlayback: class { destroy() {} },
}));
vi.mock("../packages/core/src/platforms/discord/thread-voice-call.js", async original => ({
  ...await original<typeof import("../packages/core/src/platforms/discord/thread-voice-call.js")>(),
  DiscordThreadVoiceCall: { connect: async () => ({ done: Promise.resolve({ reason: "fixture ended" }), destroy: async () => {} }) },
}));

class Socket extends EventEmitter {
  readyState = WebSocket.CONNECTING;
  sent: any[] = [];
  constructor(readonly url: string, readonly options?: { headers?: Record<string, string> }) {
    super();
    queueMicrotask(() => { this.readyState = WebSocket.OPEN; this.emit("open"); });
  }
  send(data: string) {
    const frame = JSON.parse(data);
    this.sent.push(frame);
    if (frame.setup) queueMicrotask(() => this.emit("message", Buffer.from('{"setupComplete":{}}')));
  }
  close(code = 1000) { this.readyState = WebSocket.CLOSED; this.emit("close", code, Buffer.alloc(0)); }
}

const clients: GeminiLiveTranscribeClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.close(); vi.restoreAllMocks(); fixture.consoleOptions.length = 0; });

it.each([
  { provider: undefined, unaryModel: undefined, liveModel: undefined, expected: "models/gemini-3.5-transcribe-live-preview" },
  { provider: "developer", unaryModel: "gemini-transcribe-1", liveModel: undefined, expected: "models/gemini-3.5-transcribe-live-preview" },
  { provider: "developer", unaryModel: "custom-unary", liveModel: "legacy-custom-live", expected: "models/legacy-custom-live" },
  { provider: "vertex", unaryModel: "gemini-transcribe-1", liveModel: "vertex-custom-live", expected: "projects/fixture-project/locations/eu/publishers/google/models/vertex-custom-live" },
])("preserves both Discord streaming callers for $provider / $unaryModel / $liveModel", async ({ provider, unaryModel, liveModel, expected }) => {
  const sockets: Socket[] = [];
  const connect = GeminiLiveTranscribeClient.connect.bind(GeminiLiveTranscribeClient);
  const selectedUnary: Array<string | undefined> = [];
  // Retain the real client and setup; substitute only its existing transport/auth seams.
  vi.spyOn(GeminiLiveTranscribeClient, "connect").mockImplementation(async opts => {
    selectedUnary.push(opts.unaryModel);
    const client = await connect({ ...opts, accessToken: "fixture-adc", webSocketFactory: (url, options) => {
      const socket = new Socket(url, options); sockets.push(socket); return socket as unknown as WebSocket;
    } });
    clients.push(client);
    return client;
  });
  fixture.connection = Object.assign(new EventEmitter(), {
    state: { status: "ready" }, destroy: vi.fn(),
  });
  const config = loadConfig({ env: {
    DISCORD_BOT_TOKEN: "fixture-token", DISCORD_ALLOWED_USER_IDS: "123", REPOS_ROOT: tmpdir(),
    SEAM_GEMINI_SPEECH_PROVIDER: provider, SEAM_GEMINI_API_KEY: "fixture-key",
    SEAM_GEMINI_VERTEX_PROJECT_ID: "fixture-project", SEAM_GEMINI_VERTEX_LOCATION: "eu",
    SEAM_GEMINI_VERTEX_LIVE_STT_MODEL: liveModel,
    SEAM_GEMINI_VERTEX_STT_MODEL: "vertex-custom-unary", SEAM_GEMINI_STT_MODEL: unaryModel,
    SEAM_GEMINI_STT_CUSTOM_VOCABULARY: " Seam ,seam,Taylor",
  } });
  const adapter = new DiscordAdapter({ config, logger: pino({ level: "silent" }) });
  vi.spyOn((adapter as any).client.channels, "fetch").mockResolvedValue({
    id: "voice", guild: { id: "guild", voiceAdapterCreator: {} }, isVoiceBased: () => true,
  });
  const transport = await adapter.createVoiceConsoleTransport({ voiceChannelId: "voice", guildId: "guild", consoleId: "console" } as any);
  try {
    await fixture.consoleOptions[0].createTranscriber({ speakerId: "owner", handlers: {} });
    await adapter.runThreadVoiceSession({
      row: { id: "thread-voice", guildId: "guild", voiceChannelId: "voice", ownerUserId: "owner" },
      signal: new AbortController().signal, nextSequence: () => 1, onState: vi.fn(),
    } as any);
    expect(sockets).toHaveLength(2);
    const expectedUnary = provider === "vertex" ? "vertex-custom-unary" : unaryModel ?? "gemini-3.5-transcribe";
    expect(selectedUnary).toEqual([expectedUnary, expectedUnary]);
    for (const socket of sockets) {
      expect(socket.sent[0].setup.model).toBe(expected);
      expect(socket.sent[0].setup.inputAudioTranscription.customVocabulary).toEqual(["Seam", "Taylor"]);
      if (provider === "vertex") {
        expect(socket.url).toContain("aiplatform.googleapis.com");
        expect(socket.options?.headers?.authorization).toBe("Bearer fixture-adc");
      } else expect(socket.url).toContain("generativelanguage.googleapis.com");
    }
  } finally {
    await transport.captureHost.destroy();
    transport.playback.destroy();
    transport.destroyConnection();
  }
});
