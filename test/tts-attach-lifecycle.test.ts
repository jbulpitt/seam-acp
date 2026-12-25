import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { pino } from "pino";
import { TurnAttemptStore, type TurnAttempt } from "../packages/core/src/core/dispatch/attempt-store.js";
import { ExplicitReplyAudio } from "../packages/core/src/core/audio/explicit-reply-audio.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { deliveryChunkNonce, deliveryNonce } from "../packages/core/src/core/dispatch/delivery-proof.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { discordHistory } from "./helpers/discord-history.js";

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); vi.restoreAllMocks(); });
const channel = { platform: "discord", id: "thread" };
const clip = { ok: true as const, ogg: Buffer.from("OggS-fixture"), filename: "reply.ogg", mimeType: "audio/ogg", voiceMessage: { durationSeconds: 1, waveform: "AA==" } };
function fixture() {
  const db = new Database(":memory:"); databases.push(db);
  const store = new TurnAttemptStore(db);
  const start = (id = "turn-1", acp = "same-acp") => {
    const spec = { id, target: "thread", session: "live", prompt: "Write a lesson", createdUtc: new Date().toISOString() } as DispatchSpec;
    store.admit(spec); const attempt = store.claim(spec, "identity", "boot"); store.bind(attempt, acp); store.startPrompt(attempt);
    return store.get(id)!;
  };
  const attempt = start();
  const synthesize = vi.fn(async () => clip);
  const speech = new ExplicitReplyAudio(store, synthesize);
  const complete = (a: TurnAttempt = attempt, output = "Written lesson, distinct from spoken excerpt") => store.complete(a, {
    id: a.id, target: "thread", status: "completed", output, finishedUtc: new Date().toISOString(),
  });
  return { store, attempt, synthesize, speech, start, complete };
}

function delivery(f: ReturnType<typeof fixture>) {
  const messages: Array<{ id: string; text: string; nonce: string; files: string[] }> = [];
  const history = discordHistory();
  const send = vi.fn(async (_channel, text: string, options: { nonce: string }) => {
    const prior = messages.find(row => row.nonce === options.nonce);
    if (prior) return { channel, id: prior.id };
    const id = history.post(_channel.id, { id: `message-${messages.length}`, content: text });
    const row = { id, text, nonce: options.nonce, files: [] as string[] }; messages.push(row);
    return { channel, id: row.id };
  });
  const append = vi.fn(async (message, file) => {
    const row = messages.find(row => row.id === message.id)!;
    if (!row.files.includes(file.filename)) row.files.push(file.filename);
  });
  const adapter = {
    sendMessage: send,
    sendFile: vi.fn(async (_channel, file, options) => {
      const ref = await send(channel, file.caption ?? "", options);
      messages.find(row => row.id === ref.id)!.files.push(file.filename);
      history.messages.find(row => row.id === ref.id)!.attachments.set(file.filename, { name: file.filename, size: file.data.length });
      return ref;
    }),
    appendFile: append,
    // Discord is matched on what its history shows; Google Chat looks a message up by the nonce's ID.
    findMessageByNonce: vi.fn(async (target, nonce: string, sinceMs: number, sent) => {
      if (target.platform !== "google-chat") return history.find(target, nonce, sinceMs, sent);
      const row = messages.find(row => row.nonce === nonce);
      return row ? { status: "found", message: { channel, id: row.id } } : { status: "absent" };
    }),
  };
  const makeHost = () => {
    const host = Object.create(Orchestrator.prototype) as any;
    Object.assign(host, { store: { turnAttempts: f.store }, adapter, replyAudioDeliveries: new Map(),
      logger: pino({ level: "silent" }), deliveryForChannel: (target: typeof channel) => ({ channel: target }),
      config: { threadPresets: new Map(), disabledFeatures: new Map() } });
    return host;
  };
  return { host: makeHost(), makeHost, messages, adapter, append };
}

