import { describe, expect, it } from "vitest";
import * as compiled from "../packages/core/dist/core/audio/gemini-tts.js";
import * as source from "../packages/core/src/core/audio/gemini-tts.js";
import { StreamingSpeechSegmenter } from "../packages/core/src/core/audio/streaming-speech-segmenter.js";
import { clipSpokenText, selectSpokenProse } from "../packages/core/src/core/audio/voice-replies.js";

const vertex = { provider: "vertex" as const, vertexProjectId: "test-project", accessToken: "test-adc", text: "Hello there" };
const bare = { code: 400, status: "INVALID_ARGUMENT", message: "Request contains an invalid argument." };
const success = () => Response.json({ candidates: [{ content: { parts: [{ inlineData: {
  mimeType: "audio/l16;rate=24000", data: Buffer.from([1, 2]).toString("base64"),
} }] } }] });

describe("structured Vertex recovery", () => {
  for (const [implementation, tts] of [["compiled", compiled], ["source", source]] as const) {
    for (const selected of [undefined, "gemini-3.8-flash-tts"]) {
      for (const [kind, error] of [
        ["unqualified", bare],
        ["qualified", { ...bare, details: [{ reason: "MODEL_VALIDATION_FAILED" }] }],
        ["specific", { ...bare, message: "Invalid voice name: fixture-voice" }],
      ] as const) {
        it(`${implementation} ${selected ?? "new default"} returns the real ${kind} error without duplicate requests`, async () => {
          const bodies: string[] = [];
          const result = await tts.synthesizeSpeechWithGemini({ ...vertex, model: selected, fetchFn: async (_url, init) => {
            bodies.push(String(init?.body));
            return Response.json({ error }, { status: 400, headers: { "x-goog-request-id": "fixture-request" } });
          } });
          expect(bodies).toHaveLength(1);
          expect(result).toMatchObject({ ok: false, error: expect.stringContaining(error.message) });
          if (result.ok) throw new Error("expected the provider error");
          expect(result.error).toContain("http=400");
          expect(result.error).toContain("status=INVALID_ARGUMENT");
          expect(result.error).toContain("attempt=1");
          expect(result.error).toContain("request=fixture-request");
          if (kind === "qualified") expect(result.error).toContain("reason=MODEL_VALIDATION_FAILED");
        });
      }
    }

    it(`${implementation} preserves legacy recovery with two distinct supported bodies`, async () => {
      const bodies: any[] = [];
      const result = await tts.synthesizeSpeechWithGemini({ ...vertex, model: "gemini-3.1-flash-tts-preview", fetchFn: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return bodies.length === 1 ? Response.json({ error: bare }, { status: 400 }) : success();
      } });
      expect(result.ok).toBe(true);
      expect(bodies).toHaveLength(2);
      expect(bodies[0].contents.parts[0].text).toContain("Director's notes:");
      expect(bodies[1].contents.parts[0].text).toBe("Read the following text aloud verbatim in a natural conversational voice:\nHello there");
      expect(new Set(bodies.map(body => JSON.stringify(body))).size).toBe(2);
    });

    it(`${implementation} does not repeat an already-direct legacy request`, async () => {
      const bodies: string[] = [];
      const result = await tts.synthesizeSpeechWithGemini({ ...vertex, text: "A clear sentence for the family briefing. ".repeat(40),
        model: "gemini-3.1-flash-tts-preview", fetchFn: async (_url, init) => {
          bodies.push(String(init?.body));
          return Response.json({ error: bare }, { status: 400 });
        } });
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining(bare.message) });
      expect(bodies.length).toBeGreaterThan(1);
      expect(bodies.length).toBe(new Set(bodies).size);
    });
  }

  it("returns the structured unary error after an empty stream without a second unary body", async () => {
    const urls: string[] = [];
    const result = await source.streamSpeechWithGemini({ ...vertex, retryDelayMs: 0,
      onAudioDelta: () => { throw new Error("no audio expected"); }, fetchFn: async input => {
        urls.push(String(input));
        if (String(input).includes(":streamGenerateContent")) return new Response(
          `data: ${JSON.stringify({ candidates: [{ finishReason: "STOP" }] })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
        return Response.json({ error: bare }, { status: 400 });
      } });
    expect(urls).toHaveLength(2);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(bare.message) });
  });
});

describe("structured speech text", () => {
  const prose = "Read **the [guide](https://example.com/guide)** and https://github.com/example/repo?tab=readme. " +
    "Try https://www.google.com/search?q=fixture. " +
    "Run `npm run build -- --maxWorkers=2` and open `/home/test/Projects/repo/file.ts`. " +
    "Use `/seam config tts` with --verbose. " +
    "Meet at 4827 Elm Road, Austin, TX 78704 at 11:45 a.m. Commit: 71f4d21. PID 3058646.";
  for (const provider of ["developer", "vertex"] as const) {
    for (const caller of ["ordinary reply", "voice console"] as const) {
      it(`${provider} preserves speech intent for ${caller} without putting directions in the transcript`, async () => {
        const ordinary = clipSpokenText(selectSpokenProse({ all: "ignore this preamble", afterLastTool: prose, sawTool: true })).text;
        const segmenter = new StreamingSpeechSegmenter();
        const text = caller === "ordinary reply" ? ordinary : [...segmenter.feed(prose), ...segmenter.flush()].join(" ");
        let body: any;
        const result = await source.synthesizeSpeechWithGemini({ ...vertex, provider, apiKey: "test-key", text,
          pace: "slow", style: "warm", fetchFn: async (_url, init) => {
            body = JSON.parse(String(init?.body));
            return provider === "vertex" ? success() : Response.json({ steps: [{ content: [{ type: "audio", data: "AQI=", mime_type: "audio/l16" }] }] });
          } });
        expect(result.ok).toBe(true);
        const part = provider === "vertex" ? body.contents[0].parts[0] : body.input[0].content[0];
        const speech = part.text;
        expect(speech).toContain("the guide");
        expect(speech).toContain("a GitHub link");
        expect(speech).toContain("a Google search");
        expect(speech).toContain("a file path");
        expect(speech).toContain("seam config tts");
        expect(speech).toContain("4827 Elm Road, Austin, TX 78704 at 11:45 a.m.");
        expect(speech).toContain("the commit hash");
        expect(speech).toContain("the process ID");
        expect(speech).not.toMatch(/https?:|maxWorkers|--|\/home|\/seam|71f4d21|3058646|Director's notes|TRANSCRIPT:|Read the following/);
        const delivery = provider === "vertex" ? part.speechMetadata.style : part.annotations[0].style;
        expect(delivery).toMatch(/slow/i);
        expect(delivery).toMatch(/warm/i);
      });
    }
  }
});
