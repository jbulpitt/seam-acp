import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { ExplicitReplyAudio } from "../packages/core/src/core/audio/explicit-reply-audio.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import { multiplexChatAdapters } from "../packages/core/src/platforms/google-chat/multiplex.js";
import { PubSubPullTransport } from "../packages/core/src/platforms/google-chat/transport.js";
import { GOOGLE_CHAT_MESSAGE_CREATED } from "../packages/core/src/platforms/google-chat/space-subscriptions.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { inboundAttemptId } from "../packages/core/src/core/dispatch/attempt-store.js";
import type { IncomingMessage, MessageAttachment } from "../packages/core/src/platforms/chat-adapter.js";
import { testSessionRouter } from "./helpers/session-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks(); });
const space = { name: "spaces/team", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" };
const audio = { name: "spaces/team/messages/voice/attachments/audio", contentName: "voice_message.m4a",
  contentType: "audio/mpeg", source: "UPLOADED_CONTENT", attachmentDataRef: { resourceName: "native-audio-resource" } };
const audioBytes = Buffer.from("fixture audio bytes");

// Native mobile metadata: omitted text, audio/mpeg for AAC/M4A. IDs and bytes are synthetic.
function setup(options?: { speech: string; answer: string; drive?: boolean; joined?: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-chat-voice-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(path.join(dir, "test.db"));
  cleanups.push(() => store.close());
  const now = new Date().toISOString();
  const record = { id: "google-chat:team", platform: "google-chat", channelRef: "team", parentRef: null,
    agentId: "codex", acpSessionId: "acp-1", repoPath: "/synthetic", configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  let onEvent: (event: any) => Promise<void> = async () => {};
  const runtime = {
    onEvent(f: typeof onEvent) { onEvent = f; }, getSessionInfo: () => ({ sessionId: "acp-1" }),
    getProcessId: () => undefined, getProviderIdentity: () => "synthetic", getFastModeOutcome: () => undefined,
    getPromptCapabilities: () => ({ image: true }),
    prompt: vi.fn(async (_text: string, _attachments?: MessageAttachment[]) => {
      if (options) {
        await orch.prepareReplyAudio({ platform: record.platform, threadId: record.channelRef, sessionId: record.id,
          acpSessionId: record.acpSessionId, args: {} }, { text: options.speech });
      }
      if (options?.answer !== "") await onEvent({ kind: "agent-text", text: options?.answer ?? "VOICE_TURN_REPLY" });
      return { stopReason: "end_turn" };
    }), idle: async () => {}, cancel: async () => {},
  };
  const router = testSessionRouter({ listProfiles: () => [], getProfile: () => undefined,
    describeConfig: () => ({ agent: { value: "codex" }, model: { value: "test" }, effort: { value: null },
      cwd: { value: "/synthetic" }, location: { value: "local" }, fastMode: { value: false },
      role: { value: null }, disableThreadPrefix: { value: false } }),
    ensureSessionRecord: (input: { platform: string; channelRef: string }) => {
      const existing = store.getByChannel(input.platform, input.channelRef);
      if (existing) return existing;
      const row = { ...record, id: `${input.platform}:${input.channelRef}`, platform: input.platform, channelRef: input.channelRef };
      store.upsert(row); return row;
    }, bindRecordLocation: () => "local",
    getOrStartRuntime: vi.fn(async () => runtime) });
  const logger = pino({ level: "silent" });
  const request = vi.fn(async (_scope: string, r: any): Promise<any> => {
    if (r.url.endsWith("/attachments:upload")) return { attachmentDataRef: { attachmentUploadToken: "uploaded" } };
    if (r.responseType === "arraybuffer") return r.url === `https://chat.googleapis.com/v1/media/${audio.attachmentDataRef.resourceName}`
      ? audioBytes : Buffer.from("image bytes");
    if (r.url.includes("/members/")) return { state: options?.joined === false ? "LEFT" : "JOINED" };
    return { name: `spaces/team/messages/reply-${request.mock.calls.length}`, sender: { name: "users/seam", type: "BOT" },
      thread: r.data?.thread ?? { name: "spaces/team/threads/reply" } };
  });
  const uploadForSpace = vi.fn(async () => "https://drive.google.com/file/d/example/view");
  const chat = new GoogleChatAdapter({ api: { request }, subscription: "projects/test/subscriptions/events",
    ...(options?.drive ? { driveUploader: { uploadForSpace } as any } : {}),
    allowedUserIds: new Set(["users/42"]), defaultCwd: "/synthetic", mediaUser: "users/media", nativeImages: true, logger, writeIntervalMs: 0 });
  chat.setCommandDeps({ store, router, mutation: {}, runtimeTransition: {},
    deliveryForChannel: (channel: any, messageId?: string) => orch.deliveryForChannel(channel, messageId) } as any);
  const discord = { platform: "discord", sendMessage: vi.fn(async (channel: any) => ({ channel, id: "discord-reply" })),
    sendPanel: vi.fn(async (channel: any) => ({ channel, id: "discord-panel" })), editPanel: vi.fn(async () => {}),
    editMessage: vi.fn(async () => {}), findMessageByNonce: vi.fn(async () => ({ status: "absent" })) };
  const adapter = multiplexChatAdapters([discord as any, chat], () => "google-chat");
  const config = { DATA_DIR: dir, REPOS_ROOT: "/synthetic", TURN_TIMEOUT_SECONDS: 60,
    DISCORD_ALLOWED_USER_IDS: new Set(["42"]), DEFAULT_MODEL: "test", REPO_EMOJIS: new Map(),
    channelPresets: new Map(), threadPresets: new Map(), SEAM_GEMINI_API_KEY: "fixture-key",
    SEAM_GEMINI_STT_MODEL: "gemini-3.7-flash" };
  const orch = new Orchestrator({ logger, store, router: router as any, adapter,
    renderer: discordRenderer, config: config as any, modelCatalog: fixtureModelCatalog([]) });
  const synthesize = vi.fn(async () => ({ ok: true as const, ogg: Buffer.from("OggS-excerpt"),
    filename: "speech.ogg", mimeType: "audio/ogg", voiceMessage: { durationSeconds: 1, waveform: "AA==" } }));
  if (options) Object.assign(orch, { replyAudio: new ExplicitReplyAudio(store.turnAttempts, synthesize) });
  const incoming: IncomingMessage[] = [], pending: Promise<void>[] = [];
  const run = async (msg: IncomingMessage) => {
    await (orch as any).handleIncomingMessage(msg);
    await (orch as any).queueOnChannel(msg.channel.id, async () => {});
  };
  chat.onMessage(msg => { incoming.push(msg); const work = run(msg); pending.push(work); return work; });
  const transport = new PubSubPullTransport({ api: { request }, subscription: "projects/test/subscriptions/events", logger,
    receive: (event, signal, id) => chat.receiveEvent(event, signal, id),
    receiveWorkspaceMessage: (parsed, signal) => chat.receiveWorkspaceMessage(parsed, signal) });
  const message = (reply = false, caption = "", attachments = [audio]) => ({
    name: "spaces/team/messages/voice", text: caption, createTime: now, space,
    sender: { name: "users/42", displayName: "Taylor", type: "HUMAN" },
    thread: { name: "spaces/team/threads/topic" }, threadReply: reply, attachment: attachments });
  const deliver = async (m: ReturnType<typeof message>, workspace = false) => {
    await transport.process({ ackId: "ack-voice", message: { messageId: "publication", ...(workspace
      ? { attributes: { "ce-type": GOOGLE_CHAT_MESSAGE_CREATED, "ce-id": "voice-event" } } : {}),
      data: Buffer.from(JSON.stringify(workspace ? { message: m } : { type: "MESSAGE", space, user: m.sender, message: m })).toString("base64") } });
    await Promise.all(pending.splice(0));
  };
  const stt = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const url = String(input);
    if (!url.startsWith("https://generativelanguage.googleapis.com/")) throw new Error(`unauthenticated media fetch: ${url}`);
    return Response.json({ candidates: [{ content: { parts: [{ text: "Spoken words from Taylor" }] } }] });
  });
  const sentText = () => request.mock.calls.flatMap(([, r]) => r.data?.text ? [r.data.text as string] : []);
  const mediaCalls = () => request.mock.calls.filter(([, r]) => r.responseType === "arraybuffer");
  return { store, runtime, request, chat, synthesize, uploadForSpace, incoming, message, deliver, stt, sentText, mediaCalls, discord, run };
}

describe("Google Chat audio reaches the shared voice-note turn path", () => {
  it.each([false, true])("downloads authenticated audio and posts Heard before one answer (topic reply=%s)", async reply => {
    const h = setup();
    const native = h.message(reply);
    delete (native as Partial<typeof native>).text;
    if (!reply) delete (native as Partial<typeof native>).threadReply;
    await h.deliver(native, true);
    expect(h.runtime.prompt).toHaveBeenCalledOnce();
    expect(h.runtime.prompt.mock.calls[0]![0]).toContain('_The user (Taylor) sent a voice note:_ "Spoken words from Taylor"');
    expect(h.runtime.prompt.mock.calls[0]![0]).not.toContain("Discord CDN");
    expect(h.runtime.prompt.mock.calls[0]![0]).not.toContain(audio.attachmentDataRef.resourceName);
    expect(h.mediaCalls()).toEqual([["media", expect.objectContaining({ method: "GET", responseType: "arraybuffer",
      url: `https://chat.googleapis.com/v1/media/${audio.attachmentDataRef.resourceName}`, params: { alt: "media" } })]]);
    const sttBody = JSON.parse(h.stt.mock.calls[0]![1]!.body as string);
    expect(sttBody.contents[0].parts).toContainEqual({ inline_data: { mime_type: "audio/mpeg", data: audioBytes.toString("base64") } });
    expect(h.sentText()).toEqual(['_Heard:_ "Spoken words from Taylor"', "VOICE_TURN_REPLY"]);
    const writes = h.request.mock.calls.filter(([, r]) => r.data?.text || r.data?.cardsV2);
    expect(writes.every(([, r]) => r.url.includes("spaces/team/messages"))).toBe(true);
    const creates = writes.filter(([, r]) => r.method === "POST");
    expect(creates.every(([, r]) => reply ? r.data.thread?.name === "spaces/team/threads/topic" : !r.data.thread)).toBe(true);
    const inbound = h.incoming[0]!;
    expect(inbound.channel).toEqual({ platform: "google-chat", id: "team" });
    expect(h.store.turnAttempts.get(inboundAttemptId(inbound.messageId!))).toMatchObject({ state: "completed", deliveryDone: true });
    expect(h.discord.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps the caption and image, with one transcript across direct/Workspace redelivery", async () => {
    const h = setup();
    const image = { ...audio, contentName: "photo.png", contentType: "image/png",
      attachmentDataRef: { resourceName: "spaces/team/messages/voice/attachments/image" } };
    const m = h.message(true, "Please use this caption too.", [audio, image]);
    await h.deliver(m); await h.deliver(m, true); await h.deliver(m, true);
    expect(h.runtime.prompt).toHaveBeenCalledOnce();
    expect(h.runtime.prompt.mock.calls[0]![0]).toContain("Please use this caption too.");
    expect(h.runtime.prompt.mock.calls[0]![0]).toContain("Spoken words from Taylor");
    expect(h.runtime.prompt.mock.calls[0]![1]).toEqual([expect.objectContaining({ filename: "photo.png",
      url: `data:image/png;base64,${Buffer.from("image bytes").toString("base64")}` })]);
    expect(h.mediaCalls()).toHaveLength(2);
    expect(h.stt).toHaveBeenCalledOnce();
    expect(h.sentText().filter(text => text.includes("Heard:"))).toHaveLength(1);
  });

  it.each(["download", "transcription"])("reports the actual %s cause and still sends the caption once", async failure => {
    const h = setup(), cause = failure === "download" ? "App does not have access to this attachment." : "Speech quota exhausted";
    if (failure === "download") {
      const request = h.request.getMockImplementation()!;
      h.request.mockImplementation(async (scope, r) => { if (r.responseType === "arraybuffer") throw new Error(cause); return request(scope, r); });
    } else h.stt.mockResolvedValue(Response.json({ error: { message: cause } }, { status: 429 }));
    await h.deliver(h.message(false, "Keep the written instruction."), true);
    expect(h.runtime.prompt).toHaveBeenCalledOnce();
    expect(h.runtime.prompt.mock.calls[0]![0]).toContain("Keep the written instruction.");
    expect(h.runtime.prompt.mock.calls[0]![0]).toContain(cause);
    expect(h.sentText()[0]).toContain("Couldn't transcribe voice note:");
    expect(h.sentText()[0]).toContain(cause);
    expect(h.sentText()).not.toContainEqual(expect.stringContaining("not sent to the agent"));
    expect(h.mediaCalls()).toHaveLength(1);
    if (failure === "download") expect(h.stt).not.toHaveBeenCalled();
  });

  it("keeps Chat text/image messages on the ordinary attachment path", async () => {
    const h = setup();
    await h.deliver(h.message(false, "Describe this image", [{ ...audio, contentName: "photo.png", contentType: "image/png" }]));
    expect(h.stt).not.toHaveBeenCalled();
    expect(h.runtime.prompt.mock.calls[0]![0]).toContain("Describe this image");
    expect(h.runtime.prompt.mock.calls[0]![1]).toEqual([expect.objectContaining({ filename: "photo.png" })]);
    expect(h.mediaCalls()).toHaveLength(1);
    expect(h.sentText()).toEqual(["VOICE_TURN_REPLY"]);
  });

  it("keeps Discord CDN transcription, attribution and the original audio URL", async () => {
    const h = setup(), url = "https://cdn.discordapp.com/attachments/1/2/voice.ogg?ex=signed";
    const stt = h.stt.getMockImplementation()!;
    h.stt.mockImplementation(async (...args) => String(args[0]) === url ? new Response(audioBytes) : stt(...args));
    await h.run({ messageId: "discord-voice", channel: { platform: "discord", id: "1300000000000000002", parentId: "1300000000000000003" }, authorId: "42",
      authorName: "Taylor", authorIsBot: false, text: "Discord caption", raw: {},
      attachments: [{ url, filename: "voice.ogg", contentType: "audio/ogg", size: audioBytes.length }] });
    expect(h.runtime.prompt).toHaveBeenCalledOnce();
    expect(h.runtime.prompt.mock.calls[0]![0]).toContain("Discord caption");
    expect(h.runtime.prompt.mock.calls[0]![0]).toContain(`_Original audio (Discord CDN; signed URL, may expire):_ ${url}`);
    expect(h.discord.sendMessage.mock.calls.map(call => (call as any)[1])).toContain('_Heard:_ "Spoken words from Taylor"');
    expect(h.mediaCalls()).toHaveLength(0);
    expect(h.stt.mock.calls.filter(([input]) => String(input) === url)).toHaveLength(1);
  });
});

describe("selected Google Chat speech on a real inbound turn", () => {
  it.each([true, false])("prefers one native Ogg alongside the written response with Drive enabled (topic=%s)", async topic => {
    const h = setup({ speech: "Short excerpt", answer: "Longer written answer", drive: true });
    const message = h.message(topic, "Please read this", []);
    await h.deliver(message, true);
    await h.deliver(message, true);
    expect(h.synthesize).toHaveBeenCalledExactlyOnceWith("google-chat:team", { text: "Short excerpt" });
    expect(h.uploadForSpace).not.toHaveBeenCalled();
    const uploads = h.request.mock.calls.filter(([, r]) => r.url.endsWith("/attachments:upload"));
    expect(uploads).toHaveLength(1);
    expect(uploads[0]![0]).toBe("media");
    expect(uploads[0]![1].data.includes("Content-Type: audio/ogg")).toBe(true);
    expect(uploads[0]![1].data.includes("OggS-excerpt")).toBe(true);
    const posts = h.request.mock.calls.filter(([, r]) => r.method === "POST" && (r.data?.text || r.data?.attachment));
    expect(posts.map(([scope]) => scope)).toEqual(["chat", "media"]);
    expect(posts[0]![1].data.text).toBe("Longer written answer");
    expect(posts[1]![1].data.attachment).toEqual([{ attachmentDataRef: { attachmentUploadToken: "uploaded" } }]);
    expect(posts.every(([, r]) => topic ? r.data.thread?.name === "spaces/team/threads/topic" : !r.data.thread)).toBe(true);
    expect(new Set(posts.map(([, r]) => r.params.messageId)).size).toBe(2);
    expect(h.store.turnAttempts.get(inboundAttemptId(h.incoming[0]!.messageId!))).toMatchObject({
      deliveryDone: true, replyAudio: { state: "delivered", messageId: expect.stringContaining("spaces/team/messages/") } });
    expect(h.discord.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps Drive delivery when the media user has not joined", async () => {
    const h = setup({ speech: "Short excerpt", answer: "Written answer", drive: true, joined: false });
    await h.deliver(h.message(true, "Read this", []), true);
    expect(h.uploadForSpace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      data: Buffer.from("OggS-excerpt"), mimeType: "audio/ogg" }), "spaces/team", expect.any(Function));
    expect(h.sentText()).toEqual(["Written answer", expect.stringContaining("drive.google.com")]);
    expect(h.request.mock.calls.some(([, r]) => r.url.endsWith("/attachments:upload"))).toBe(false);
  });

  it("keeps ordinary Ogg files on Drive", async () => {
    const h = setup({ speech: "unused", answer: "", drive: true });
    const file = { data: Buffer.from("OggS"), filename: "recording.ogg", mimeType: "audio/ogg" };
    await h.chat.sendFile({ platform: "google-chat", id: "team" }, file);
    expect(h.uploadForSpace).toHaveBeenCalledExactlyOnceWith(file, "spaces/team", expect.any(Function));
  });

  it.each([true, false])("sends one native attachment for audio-only completion in a topic (Drive=%s)", async drive => {
    const h = setup({ speech: "Just speech", answer: "", drive });
    await h.deliver(h.message(true, "Read aloud", []), true);
    const uploads = h.request.mock.calls.filter(([, r]) => r.url.endsWith("/attachments:upload"));
    expect(uploads).toHaveLength(1);
    expect(uploads[0]![1].data.includes("OggS-excerpt")).toBe(true);
    const posts = h.request.mock.calls.filter(([, r]) => r.method === "POST" && (r.data?.text || r.data?.attachment));
    expect(posts).toHaveLength(1);
    expect(posts[0]![0]).toBe("media");
    expect(posts[0]![1].data).toMatchObject({ thread: { name: "spaces/team/threads/topic" },
      attachment: [{ attachmentDataRef: { attachmentUploadToken: "uploaded" } }] });
    expect(h.store.turnAttempts.get(inboundAttemptId(h.incoming[0]!.messageId!))).toMatchObject({
      deliveryDone: true, replyAudio: { state: "delivered" } });
  });
});
