import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { speakReplyToOgg } from "../packages/core/src/core/audio/voice-replies.js";

const sampleRate = 24_000;
const pcm = Buffer.alloc(sampleRate / 10 * 2);
for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(Math.sin(i / 2 * 2 * Math.PI * 440 / sampleRate) * 3000), i);
const encoded = pcm.toString("base64");
const response = (provider: string) => provider === "vertex"
  ? Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;rate=24000", data: encoded } }] } }] })
  : Response.json({ steps: [{ type: "model_output", content: [{ type: "audio", data: encoded, sample_rate: sampleRate, channels: 1, mime_type: "audio/l16; rate=24000; channels=1" }] }] });

describe("tts_attach shared provider and codec contract", () => {
  it.each(["developer", "vertex"] as const)("uses real %s request construction and encodes one playable clip with a PCM pause", async provider => {
    const requests: Array<{ url: string; body: any }> = [];
    const fetchFn = vi.fn(async (url: any, init: any) => { requests.push({ url: String(url), body: JSON.parse(init.body) }); return response(provider); }) as unknown as typeof fetch;
    const result = await speakReplyToOgg({ provider, apiKey: "fixture-developer-key", vertexProjectId: "fixture-project", vertexLocation: "global", accessToken: "fixture-adc-token",
      model: "explicit-model-override", voice: "Aoede", pace: "slow", style: "warm", fetchFn,
      ssml: '<speak>Read <sub alias="Doctor">Dr.</sub> Lee, 1234567.<break time="0.5s"/>Again.</speak>' });
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(2);
    const transcripts = requests.map(r => provider === "vertex" ? r.body.contents.parts[0].text : r.body.input);
    expect(transcripts[0]).toContain("TRANSCRIPT:\nRead Doctor Lee, 1234567.");
    expect(transcripts[1]).toContain("TRANSCRIPT:\nAgain.");
    expect(transcripts.every(text => text.includes("Speak slowly") && text.includes("Warm, friendly") && text.includes("verbatim"))).toBe(true);
    if (provider === "vertex") {
      expect(requests[0]!.url).toContain("/models/explicit-model-override:generateContent");
      expect(requests[0]!.body.generation_config.speech_config.voice_config.prebuilt_voice_config.voice_name).toBe("Aoede");
    } else {
      expect(requests[0]!.body).toMatchObject({ model: "explicit-model-override", generation_config: { speech_config: [{ voice: "Aoede" }] } });
    }
    if (!result.ok) throw new Error(result.error);
    expect(Buffer.from(result.ogg).subarray(0, 4).toString()).toBe("OggS");
    expect(Buffer.from(result.ogg).includes(Buffer.from("OpusHead"))).toBe(true);
    const decoded = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-f", "s16le", "-ar", String(sampleRate), "-ac", "1", "pipe:1"], { input: result.ogg });
    expect(decoded.status, decoded.stderr.toString()).toBe(0);
    expect(decoded.stdout.byteLength).toBeGreaterThanOrEqual(Math.floor(.7 * sampleRate * 2) - 960);
    expect(decoded.stdout.byteLength).toBeLessThanOrEqual(Math.ceil(.7 * sampleRate * 2) + 960);
    const middle = decoded.stdout.subarray(.3 * sampleRate * 2, .4 * sampleRate * 2);
    expect(Math.max(...Array.from({ length: middle.length / 2 }, (_, i) => Math.abs(middle.readInt16LE(i * 2))))).toBeLessThan(10);
  });

  it("keeps an explicit literal excerpt intact through Vertex direct recovery", async () => {
    const requests: any[] = [];
    const fetchFn = vi.fn(async (_url, init) => {
      requests.push(JSON.parse(init!.body as string));
      return requests.length === 1 ? Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Request contains an invalid argument." } }, { status: 400 }) : response("vertex");
    }) as unknown as typeof fetch;
    const text = "Use <name>, PID 1234567, then /seam status.";
    const result = await speakReplyToOgg({ provider: "vertex", vertexProjectId: "fixture-project", accessToken: "fixture-token", text, verbatim: true, fetchFn });
    expect(result.ok).toBe(true); expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0])).not.toBe(JSON.stringify(requests[1]));
    for (const request of requests) expect(request.contents.parts[0].text).toContain(text);
  });

  it.each(["developer", "vertex"] as const)("returns the actual %s rejection while leaving final reply delivery to the turn", async provider => {
    const result = await speakReplyToOgg({ provider, apiKey: "fixture-key", vertexProjectId: "fixture-project", accessToken: "fixture-token", text: "Hello", verbatim: true,
      fetchFn: vi.fn(async () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED", message: "aiplatform.endpoints.predict denied for this project" } }, { status: 403 })) as unknown as typeof fetch });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("aiplatform.endpoints.predict denied for this project") });
  });
});