describe("tts_attach attempt lifecycle", () => {
  it("coalesces simultaneous calls and reuses the durable receipt after reattachment", async () => {
    const f = fixture(); let release!: () => void;
    f.synthesize.mockImplementation(async () => { await new Promise<void>(resolve => { release = resolve; }); return clip; });
    const a = f.speech.prepare(f.attempt, { text: "Practice this sentence" });
    const b = f.speech.prepare(f.attempt, { text: "Practice this sentence" });
    expect(f.synthesize).toHaveBeenCalledOnce(); release();
    expect(await a).toEqual(await b);
    const reattached = new ExplicitReplyAudio(f.store, f.synthesize);
    expect(await reattached.prepare(f.store.get(f.attempt.id)!, { text: "Practice this sentence" })).toMatchObject({ prepared: true, delivered: false, turnId: "turn-1" });
    expect(f.synthesize).toHaveBeenCalledOnce();
  });

  it("reports a different second intentional call without replacing the first clip", async () => {
    const f = fixture(); const first = await f.speech.prepare(f.attempt, { text: "First passage" });
    await expect(f.speech.prepare(f.attempt, { text: "Different passage" })).rejects.toThrow(/one text or SSML passage/);
    expect(f.synthesize).toHaveBeenCalledOnce(); expect(f.store.get(f.attempt.id)!.replyAudio!.file!.filename).toBe(first.filename);
  });

  it("keeps a provider failure as the cached operation result and leaves the written turn active", async () => {
    const f = fixture(); f.synthesize.mockResolvedValue({ ok: false, error: "Vertex HTTP403: permission denied" } as never);
    for (let i = 0; i < 2; i++) await expect(f.speech.prepare(f.attempt, { text: "Hello" })).rejects.toThrow("Vertex HTTP403: permission denied");
    expect(f.store.get(f.attempt.id)!.state).toBe("active"); expect(f.synthesize).toHaveBeenCalledOnce();
  });

  it("reports Discord's encoded request ceiling without clipping or saving an oversized file", async () => {
    const f = fixture();
    f.synthesize.mockResolvedValue({ ...clip, ogg: new Uint8Array(25 * 1024 * 1024 + 1) } as never);
    await expect(f.speech.prepare(f.attempt, { text: "Hello" })).rejects.toThrow(/Discord.*25 MiB request-size ceiling/);
    expect(f.store.get(f.attempt.id)!.replyAudio).toMatchObject({ state: "failed", error: expect.stringMatching(/25 MiB/) });
    expect(f.store.get(f.attempt.id)!.replyAudio?.file).toBeUndefined();
  });

  it("does not blindly re-synthesize an interrupted preparing operation with unknown acceptance", async () => {
    const f = fixture(); const key = (await import("node:crypto")).createHash("sha256").update(JSON.stringify({ text: "Hello" })).digest("hex");
    f.store.recordReplyAudio(f.attempt, { requestKey: key, acpSessionId: "same-acp", state: "preparing" });
    await expect(f.speech.prepare(f.attempt, { text: "Hello" })).rejects.toThrow(/acceptance is unknown/);
    expect(f.synthesize).not.toHaveBeenCalled();
  });

  it("discards output if cancellation wins during synthesis", async () => {
    const f = fixture(); let release!: () => void;
    f.synthesize.mockImplementation(async () => { await new Promise<void>(resolve => { release = resolve; }); return clip; });
    const prepared = f.speech.prepare(f.attempt, { text: "Never deliver" });
    f.store.cancel(f.attempt.id); release();
    await expect(prepared).rejects.toThrow(/cancelled or replaced/);
    expect(f.store.get(f.attempt.id)!.replyAudio).toBeUndefined();
  });

  it("cannot carry a cancelled turn's prepared clip into the next turn on the same ACP", async () => {
    const f = fixture(); await f.speech.prepare(f.attempt, { text: "Old excerpt" }); f.store.cancel(f.attempt.id);
    const next = f.start("turn-2"); const d = delivery(f); f.complete(next, "New response");
    await d.host.sendTerminalAttemptDelivery(next.id, channel, { kind: "message", text: "New response" });
    expect(d.append).not.toHaveBeenCalled(); expect(f.store.get(f.attempt.id)!.replyAudio).toBeUndefined();
  });
});

