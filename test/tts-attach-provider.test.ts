import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { streamSpeechWithGemini } from "../packages/core/src/core/audio/gemini-tts.js";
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

  it("keeps an explicit literal excerpt intact through Vertex direct recovery for legacy overrides", async () => {
    const requests: any[] = [];
    const fetchFn = vi.fn(async (_url, init) => {
      requests.push(JSON.parse(init!.body as string));
      return requests.length === 1 ? Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Request contains an invalid argument." } }, { status: 400 }) : response("vertex");
    }) as unknown as typeof fetch;
    const text = "Use <name>, PID 1234567, https://example.com/guide, then /seam status.";
    const result = await speakReplyToOgg({ provider: "vertex", vertexProjectId: "fixture-project", accessToken: "fixture-token", model: "gemini-3.1-flash-tts-preview", text, verbatim: true, fetchFn });
    expect(result.ok).toBe(true); expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0])).not.toBe(JSON.stringify(requests[1]));
    for (const request of requests) expect(request.contents.parts[0].text).toContain(text);
    expect(requests[1].contents.parts[0].text).not.toContain("Say the link labels");
  });

  it.each(["developer", "vertex"] as const)("returns the actual %s rejection while leaving final reply delivery to the turn", async provider => {
    const result = await speakReplyToOgg({ provider, apiKey: "fixture-key", vertexProjectId: "fixture-project", accessToken: "fixture-token", text: "Hello", verbatim: true,
      fetchFn: vi.fn(async () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED", message: "aiplatform.endpoints.predict denied for this project" } }, { status: 403 })) as unknown as typeof fetch });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("aiplatform.endpoints.predict denied for this project") });
  });

  for (const provider of ["developer", "vertex"] as const) {
    for (const selected of [undefined, "gemini-3.8-flash-tts"] as const) {
      const expectedModel = selected ?? "gemini-3.8-flash-lite-tts";
      it(`${provider} ${selected ?? "3.8 default"} preserves explicit SSML and selected words with PCM, voice, pace and style`, async () => {
        const requests: Array<{ url: string; body: any }> = [];
        const fetchFn = vi.fn(async (url: any, init: any) => {
          requests.push({ url: String(url), body: JSON.parse(init.body) });
          return response(provider);
        }) as unknown as typeof fetch;
        const result = await speakReplyToOgg({
          provider,
          apiKey: "fixture-developer-key",
          vertexProjectId: "fixture-project",
          vertexLocation: "global",
          accessToken: "fixture-adc-token",
          ...(selected ? { model: selected } : {}),
          voice: "Aoede",
          pace: "slow",
          style: "warm",
          fetchFn,
          ssml: '<speak>Read <sub alias="Doctor">Dr.</sub> Lee, &lt;name&gt;, /seam status, PID 1234567 and https://github.com/example/repo?tab=readme.<break time="0.5s"/>Again.</speak>',
        });
        expect(result.ok).toBe(true);
        expect(requests).toHaveLength(2);
        const texts = requests.map(r => provider === "vertex" ? r.body.contents[0].parts[0].text : r.body.input[0].content[0].text);
        expect(texts).toEqual([
          "Read Doctor Lee, <name>, /seam status, PID 1234567 and https://github.com/example/repo?tab=readme.",
          "Again.",
        ]);
        for (const req of requests) {
          if (provider === "vertex") {
            expect(req.url).toBe(`https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global/publishers/google/models/${expectedModel}:generateContent`);
            expect(req.body.generationConfig).toEqual({
              responseModalities: ["AUDIO"],
              responseFormat: [{ audio: { mimeType: "AUDIO_L16" } }],
              speechConfig: { languageCode: "en-US", voiceConfig: { voice: "Aoede" } },
            });
            expect(req.body.contents[0].parts[0].speechMetadata.style).toMatch(/slowly.*warm/i);
          } else {
            expect(req.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
            expect(req.body.model).toBe(expectedModel);
            expect(req.body.response_format).toEqual({ type: "audio", mime_type: "audio/l16", sample_rate: 24_000 });
            expect(req.body.generation_config.speech_config).toEqual([{ voice: "Aoede" }]);
            expect(req.body.input[0].content[0].annotations[0].style).toMatch(/slowly.*warm/i);
          }
        }
        if (!result.ok) throw new Error(result.error);
        const decoded = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-f", "s16le", "-ar", String(sampleRate), "-ac", "1", "pipe:1"], { input: result.ogg });
        expect(decoded.status, decoded.stderr.toString()).toBe(0);
        const middle = decoded.stdout.subarray(.3 * sampleRate * 2, .4 * sampleRate * 2);
        expect(Math.max(...Array.from({ length: middle.length / 2 }, (_, i) => Math.abs(middle.readInt16LE(i * 2))))).toBeLessThan(10);
      });
    }

    it(`${provider} keeps normal auto-TTS readability cleanup separate from explicit verbatim speech on 3.8`, async () => {
      const text = "Read **the [guide](https://example.com/guide)**, <name>, https://github.com/example/repo?tab=readme, " +
        "`npm run build -- --maxWorkers=2`, /home/test/Projects/repo/file.ts, /seam status, PID 1234567, 99.12345 " +
        "at 4827 Elm Road, Austin, TX 78704 at 11:45 a.m.";
      const captured: any[] = [];
      const fetchFn = vi.fn(async (_url, init) => {
        captured.push(JSON.parse(init!.body as string));
        return response(provider);
      }) as unknown as typeof fetch;
      const base = { provider, apiKey: "fixture-key", vertexProjectId: "fixture-project", accessToken: "fixture-token", voice: "Aoede", pace: "slow" as const, style: "warm" as const, fetchFn };

      const autoResult = await speakReplyToOgg({ ...base, text });
      const explicitResult = await speakReplyToOgg({ ...base, text, verbatim: true });
      expect(autoResult.ok).toBe(true);
      expect(explicitResult.ok).toBe(true);
      expect(captured).toHaveLength(2);

      const spokenText = (body: any) => provider === "vertex" ? body.contents[0].parts[0].text : body.input[0].content[0].text;
      const autoSpeech = spokenText(captured[0]);
      expect(autoSpeech).toContain("the guide");
      expect(autoSpeech).toContain("a GitHub link");
      expect(autoSpeech).toContain("a shell command");
      expect(autoSpeech).toContain("a file path");
      expect(autoSpeech).toContain("seam status");
      expect(autoSpeech).toContain("the process ID");
      expect(autoSpeech).toContain("a precise decimal value");
      expect(autoSpeech).toContain("4827 Elm Road, Austin, TX 78704 at 11:45 a.m.");
      expect(autoSpeech).not.toMatch(/https?:|maxWorkers|\/home|\/seam|1234567|99\.12345|Director's notes/);

      expect(spokenText(captured[1])).toBe(text);
    });

    it(`${provider} preserves verbatim words when streaming 3.8 speech and on unary fallback`, async () => {
      const requests: Array<{ url: string; body: any }> = [];
      const text = "Use <name>, /seam status, PID 1234567 and https://github.com/example/repo.";
      const deltas: Buffer[] = [];
      const fetchFn = vi.fn(async (url: any, init: any) => {
        const body = JSON.parse(init.body);
        requests.push({ url: String(url), body });
        if (requests.length === 1) {
          const emptySse = provider === "vertex"
            ? `data: ${JSON.stringify({ candidates: [{ finishReason: "STOP" }] })}\n\n`
            : `event: interaction.completed\ndata: ${JSON.stringify({ event_type: "interaction.completed", interaction: { status: "completed" } })}\n\ndata: [DONE]\n\n`;
          return new Response(emptySse, { headers: { "content-type": "text/event-stream" } });
        }
        return response(provider);
      }) as unknown as typeof fetch;
      const result = await streamSpeechWithGemini({
        provider,
        apiKey: "fixture-key",
        vertexProjectId: "fixture-project",
        accessToken: "fixture-token",
        text,
        verbatim: true,
        retryDelayMs: 0,
        fetchFn,
        onAudioDelta: part => { deltas.push(Buffer.from(part.pcm)); },
      });
      expect(result.ok).toBe(true);
      expect(deltas).toEqual([]);
      expect(requests).toHaveLength(2);
      for (const req of requests) {
        const speech = provider === "vertex" ? req.body.contents[0].parts[0].text : req.body.input[0].content[0].text;
        expect(speech).toBe(text);
      }
    });
  }

  it("keeps long Vertex explicit verbatim excerpts segmented without duplicate recovery or rewriting", async () => {
    const requests: any[] = [];
    const chunk = "Use <name>, /seam status, PID 1234567, 99.12345 at 4827 Elm Road. ";
    const text = chunk.repeat(20).trim();
    const result = await speakReplyToOgg({
      provider: "vertex",
      vertexProjectId: "fixture-project",
      accessToken: "fixture-token",
      text,
      verbatim: true,
      fetchFn: vi.fn(async (_url, init) => {
        requests.push(JSON.parse(init!.body as string));
        return response("vertex");
      }) as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    expect(requests.length).toBeGreaterThan(1);
    const segments = requests.map(body => {
      expect(body.generationConfig.responseFormat).toEqual([{ audio: { mimeType: "AUDIO_L16" } }]);
      return body.contents[0].parts[0].text;
    });
    expect(segments.join(" ")).toBe(text);

    const bareRequests: any[] = [];
    const bareResult = await speakReplyToOgg({
      provider: "vertex",
      vertexProjectId: "fixture-project",
      accessToken: "fixture-token",
      text: "Use <name>, PID 1234567.",
      verbatim: true,
      fetchFn: vi.fn(async (_url, init) => {
        bareRequests.push(JSON.parse(init!.body as string));
        return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Request contains an invalid argument." } }, { status: 400 });
      }) as unknown as typeof fetch,
    });
    expect(bareRequests).toHaveLength(1);
    expect(bareResult).toMatchObject({ ok: false, error: expect.stringContaining("Request contains an invalid argument.") });
  });
});
