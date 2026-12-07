import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { loadConfig } from "../packages/core/src/config.js";
import { streamSpeechWithGemini, synthesizeSpeechWithGemini } from "../packages/core/src/core/audio/gemini-tts.js";
import { vertexLiveWsUrl, vertexModelUrl } from "../packages/core/src/core/audio/google-speech-provider.js";

const model = "gemini-3.8-flash-lite-tts";
const pcm = Buffer.from([1, 2, 3, 4]);
const text = "Meet at 4827 Elm Road, Austin, TX 78704 at 11:45 a.m.";
const audio = { pcm, sampleRate: 24_000, channels: 1 };
const providers = ["developer", "vertex"] as const;
type Provider = typeof providers[number];
type RecordedRequest = { url: string; headers: Headers; body: any };

function fixture(provider: Provider, emptyStream = false) {
  const requests: RecordedRequest[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = await request.json() as any;
    requests.push({ url: request.url, headers: request.headers, body });
    const streaming = body.stream || request.url.includes(":streamGenerateContent");
    const inline = { mimeType: "audio/l16;rate=24000;channels=1", data: pcm.toString("base64") };
    if (streaming) {
      const frames = provider === "vertex"
        ? [
            ...emptyStream ? [] : [{ candidates: [{ content: { parts: [{ inlineData: inline }] } }] }],
            { candidates: [{ finishReason: "STOP" }] },
          ].map(value => `data: ${JSON.stringify(value)}\n\n`).join("")
        : [
            ...emptyStream ? [] : [{ event_type: "step.delta", delta: {
              type: "audio", data: inline.data, mime_type: inline.mimeType,
            } }],
            { event_type: "interaction.completed", interaction: { status: "completed" } },
          ].map(value => `event: ${value.event_type}\ndata: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(frames, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json(provider === "vertex"
      ? { candidates: [{ content: { parts: [{ inlineData: inline }] } }] }
      : { steps: [{ type: "model_output", content: [{ type: "audio", data: inline.data, mime_type: inline.mimeType }] }] });
  };
  return { requests, opts: {
    provider, apiKey: "test-key", vertexProjectId: "test-project", vertexLocation: "global",
    accessToken: "test-adc", voice: "Leda", pace: "slow" as const, style: "warm" as const,
    text, fetchFn, retryDelayMs: 0,
  } };
}

function expectModernRequest(provider: Provider, request: RecordedRequest, selected = model) {
  const { body, headers, url } = request;
  if (provider === "developer") {
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(headers.get("x-goog-api-key")).toBe("test-key");
    expect(body.model).toBe(selected);
    expect(body.store).toBe(false);
    expect(body.response_format).toEqual({ type: "audio", mime_type: "audio/l16", sample_rate: 24_000 });
    expect(body.generation_config.speech_config).toEqual([{ voice: "Leda" }]);
    expect(body.input).toEqual([{ type: "user_input", content: [{
      type: "text", text, annotations: [{ type: "speech_metadata", style: expect.any(String) }],
    }] }]);
    const delivery = body.input[0].content[0].annotations[0].style;
    expect(delivery).toMatch(/slow/i);
    expect(delivery).toMatch(/warm/i);
  } else {
    const method = url.includes(":streamGenerateContent") ? "streamGenerateContent?alt=sse" : "generateContent";
    expect(url).toBe(`https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/${selected}:${method}`);
    expect(headers.get("authorization")).toBe("Bearer test-adc");
    expect(headers.get("x-goog-user-project")).toBe("test-project");
    expect(body.generationConfig).toEqual({
      responseModalities: ["AUDIO"], responseFormat: [{ audio: { mimeType: "AUDIO_L16" } }],
      speechConfig: { languageCode: "en-US", voiceConfig: { voice: "Leda" } },
    });
    expect(body.contents).toEqual([{ role: "user", parts: [{ text, speechMetadata: { style: expect.any(String) } }] }]);
    expect(body.contents[0].parts[0].speechMetadata.style).toMatch(/slow/i);
    expect(body.contents[0].parts[0].speechMetadata.style).toMatch(/warm/i);
  }
}

describe("Gemini 3.8 TTS migration", () => {
  it("defaults the shared configuration to Flash-Lite while preserving explicit model overrides", () => {
    const env = { DISCORD_BOT_TOKEN: "test-token", DISCORD_ALLOWED_USER_IDS: "123", REPOS_ROOT: tmpdir() };
    expect(loadConfig({ env, warn: () => {} }).SEAM_GEMINI_TTS_MODEL).toBe(model);
    expect(loadConfig({ env: { ...env, SEAM_GEMINI_TTS_MODEL: "gemini-3.1-flash-tts-preview" }, warn: () => {} }).SEAM_GEMINI_TTS_MODEL)
      .toBe("gemini-3.1-flash-tts-preview");
  });

  for (const provider of providers) {
    for (const mode of ["unary", "streaming", "fallback"] as const) {
      it(`${provider} ${mode} uses structured speech and explicit raw PCM with the new default`, async () => {
        const f = fixture(provider, mode === "fallback");
        const deltas: Buffer[] = [];
        const result = mode === "unary"
          ? await synthesizeSpeechWithGemini(f.opts)
          : await streamSpeechWithGemini({ ...f.opts, onAudioDelta: part => { deltas.push(Buffer.from(part.pcm)); } });
        expect(f.requests).toHaveLength(mode === "fallback" ? 2 : 1);
        for (const request of f.requests) expectModernRequest(provider, request);
        expect(result).toEqual(mode === "unary" ? { ok: true, audio }
          : mode === "streaming" ? { ok: true, streamed: true, audioDeltas: 1 }
          : { ok: true, streamed: false, audio });
        expect(deltas).toEqual(mode === "streaming" ? [pcm] : []);
      });
    }

    it(`${provider} preserves the full Flash override with the same modern contract`, async () => {
      const f = fixture(provider);
      const result = await synthesizeSpeechWithGemini({ ...f.opts, model: "gemini-3.8-flash-tts" });
      expectModernRequest(provider, f.requests[0]!, "gemini-3.8-flash-tts");
      expect(result).toEqual({ ok: true, audio });
    });

    for (const legacy of provider === "vertex"
      ? ["gemini-3.1-flash-tts-preview", "gemini-2.5-pro-tts"]
      : ["gemini-3.1-flash-tts-preview", "gemini-2.5-pro-preview-tts"]) {
      it(`${provider} retains the existing request for the explicit ${legacy} override`, async () => {
        const f = fixture(provider);
        const result = await synthesizeSpeechWithGemini({ ...f.opts, model: legacy });
        const { url, body } = f.requests[0]!;
        if (provider === "developer") {
          expect(body.model).toBe(legacy);
          expect(body.input).toContain(`TRANSCRIPT:\n${text}`);
          expect(body.response_format).toEqual({ type: "audio" });
        } else {
          expect(url).toContain(`/v1beta1/projects/test-project/locations/global/publishers/google/models/${legacy}:`);
          expect(body.contents.parts[0].text).toContain(`TRANSCRIPT:\n${text}`);
          expect(body.generation_config.speech_config.voice_config.prebuilt_voice_config.voice_name).toBe("Leda");
        }
        expect(result).toEqual({ ok: true, audio });
      });
    }

    it(`${provider} keeps the provider's real rejection for an explicit unknown model`, async () => {
      const f = fixture(provider);
      const message = "Publisher model custom-tts is not enabled in this project";
      const result = await synthesizeSpeechWithGemini({ ...f.opts, model: "custom-tts", fetchFn: async () =>
        Response.json({ error: { code: 404, status: "NOT_FOUND", message } }, { status: 404 }) });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(message);
    });
  }

  it("keeps long Vertex transcripts segmented and concatenates headerless PCM in order", async () => {
    const f = fixture("vertex");
    const text = "Meet at 4827 Elm Road at 11:45 a.m. Bring a bottle of water and a packed lunch. ".repeat(30).trim();
    const requests: any[] = [];
    const result = await synthesizeSpeechWithGemini({ ...f.opts, text, fetchFn: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: {
        mimeType: "audio/l16;rate=24000", data: Buffer.from([requests.length, 0]).toString("base64"),
      } }] } }] });
    } });
    expect(requests.length).toBeGreaterThan(1);
    const segments = requests.map(body => {
      const part = body.contents[0].parts[0];
      expect(part.text.length).toBeLessThanOrEqual(1000);
      expect(part.text).not.toMatch(/Director's notes|TRANSCRIPT:|Read the following/);
      expect(part.speechMetadata.style).toMatch(/slow/i);
      expect(body.generationConfig.responseFormat).toEqual([{ audio: { mimeType: "AUDIO_L16" } }]);
      return part.text;
    });
    expect(segments.join(" ")).toBe(text);
    expect(result).toEqual({ ok: true, audio: { ...audio, pcm: Buffer.from(requests.flatMap((_, i) => [i + 1, 0])) } });
  });

  it("keeps Vertex STT and Live routing unchanged", () => {
    expect(vertexModelUrl({ projectId: "test-project", location: "global", model: "gemini-3.5-transcribe-preview", method: "generateContent" }))
      .toBe("https://aiplatform.googleapis.com/v1beta1/projects/test-project/locations/global/publishers/google/models/gemini-3.5-transcribe-preview:generateContent");
    expect(vertexLiveWsUrl()).toBe("wss://aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent");
  });
});