describe("tts_attach final Discord response delivery", () => {
  it("adds the clip to the same final written message, deduplicating operation and delivery retries", async () => {
    const f = fixture(); const receipt = await f.speech.prepare(f.attempt, { text: "Buenos días" }); f.complete(); const d = delivery(f);
    const payload = { kind: "message", text: "Written lesson, distinct from spoken excerpt" };
    await d.host.sendTerminalAttemptDelivery(f.attempt.id, channel, payload);
    await d.host.sendTerminalAttemptDelivery(f.attempt.id, channel, payload);
    expect(d.messages).toEqual([{ id: "message-0", text: payload.text, nonce: deliveryNonce(f.attempt.id), files: [receipt.filename] }]);
    expect(d.append).toHaveBeenCalledOnce(); expect(f.store.get(f.attempt.id)!.replyAudio).toMatchObject({ state: "delivered", messageId: "message-0" });
    expect(f.store.isDeliveryProven(f.attempt.id)).toBe(true);
  });

  it("attaches to the last persisted chunk of a streamed/split reply", async () => {
    const f = fixture(); const receipt = await f.speech.prepare(f.attempt, { text: "Only the practice sentence" }); const d = delivery(f);
    for (const [index, text] of ["First paragraph", "Second paragraph", "Final paragraph"].entries()) await d.host.sendStreamAttemptText(f.attempt, channel, text, index);
    f.complete();
    await d.host.finalizeMessagesStream(channel, f.attempt.spec, { finalize: async () => {}, sentCount: 3 }, { text: "All paragraphs" }, undefined, "", false);
    expect(d.messages.map(row => row.files)).toEqual([[], [], [receipt.filename]]);
    expect(d.messages[2]!.nonce).toBe(deliveryChunkNonce(deliveryNonce(f.attempt.id), 2));
    expect(d.messages).toHaveLength(3);
  });

  it("attaches to the last text message when the reply ends in a file, and sends the file once", async () => {
    const f = fixture(); const receipt = await f.speech.prepare(f.attempt, { text: "One clip" }); const d = delivery(f);
    for (const text of ["Written lesson", "```seam-attach\nlesson.pdf\n```"]) f.store.prepareStreamDelivery(f.attempt, channel.id, text);
    f.complete();
    const sendFile = d.host.emitAttachFence = vi.fn(async () => {});
    d.append.mockRejectedValueOnce(new Error("connection lost"));
    await expect(d.host.recoverRecordedDelivery(f.store.get(f.attempt.id)!, channel, true)).rejects.toThrow("connection lost");
    expect(await d.host.recoverRecordedDelivery(f.store.get(f.attempt.id)!, channel)).toBe("delivered");
    expect(d.messages.map(row => [row.text, row.files])).toEqual([["Written lesson", [receipt.filename]]]);
    expect(sendFile).toHaveBeenCalledOnce();
  });

  it("posts the audio once as its own message when the reply is only a file", async () => {
    const f = fixture(); const receipt = await f.speech.prepare(f.attempt, { text: "One clip" }); const d = delivery(f);
    f.store.prepareStreamDelivery(f.attempt, channel.id, "```seam-attach\nlesson.pdf\n```");
    f.complete();
    const sendFile = d.host.emitAttachFence = vi.fn(async () => {});
    const upload = d.adapter.sendFile.getMockImplementation()!;
    d.adapter.sendFile.mockImplementationOnce(async (...args) => { await upload(...args); throw new Error("connection lost after Discord accepted it"); });
    await expect(d.host.recoverRecordedDelivery(f.store.get(f.attempt.id)!, channel, true)).rejects.toThrow("connection lost");
    expect(await d.host.recoverRecordedDelivery(f.store.get(f.attempt.id)!, channel)).toBe("delivered");
    expect(d.messages).toEqual([{ id: "message-0", text: "", nonce: deliveryNonce(`reply-audio-${f.attempt.id}`), files: [receipt.filename] }]);
    expect(sendFile).toHaveBeenCalledOnce(); expect(d.append).not.toHaveBeenCalled();
    expect(f.store.get(f.attempt.id)!.replyAudio?.state).toBe("delivered"); expect(f.store.isDeliveryProven(f.attempt.id)).toBe(true);
  });

  it("supports ordinary playable audio-only completion without a placeholder or voice-message flag", async () => {
    const f = fixture(); const receipt = await f.speech.prepare(f.attempt, { text: "Audio only" }); f.complete(f.attempt, ""); const d = delivery(f);
    await d.host.sendTerminalAttemptDelivery(f.attempt.id, channel, { kind: "message", text: "" });
    expect(d.messages).toEqual([{ id: "message-0", text: "", nonce: deliveryNonce(f.attempt.id), files: [receipt.filename] }]);
    expect(d.adapter.sendFile).toHaveBeenCalledWith(channel, expect.not.objectContaining({ voiceMessage: expect.anything() }), expect.objectContaining({ enforceNonce: true }));
  });

  it("recovers an accepted attachment edit whose acknowledgement was lost without another synth or post", async () => {
    const f = fixture(); const receipt = await f.speech.prepare(f.attempt, { text: "One clip" }); f.complete(); const d = delivery(f);
    d.append.mockImplementationOnce(async (message, file) => { d.messages.find(row => row.id === message.id)!.files.push(file.filename); throw new Error("connection lost after Discord accepted edit"); });
    await expect(d.host.sendTerminalAttemptDelivery(f.attempt.id, channel, { kind: "message", text: "Written lesson" })).rejects.toThrow(/connection lost/);
    expect(f.store.isDeliveryProven(f.attempt.id)).toBe(false);
    const restored = d.makeHost();
    expect(await restored.recoverRecordedDelivery(f.store.get(f.attempt.id)!, channel)).toBe("delivered");
    expect(d.messages).toHaveLength(1); expect(d.messages[0]!.files).toEqual([receipt.filename]); expect(f.synthesize).toHaveBeenCalledOnce();
  });

  it("the real Discord append path preserves other files and does not add an already-present clip", async () => {
    const message = { attachments: new Map([["other", { id: "other", name: "worksheet.pdf" }]]), edit: vi.fn(async () => {}) };
    const adapter = Object.create(DiscordAdapter.prototype) as DiscordAdapter;
    Object.assign(adapter, { fetchSendableChannel: async () => ({ messages: { fetch: async () => message } }) });
    const file = { data: Buffer.from("OggS"), filename: "speech.ogg", mimeType: "audio/ogg" };
    await adapter.appendFile({ channel, id: "message" }, file);
    expect(message.edit).toHaveBeenCalledWith({ attachments: [{ id: "other" }], files: [{ attachment: file.data, name: file.filename }] });
    message.attachments.set("audio", { id: "audio", name: "speech.ogg" });
    await adapter.appendFile({ channel, id: "message" }, file);
    expect(message.edit).toHaveBeenCalledOnce();
  });
});

