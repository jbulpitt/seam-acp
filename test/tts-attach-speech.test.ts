import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ synthesize: vi.fn(), encode: vi.fn() }));
vi.mock("../packages/core/src/core/audio/gemini-tts.js", async original => ({
  ...await original<typeof import("../packages/core/src/core/audio/gemini-tts.js")>(),
  synthesizeSpeechWithGemini: mocks.synthesize,
}));
vi.mock("../packages/core/src/core/audio/pcm-to-opus.js", () => ({ encodePcmToOggOpus: mocks.encode }));
import { speakReplyToOgg, TTS_MAX_CHARS } from "../packages/core/src/core/audio/voice-replies.js";

beforeEach(() => {
  mocks.synthesize.mockReset().mockResolvedValue({ ok: true, audio: { pcm: new Uint8Array([1, 0, 2, 0]), sampleRate: 24_000, channels: 1 } });
  mocks.encode.mockReset().mockResolvedValue({ ok: true, ogg: new Uint8Array([79, 103, 103, 83]) });
});

describe("tts_attach speech synthesis", () => {
  it.each(["developer", "vertex"] as const)("resolves substitutions and joins contiguous speech using effective %s settings", async provider => {
    const result = await speakReplyToOgg({ provider, apiKey: "fixture", vertexProjectId: "fixture-project", vertexLocation: "global",
      ssml: '<speak>Repeat after <sub alias="Doctor">Dr.</sub> Lee.<break time="500ms"/>Again.</speak>',
      voice: "Aoede", model: "fixture-model", pace: "slow", style: "warm" } as never);
    expect(result.ok).toBe(true);
    expect(mocks.synthesize.mock.calls.map(([input]) => input.text)).toEqual(["Repeat after Doctor Lee.", "Again."]);
    expect(mocks.synthesize).toHaveBeenCalledWith(expect.objectContaining({ provider, model: "fixture-model", voice: "Aoede", pace: "slow", style: "warm", verbatim: true }));
    const encoded = mocks.encode.mock.calls[0]![0];
    expect(encoded.pcm.byteLength).toBe(4 + 24_000 * 2 * .5 + 4);
    expect([...encoded.pcm.slice(4, -4)]).toEqual(Array(24_000).fill(0));
    expect(mocks.encode).toHaveBeenCalledTimes(1);
  });

  it("treats angle brackets as literal text and preserves selected identifiers and numbers", async () => {
    const text = 'Use <name>, /seam status, PID 1234567 and 99.12345.';
    await speakReplyToOgg({ apiKey: "fixture", text, verbatim: true } as never);
    expect(mocks.synthesize).toHaveBeenCalledWith(expect.objectContaining({ text, verbatim: true }));
  });

  it.each([
    ['<speak><emphasis>Hi</emphasis></speak>', /unsupported.*emphasis/i],
    ['<speak><break time="-1s"/>Hi</speak>', /break.*time/i],
    ['<speak><break time="NaNs"/>Hi</speak>', /break.*time/i],
    ['<speak><break strength="strong"/>Hi</speak>', /unsupported.*strength/i],
    ['<speak><sub>Hi</sub></speak>', /sub.*alias/i],
    ['<speak>Hi', /XML|closed|malformed/i],
    ['<speak><break time="1s"/></speak>', /empty.*speech/i],
    ['<p>Hi</p>', /speak.*root/i],
    ['<speak bogus="yes">Hi</speak>', /unsupported.*bogus/i],
    ['<speak><sub alias="Hello">Hi<break time="1s"/></sub></speak>', /unsupported.*sub/i],
  ])("rejects invalid SSML before synthesis: %s", async (ssml, reason) => {
    const result = await speakReplyToOgg({ apiKey: "fixture", ssml } as never);
    expect(result).toEqual({ ok: false, error: expect.stringMatching(reason) });
    expect(mocks.synthesize).not.toHaveBeenCalled();
    expect(mocks.encode).not.toHaveBeenCalled();
  });

  it("reports the existing text bound without clipping an explicit excerpt", async () => {
    expect(await speakReplyToOgg({ apiKey: "fixture", text: "x".repeat(TTS_MAX_CHARS + 1), verbatim: true } as never))
      .toEqual({ ok: false, error: expect.stringMatching(/4000.*character|character.*4000/i) });
    expect(mocks.synthesize).not.toHaveBeenCalled();
  });

  it("keeps the provider's real cause and does not encode a partial clip", async () => {
    mocks.synthesize.mockResolvedValueOnce({ ok: false, error: "Vertex HTTP403: aiplatform.endpoints.predict denied" });
    expect(await speakReplyToOgg({ provider: "vertex", text: "Hello", verbatim: true } as never))
      .toEqual({ ok: false, error: "Vertex HTTP403: aiplatform.endpoints.predict denied" });
    expect(mocks.encode).not.toHaveBeenCalled();
  });

  it("decodes XML entities and honors the returned PCM format for pause sizing", async () => {
    mocks.synthesize.mockResolvedValue({ ok: true, audio: { pcm: new Uint8Array([1, 0, 2, 0]), sampleRate: 48_000, channels: 1 } });
    const result = await speakReplyToOgg({ apiKey: "fixture", ssml: '<speak>A &amp; <sub alias="B &amp; C">ignored</sub><break time=".5s"/>Again</speak>' } as never);
    expect(result.ok).toBe(true);
    expect(mocks.synthesize.mock.calls.map(([input]) => input.text)).toEqual(["A & B & C", "Again"]);
    expect(mocks.encode.mock.calls[0]![0]).toMatchObject({ sampleRate: 48_000, channels: 1 });
    expect(mocks.encode.mock.calls[0]![0].pcm.byteLength).toBe(48_000 + 8);
  });

  it("refuses incompatible PCM segments instead of encoding at the wrong rate", async () => {
    mocks.synthesize.mockResolvedValueOnce({ ok: true, audio: { pcm: new Uint8Array([1, 0]), sampleRate: 24_000, channels: 1 } })
      .mockResolvedValueOnce({ ok: true, audio: { pcm: new Uint8Array([1, 0]), sampleRate: 48_000, channels: 1 } });
    expect(await speakReplyToOgg({ apiKey: "fixture", ssml: '<speak>One<break time="1ms"/>Two</speak>' } as never))
      .toEqual({ ok: false, error: expect.stringMatching(/incompatible PCM/) });
    expect(mocks.encode).not.toHaveBeenCalled();
  });

  it("does not confuse uncompressed PCM size with the encoded Discord request ceiling", async () => {
    const result = await speakReplyToOgg({ apiKey: "fixture", ssml: '<speak>One<break time="600s"/>Two</speak>' } as never);
    expect(result.ok).toBe(true);
    expect(mocks.encode.mock.calls[0]![0].pcm.byteLength).toBe(28_800_008);
    expect(mocks.encode).toHaveBeenCalledOnce();
  });
});