describe("Google Chat speech recovery", () => {
  it.each(["Written answer", ""])("recovers a lost Google Chat acknowledgement without another upload (text=%j)", async text => {
    const f = fixture();
    const receipt = await f.speech.prepare(f.attempt, { text: "Spoken excerpt" });
    f.complete(f.attempt, text);
    const d = delivery(f);
    const chat = { platform: "google-chat", id: "thread" };
    const upload = d.adapter.sendFile.getMockImplementation()!;
    d.adapter.sendFile.mockImplementationOnce(async (...args) => {
      await upload(...args);
      throw new Error("connection lost after Google Chat accepted file");
    });
    await expect(d.host.sendTerminalAttemptDelivery(f.attempt.id, chat, { kind: "message", text })).rejects.toThrow(/connection lost/);
    expect(f.store.isDeliveryProven(f.attempt.id)).toBe(false);
    expect(await d.makeHost().recoverRecordedDelivery(f.store.get(f.attempt.id)!, chat)).toBe("delivered");
    expect(d.adapter.sendFile).toHaveBeenCalledOnce();
    expect(d.messages.flatMap(m => m.files)).toEqual([receipt.filename]);
    expect(d.messages).toHaveLength(text ? 2 : 1);
    expect(d.append).not.toHaveBeenCalled();
    expect(f.store.get(f.attempt.id)!.replyAudio).toMatchObject({ state: "delivered", messageId: d.messages.at(-1)!.id });
    expect(f.synthesize).toHaveBeenCalledOnce();
  });
});
