/** Control-plane Gemini text-to-speech for Discord voice replies. */
import { createHash } from "node:crypto";
import { sanitizeMarkdownProse } from "./streaming-speech-segmenter.js";
import {
  requireVertexConfig,
  resolveSpeechAccessToken,
  vertexModelUrl,
  type GeminiSpeechAuth,
} from "./google-speech-provider.js";
export const DEFAULT_TTS_MODEL = "gemini-3.8-flash-lite-tts";
const DEFAULT_TTS_VOICE = "Kore";
/** Long replies (up to TTS_MAX_CHARS) can take >90s to synthesize. */
const TTS_TIMEOUT_MS = 180_000;
const TTS_STREAM_IDLE_TIMEOUT_MS = 20_000;
const TTS_MAX_ATTEMPTS = 3;
const TTS_RETRY_DELAY_MS = 250;
const TTS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const TTS_MAX_SSE_EVENT_CHARS = 4 * 1024 * 1024;
const TTS_MAX_ERROR_BODY_BYTES = 64 * 1024;

/** Official Gemini TTS prebuilt voices (30). Preview: https://aistudio.google.com/generate-speech */
export const GEMINI_TTS_VOICES: ReadonlyArray<{ name: string; style: string }> = [
  { name: "Zephyr", style: "Bright" },
  { name: "Puck", style: "Upbeat" },
  { name: "Charon", style: "Informative" },
  { name: "Kore", style: "Firm" },
  { name: "Fenrir", style: "Excitable" },
  { name: "Leda", style: "Youthful" },
  { name: "Orus", style: "Firm" },
  { name: "Aoede", style: "Breezy" },
  { name: "Callirrhoe", style: "Easy-going" },
  { name: "Autonoe", style: "Bright" },
  { name: "Enceladus", style: "Breathy" },
  { name: "Iapetus", style: "Clear" },
  { name: "Umbriel", style: "Easy-going" },
  { name: "Algieba", style: "Smooth" },
  { name: "Despina", style: "Smooth" },
  { name: "Erinome", style: "Clear" },
  { name: "Algenib", style: "Gravelly" },
  { name: "Rasalgethi", style: "Informative" },
  { name: "Laomedeia", style: "Upbeat" },
  { name: "Achernar", style: "Soft" },
  { name: "Alnilam", style: "Firm" },
  { name: "Schedar", style: "Even" },
  { name: "Gacrux", style: "Mature" },
  { name: "Pulcherrima", style: "Forward" },
  { name: "Achird", style: "Friendly" },
  { name: "Zubenelgenubi", style: "Casual" },
  { name: "Vindemiatrix", style: "Gentle" },
  { name: "Sadachbia", style: "Lively" },
  { name: "Sadaltager", style: "Knowledgeable" },
  { name: "Sulafat", style: "Warm" },
];

export const GEMINI_TTS_VOICE_PREVIEW_URL = "https://aistudio.google.com/generate-speech";

export function findGeminiTtsVoice(input: string): { name: string; style: string } | undefined {
  const q = input.trim().toLowerCase();
  if (!q) return undefined;
  return GEMINI_TTS_VOICES.find((v) => v.name.toLowerCase() === q);
}

export function geminiTtsVoiceChoices(prefix: string): { name: string; value: string }[] {
  const q = prefix.trim().toLowerCase();
  const items = !q
    ? GEMINI_TTS_VOICES
    : GEMINI_TTS_VOICES.filter(
        (v) =>
          v.name.toLowerCase().includes(q) || v.style.toLowerCase().includes(q)
      );
  return items.map((v) => ({ name: `${v.name} — ${v.style}`, value: v.name }));
}

export const TTS_PACES = ["slow", "natural", "fast", "faster"] as const;
export type TtsPace = (typeof TTS_PACES)[number];
export const TTS_STYLES = ["neutral", "warm", "clear"] as const;
export type TtsStyle = (typeof TTS_STYLES)[number];

export function isTtsPace(v: string): v is TtsPace {
  return (TTS_PACES as readonly string[]).includes(v);
}
export function isTtsStyle(v: string): v is TtsStyle {
  return (TTS_STYLES as readonly string[]).includes(v);
}

function ttsDeliveryStyle(pace: TtsPace, style: TtsStyle): string {
  const paceNote =
    pace === "slow"
      ? "Speak slowly and clearly, with unhurried pacing. Do not rush."
      : pace === "faster"
        ? "Speak very fast — rapid, high-tempo delivery, noticeably quicker than brisk. Compress the pauses but keep every word crisp and intelligible; do not slur or drop words."
        : pace === "fast"
          ? "Speak at a brisk, energetic pace. Keep it intelligible, not breathless."
          : "Speak at a natural conversational pace.";
  const styleNote =
    style === "warm"
      ? "Warm, friendly, approachable tone."
      : style === "clear"
        ? "Crisp articulation, like explaining something carefully."
        : "Neutral, even delivery. No extra character.";
  return `${paceNote} ${styleNote}`;
}

export function buildTtsInput(text: string, pace: TtsPace = "natural", style: TtsStyle = "neutral", verbatim = false): string {
  const transcript = sanitizeTtsTranscript(text, verbatim);
  const delivery = ttsDeliveryStyle(pace, style);
  if (verbatim) {
    return (
      `Director's notes: ${delivery} ` +
      `Read the transcript verbatim. Do not paraphrase, replace, abbreviate or add words. ` +
      `Angle brackets are literal text, not speech markup. Read only the transcript, no commentary.\n\n` +
      `TRANSCRIPT:\n${transcript}`
    );
  }
  return (
    `Director's notes: ${delivery} ` +
    `When the transcript contains a URL, name the site or page in a few words ` +
    `(e.g. "a Google search", "a GitHub link") — do not read the web address, path, or query string. ` +
    `Paraphrase highly technical content (long shell commands, flags, file paths) in a few words. ` +
    `Opaque identifiers, hashes, and complex numeric values have already been replaced with plain labels. ` +
    `Read those labels exactly. Never reconstruct, guess, approximate, substitute, or invent an omitted value. ` +
    `Read the numbers that remain in the transcript as written, including street numbers, postal codes, and clock times. ` +
    `Slash commands: say the words without the leading slash (e.g. "seam config tts").\n` +
    `Speak this Discord reply clearly. Read only the following transcript, no commentary.\n\n` +
    `TRANSCRIPT:\n${transcript}`
  );
}

/**
 * Remove terminal/control framing that can survive an agent stream while
 * remaining invisible in Discord. The visible Markdown pass happens earlier;
 * this is the final provider-boundary guard for split escape sequences and
 * Unicode direction/zero-width controls.
 */
export function sanitizeTtsTranscript(text: string, verbatim = false): string {
  const controlsRemoved = text
    // OSC (terminal title/link) and CSI (colour/cursor) escape sequences.
    .replace(/\u001B\](?:[^\u0007\u001B]|\u001B(?!\\))*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
    // Preserve ordinary whitespace, but never send other C0/C1 controls.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, " ")
    // Invisible formatting can alter how adjacent text is interpreted.
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "")
    .replace(/\r\n?/g, "\n")
    .normalize("NFC");

  return (verbatim ? controlsRemoved : simplifyOpaqueSpeechValues(controlsRemoved)).trim();
}

const CLOCK_TIME = String.raw`(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?`;
const CLOCK_OR_NUMERIC_CHAIN = new RegExp(
  String.raw`\b(?:(${CLOCK_TIME}(?:-${CLOCK_TIME})?)(?![-/:]\d)|\d{2,}(?:[-/:]\d{2,})+)\b`,
  "g"
);
const US_STREET_NAME =
  /^[ \t]+(?:[\p{L}\d][\p{L}\d.'’-]*[ \t]+){1,6}(?:ave(?:nue)?|blvd|boulevard|cir(?:cle)?|ct|court|dr(?:ive)?|hwy|highway|ln|lane|pkwy|parkway|pl|place|rd|road|st(?:reet)?|ter(?:race)?|trl|trail|way)\b/iu;
const US_ZIP_PREFIX =
  /(?:\bzip(?:[ \t]+code)?[ \t]*:?[ \t]*|,[ \t]*(?:AK|AL|AR|AS|AZ|CA|CO|CT|DC|DE|FL|GA|GU|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MP|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|PR|RI|SC|SD|TN|TX|UT|VA|VI|VT|WA|WI|WV|WY)[ \t]+)$/i;

function isUsZipCode(value: string, offset: number, transcript: string): boolean {
  return /^\d{5}(?:-\d{4})?$/.test(value)
    && US_ZIP_PREFIX.test(transcript.slice(Math.max(0, offset - 32), offset));
}

/**
 * Remove values that generative speech can mispronounce or silently mutate.
 * The replacement is deterministic and happens before the provider sees the
 * transcript, so director notes never have to ask the model to interpret raw
 * hashes, IDs, or complex numbers.
 */
export function simplifyOpaqueSpeechValues(text: string): string {
  return text
    // Contextual labels preserve what the value represents without exposing it.
    .replace(/\b(?:PID|process\s+ID)\s*(?:[:=#]\s*)?[A-Za-z0-9][A-Za-z0-9_-]{5,}\b/gi, "the process ID")
    .replace(/\b(?:commit(?:\s+hash)?|revision)\s*(?:[:=#]\s*)?[0-9a-f]{7,64}\b/gi, "the commit hash")
    .replace(/\b(session|turn|binding|console|request|trace|dispatch|job)\s+(?:ID|identifier)\s*(?:[:=#]\s*)?[A-Za-z0-9][A-Za-z0-9_-]{5,}\b/gi, (_match, kind: string) => `the ${kind.toLowerCase()} identifier`)
    // UUIDs and mixed opaque tokens without a useful nearby label.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, "an identifier")
    .replace(/\b(?=[A-Za-z0-9_-]{12,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9][A-Za-z0-9_-]*\b/g, "an identifier")
    .replace(/\b(?=[0-9a-f]{7,64}\b)(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]+\b/gi, "a hash")
    // Keep clock times and address numbers in context. Other complex values
    // become labels so the speech model does not have to approximate them.
    .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, "a date")
    .replace(CLOCK_OR_NUMERIC_CHAIN, (value, clock: string | undefined, offset: number, transcript: string) =>
      clock || isUsZipCode(value, offset, transcript) ? value : "a numeric value")
    .replace(/\bv?\d+(?:\.\d+){2,}\b/gi, "a version number")
    .replace(/\b\d+(?:\.\d+)?[eE][+-]?\d+\b/g, "a scientific value")
    .replace(/\b\d+\.\d{3,}\b/g, "a precise decimal value")
    .replace(/\b\d{1,3}(?:,\d{3})+\b/g, "a large number")
    .replace(/\b\d{4,}(?:-\d{4})?\b/g, (value, offset: number, transcript: string) => {
      const streetNumber = value.length <= 6 && US_STREET_NAME.test(transcript.slice(offset + value.length));
      return streetNumber || isUsZipCode(value, offset, transcript) ? value : "a large number";
    });
}

export type TtsPcm = {
  pcm: Uint8Array;
  sampleRate: number;
  channels: number;
};

export type TtsResult = { ok: true; audio: TtsPcm } | { ok: false; error: string };

export type StreamingTtsResult =
  | { ok: true; streamed: true; audioDeltas: number }
  | { ok: true; streamed: false; audio: TtsPcm }
  | { ok: false; error: string };

function usesStructuredTts(model: string): boolean {
  return model === "gemini-3.8-flash-lite-tts" || model === "gemini-3.8-flash-tts";
}

function spokenLink(url: string): string {
  const suffix = /[.,!?;:)\]]+$/.exec(url)?.[0] ?? "";
  const address = url.slice(0, url.length - suffix.length);
  try {
    const parsed = new URL(address);
    const host = parsed.hostname.replace(/^www\./i, "");
    const label = /(^|\.)github\.com$/i.test(host) ? "a GitHub link"
      : /(^|\.)google\.[a-z.]+$/i.test(host)
        ? parsed.pathname === "/search" ? "a Google search" : "a Google link"
        : `a link to ${host}`;
    return label + suffix;
  } catch {
    return "a link" + suffix;
  }
}

/** 3.8 recites text verbatim; content directions must be applied before synthesis. */
function structuredTtsTranscript(text: string): string {
  const inline = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    if (/^\/[a-z][\w-]*(?:\s|$)/i.test(code)) return code.slice(1);
    return /\s/.test(code) && /(?:\s--?[a-z]|[|;&]|\S\/\S)/i.test(code) ? "a shell command" : code;
  });
  const prose = sanitizeMarkdownProse(inline)
    .replace(/<?https?:\/\/[^\s<>]+>?/gi, url => spokenLink(url.replace(/^<|>$/g, "")))
    .replace(/(?:\b[a-z]:\\|(?<![\w/])(?:~\/|\.{1,2}\/|\/(?=[\w.-]+\/)))[^\s,;!?()[\]`]+|\b(?:[\w.-]+\/)+[\w.-]+\.[a-z\d]+\b/gi,
      file => "a file path" + (/[.:]+$/.exec(file)?.[0] ?? ""))
    .replace(/(?<!\S)--(?=\s|$)/g, "")
    .replace(/(?<![\w-])--?[a-z][\w-]*(?:=(?:"[^"]*"|'[^']*'|[^\s,;]+))?/gi, "a command option")
    .replace(/(^|[\s(])\/([a-z][\w-]*)(?=\s|$|[.,!?)])/gi, "$1$2");
  return sanitizeTtsTranscript(prose);
}

function buildInteractionTtsBody(
  model: string,
  text: string,
  voice: string,
  pace: TtsPace,
  style: TtsStyle,
  verbatim = false,
) {
  const structured = usesStructuredTts(model);
  const speechText = verbatim ? sanitizeTtsTranscript(text, true) : structuredTtsTranscript(text);
  return {
    model,
    input: structured ? [{ type: "user_input", content: [{
      type: "text", text: speechText,
      annotations: [{ type: "speech_metadata", style: ttsDeliveryStyle(pace, style) }],
    }] }] : buildTtsInput(text, pace, style, verbatim),
    response_format: structured
      ? { type: "audio", mime_type: "audio/l16", sample_rate: 24_000 }
      : { type: "audio" },
    generation_config: { speech_config: [{ voice }] },
    store: false,
  };
}

export async function synthesizeSpeechWithGemini(opts: {
  apiKey?: string;
  text: string;
  model?: string;
  voice?: string;
  pace?: TtsPace;
  style?: TtsStyle;
  /** Explicit excerpts retain their chosen words and numeric values. */
  verbatim?: boolean;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  /** Test hook; production uses a short exponential retry delay. */
  retryDelayMs?: number;
} & GeminiSpeechAuth): Promise<TtsResult> {
  if ((opts.provider ?? "developer") === "vertex") {
    return synthesizeSpeechWithVertex(opts);
  }
  const apiKey = opts.apiKey?.trim() ?? "";
  if (!apiKey) return { ok: false, error: "SEAM_GEMINI_API_KEY is not set" };
  const text = opts.text.trim();
  if (!text) return { ok: false, error: "empty text" };

  const model = (opts.model ?? DEFAULT_TTS_MODEL).trim() || DEFAULT_TTS_MODEL;
  const voice = (opts.voice ?? DEFAULT_TTS_VOICE).trim() || DEFAULT_TTS_VOICE;
  const fetchFn = opts.fetchFn ?? fetch;
  const body = buildInteractionTtsBody(model, text, voice, opts.pace ?? "natural", opts.style ?? "neutral", opts.verbatim);

  const retryDelayMs = opts.retryDelayMs ?? TTS_RETRY_DELAY_MS;
  for (let attempt = 1; attempt <= TTS_MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) return { ok: false, error: "TTS cancelled" };
    const ac = new AbortController();
    const onAbort = (): void => ac.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(), TTS_TIMEOUT_MS);
    try {
      const res = await fetchFn(TTS_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const raw = await res.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        const error = `TTS HTTP ${res.status}: non-JSON body`;
        if (attempt < TTS_MAX_ATTEMPTS && res.status >= 500) {
          if (!await ttsRetryDelay(retryDelayMs, attempt, opts.signal)) {
            return { ok: false, error: "TTS cancelled" };
          }
          continue;
        }
        return { ok: false, error };
      }
      if (!res.ok) {
        const error = geminiErrorMessage(parsed) ?? `TTS HTTP ${res.status}`;
        if (attempt < TTS_MAX_ATTEMPTS && isRetryableTtsFailure(res.status, error)) {
          if (!await ttsRetryDelay(retryDelayMs, attempt, opts.signal)) {
            return { ok: false, error: "TTS cancelled" };
          }
          continue;
        }
        return { ok: false, error };
      }
      const audio = extractInteractionAudio(parsed);
      if (audio) return { ok: true, audio };
      if (attempt < TTS_MAX_ATTEMPTS) {
        if (!await ttsRetryDelay(retryDelayMs, attempt, opts.signal)) {
          return { ok: false, error: "TTS cancelled" };
        }
        continue;
      }
      return { ok: false, error: "TTS response had no audio" };
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "AbortError") {
        return { ok: false, error: opts.signal?.aborted ? "TTS cancelled" : "TTS timed out" };
      }
      if (attempt < TTS_MAX_ATTEMPTS) {
        if (!await ttsRetryDelay(retryDelayMs, attempt, opts.signal)) {
          return { ok: false, error: "TTS cancelled" };
        }
        continue;
      }
      return { ok: false, error: err instanceof Error ? err.message : "TTS failed" };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }
  return { ok: false, error: "TTS failed" };
}

/**
 * Streams Gemini Interactions `step.delta` audio into an ordered consumer.
 *
 * The consumer is awaited for every delta, so its playback high-water mark
 * provides network backpressure. A request is never retried after any decoded
 * audio has been handed to the consumer; that fence prevents duplicated speech.
 * The unary fallback is restricted to a clean, successful stream that produced
 * no audio at all.
 */
export async function streamSpeechWithGemini(opts: {
  apiKey?: string;
  text: string;
  onAudioDelta: (audio: TtsPcm) => void | Promise<void>;
  signal?: AbortSignal;
  model?: string;
  voice?: string;
  pace?: TtsPace;
  style?: TtsStyle;
  /** Explicit excerpts retain their chosen words and numeric values. */
  verbatim?: boolean;
  fetchFn?: typeof fetch;
  /** Test hook; production uses a short exponential retry delay. */
  retryDelayMs?: number;
  /** Disable only in focused protocol tests. Production keeps the safe fallback. */
  unaryFallback?: boolean;
  /** Test hook; production caps the complete provider interaction at 180s. */
  overallTimeoutMs?: number;
  /** Test hook; production aborts a provider body read after 20s without bytes. */
  idleReadTimeoutMs?: number;
} & GeminiSpeechAuth): Promise<StreamingTtsResult> {
  if ((opts.provider ?? "developer") === "vertex") {
    return streamSpeechWithVertex(opts);
  }
  const apiKey = opts.apiKey?.trim() ?? "";
  if (!apiKey) return { ok: false, error: "SEAM_GEMINI_API_KEY is not set" };
  const text = opts.text.trim();
  if (!text) return { ok: false, error: "empty text" };
  if (opts.signal?.aborted) return { ok: false, error: "TTS cancelled" };

  const model = (opts.model ?? DEFAULT_TTS_MODEL).trim() || DEFAULT_TTS_MODEL;
  const voice = (opts.voice ?? DEFAULT_TTS_VOICE).trim() || DEFAULT_TTS_VOICE;
  const fetchFn = opts.fetchFn ?? fetch;
  const retryDelayMs = opts.retryDelayMs ?? TTS_RETRY_DELAY_MS;
  const body = {
    ...buildInteractionTtsBody(model, text, voice, opts.pace ?? "natural", opts.style ?? "neutral", opts.verbatim),
    stream: true,
  };

  for (let attempt = 1; attempt <= TTS_MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) return { ok: false, error: "TTS cancelled" };
    const result = await streamTtsAttempt({
      apiKey,
      body,
      fetchFn,
      signal: opts.signal,
      onAudioDelta: opts.onAudioDelta,
      overallTimeoutMs: opts.overallTimeoutMs ?? TTS_TIMEOUT_MS,
      idleReadTimeoutMs: opts.idleReadTimeoutMs ?? TTS_STREAM_IDLE_TIMEOUT_MS,
    });
    if (result.ok) {
      if (result.audioDeltas > 0) {
        return { ok: true, streamed: true, audioDeltas: result.audioDeltas };
      }
      if (opts.unaryFallback !== false && !opts.signal?.aborted) {
        const fallback = await synthesizeSpeechWithGemini({
          apiKey,
          text,
          model,
          voice,
          pace: opts.pace,
          style: opts.style,
          verbatim: opts.verbatim,
          fetchFn,
          signal: opts.signal,
          retryDelayMs,
        });
        return fallback.ok
          ? { ok: true, streamed: false, audio: fallback.audio }
          : fallback;
      }
      return { ok: false, error: "TTS stream completed without audio" };
    }
    if (opts.signal?.aborted) {
      return { ok: false, error: "TTS cancelled" };
    }
    if (result.audioAccepted) {
      return { ok: false, error: result.error };
    }
    if (!result.retryable || attempt === TTS_MAX_ATTEMPTS) {
      return { ok: false, error: result.error };
    }
    if (!await ttsRetryDelay(retryDelayMs, attempt, opts.signal)) {
      return { ok: false, error: "TTS cancelled" };
    }
  }
  return { ok: false, error: "TTS failed" };
}

function directVertexTtsInput(transcript: string, pace: TtsPace, style: TtsStyle, verbatim = false): string {
  const pacing: Record<TtsPace, string> = {
    slow: "slow, unhurried",
    natural: "natural conversational",
    fast: "brisk",
    faster: "very fast, intelligible",
  };
  const manner = style === "neutral" ? pacing[pace] : `${pacing[pace]}, ${style}`;
  const links = !verbatim && /https?:\/\//i.test(transcript) ? "Say the link labels in place of web addresses. " : "";
  return `${links}Read the following text aloud verbatim in a ${manner} voice:\n${transcript}`;
}

function buildVertexTtsBody(
  text: string,
  voice: string,
  model: string,
  pace: TtsPace,
  style: TtsStyle,
  direct = false,
  verbatim = false,
): object {
  if (usesStructuredTts(model)) {
    const speechText = verbatim ? sanitizeTtsTranscript(text, true) : structuredTtsTranscript(text);
    return {
      contents: [{ role: "user", parts: [{
        text: speechText, speechMetadata: { style: ttsDeliveryStyle(pace, style) },
      }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        // Unary defaults to WAV; every downstream segment consumer expects raw PCM.
        responseFormat: [{ audio: { mimeType: "AUDIO_L16" } }],
        speechConfig: { languageCode: "en-US", voiceConfig: { voice } },
      },
    };
  }
  const input = direct
    ? directVertexTtsInput(sanitizeTtsTranscript(text, verbatim), pace, style, verbatim)
    : buildTtsInput(text, pace, style, verbatim);
  return {
    contents: {
      role: "user",
      parts: [{ text: input }],
    },
    generation_config: {
      response_modalities: ["AUDIO"],
      speech_config: {
        language_code: "en-US",
        voice_config: { prebuilt_voice_config: { voice_name: voice } },
      },
    },
  };
}

async function vertexTtsRequest(opts: GeminiSpeechAuth & {
  model: string;
  method: "generateContent" | "streamGenerateContent";
  sse?: boolean;
  body: object;
  fetchFn: typeof fetch;
  signal: AbortSignal;
}): Promise<Response> {
  const vertex = requireVertexConfig(opts);
  const token = await resolveSpeechAccessToken(opts.accessToken);
  return opts.fetchFn(vertexModelUrl({
    ...vertex,
    model: opts.model,
    method: opts.method,
    sse: opts.sse,
    apiVersion: usesStructuredTts(opts.model) ? "v1" : "v1beta1",
  }), {
    method: "POST",
    headers: {
      accept: opts.sse ? "text/event-stream" : "application/json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-goog-user-project": vertex.projectId,
    },
    body: JSON.stringify(opts.body),
    signal: opts.signal,
  });
}

const VERTEX_REPLY_SEGMENT_CHARS = 1000;

function splitVertexReply(transcript: string): string[] {
  const chunks: string[] = [];
  let pending = "";
  for (const { segment } of new Intl.Segmenter("en", { granularity: "sentence" }).segment(transcript)) {
    if (pending && pending.length + segment.length > VERTEX_REPLY_SEGMENT_CHARS) {
      chunks.push(pending.trim());
      pending = "";
    }
    pending = (pending + segment).trimStart();
    while (pending.length > VERTEX_REPLY_SEGMENT_CHARS) {
      const limit = VERTEX_REPLY_SEGMENT_CHARS;
      const space = pending.slice(0, limit + 1).search(/\s\S*$/u);
      const end = space > 0 ? space : limit - Number(pending.charCodeAt(limit - 1) >= 0xd800 &&
        pending.charCodeAt(limit - 1) <= 0xdbff);
      chunks.push(pending.slice(0, end).trim());
      pending = pending.slice(end).trimStart();
    }
  }
  if (pending.trim()) chunks.push(pending.trim());
  return chunks;
}

type VertexTtsOptions = Parameters<typeof synthesizeSpeechWithGemini>[0];

async function synthesizeSpeechWithVertex(opts: VertexTtsOptions): Promise<TtsResult> {
  const text = opts.text.trim();
  if (!text) return { ok: false, error: "empty text" };
  if (text.length <= VERTEX_REPLY_SEGMENT_CHARS) return synthesizeVertexReplySegment(opts, text);

  // In long replies Vertex read the director's notes and sped up the speech.
  const chunks = splitVertexReply(sanitizeTtsTranscript(text, opts.verbatim));
  if (chunks.length === 0) return { ok: false, error: "empty text" };
  const results = await Promise.all(chunks.map(chunk => synthesizeVertexReplySegment(opts, chunk, true)));
  const pcm: Uint8Array[] = [];
  for (const result of results) {
    if (!result.ok) return result;
    pcm.push(result.audio.pcm);
  }
  // The Vertex decoder returns 24 kHz mono PCM for every segment.
  return { ok: true, audio: { pcm: Buffer.concat(pcm), sampleRate: 24_000, channels: 1 } };
}

async function synthesizeVertexReplySegment(
  opts: VertexTtsOptions,
  text: string,
  direct = false,
): Promise<TtsResult> {
  const model = opts.model?.trim() || DEFAULT_TTS_MODEL;
  const voice = opts.voice?.trim() || DEFAULT_TTS_VOICE;
  const pace = opts.pace ?? "natural";
  const style = opts.style ?? "neutral";
  const directBody = () => buildVertexTtsBody(text, voice, model, pace, style, true, opts.verbatim);
  const body = buildVertexTtsBody(text, voice, model, pace, style, direct, opts.verbatim);
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), TTS_TIMEOUT_MS);
  try {
    const request = (body: object) => vertexTtsRequest({
      ...opts,
      model,
      method: "generateContent",
      body,
      fetchFn: opts.fetchFn ?? fetch,
      signal: controller.signal,
    });
    let response = await request(body);
    if (!response.ok) {
      const failure = await readTtsHttpFailure(response, {
        attempt: 1,
        requestFingerprint: ttsRequestFingerprint("vertex", model, "generateContent", body),
      });
      // Structured input is already verbatim; an already-direct legacy request also has no alternate.
      if (!failure.unqualifiedInvalidArgument || usesStructuredTts(model) || direct) {
        return { ok: false, error: failure.error };
      }
      if (controller.signal.aborted) {
        return { ok: false, error: opts.signal?.aborted ? "TTS cancelled" : "TTS timed out" };
      }

      // Vertex accepted the same transcripts with the direct read-aloud instruction.
      const retryBody = directBody();
      response = await request(retryBody);
      if (!response.ok) {
        return { ok: false, error: await interactionHttpError(response, {
          attempt: 2,
          requestFingerprint: ttsRequestFingerprint("vertex", model, "generateContent", retryBody),
        }) };
      }
    }
    const parsed = await response.json() as unknown;
    const audio = extractVertexAudio(parsed);
    return audio ? { ok: true, audio } : { ok: false, error: "TTS response had no audio" };
  } catch (err) {
    if (opts.signal?.aborted) return { ok: false, error: "TTS cancelled" };
    return { ok: false, error: controller.signal.aborted ? "TTS timed out" : safeTtsError(err) };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

async function streamSpeechWithVertex(opts: Parameters<typeof streamSpeechWithGemini>[0]): Promise<StreamingTtsResult> {
  const text = opts.text.trim();
  if (!text) return { ok: false, error: "empty text" };
  if (opts.signal?.aborted) return { ok: false, error: "TTS cancelled" };
  const model = opts.model?.trim() || DEFAULT_TTS_MODEL;
  const voice = opts.voice?.trim() || DEFAULT_TTS_VOICE;
  const body = buildVertexTtsBody(text, voice, model, opts.pace ?? "natural", opts.style ?? "neutral", false, opts.verbatim);
  const requestFingerprint = ttsRequestFingerprint("vertex", model, "streamGenerateContent", body);
  const retryDelayMs = opts.retryDelayMs ?? TTS_RETRY_DELAY_MS;
  for (let attempt = 1; attempt <= TTS_MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) return { ok: false, error: "TTS cancelled" };
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) controller.abort();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, opts.overallTimeoutMs ?? TTS_TIMEOUT_MS);
    let accepted = false;
    try {
      const response = await vertexTtsRequest({
        ...opts,
        model,
        method: "streamGenerateContent",
        sse: true,
        body,
        fetchFn: opts.fetchFn ?? fetch,
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = await interactionHttpError(response, { attempt, requestFingerprint });
        if (attempt < TTS_MAX_ATTEMPTS && isRetryableTtsFailure(response.status, error)) {
          if (!await ttsRetryDelay(retryDelayMs, attempt, opts.signal)) return { ok: false, error: "TTS cancelled" };
          continue;
        }
        return { ok: false, error };
      }
      if (!response.body) throw new Error("TTS stream response had no body");
      const count = await consumeVertexAudioSse(response.body, async (audio) => {
        if (controller.signal.aborted) throw abortError("TTS provider request aborted");
        accepted = true;
        await waitForConsumerOrAbort(opts.onAudioDelta(audio), controller.signal);
      }, {
        idleReadTimeoutMs: opts.idleReadTimeoutMs ?? TTS_STREAM_IDLE_TIMEOUT_MS,
        abort: () => controller.abort(),
      });
      if (count > 0) return { ok: true, streamed: true, audioDeltas: count };
      if (opts.unaryFallback !== false) {
        const fallback = await synthesizeSpeechWithVertex(opts);
        return fallback.ok ? { ok: true, streamed: false, audio: fallback.audio } : fallback;
      }
      return { ok: false, error: "TTS stream completed without audio" };
    } catch (err) {
      if (opts.signal?.aborted) return { ok: false, error: "TTS cancelled" };
      const error = err instanceof TtsIdleReadTimeoutError
        ? "TTS stream idle read timed out"
        : timedOut ? "TTS timed out" : safeTtsError(err);
      if (accepted || err instanceof TtsProtocolError || attempt === TTS_MAX_ATTEMPTS) return { ok: false, error };
      if (!await ttsRetryDelay(retryDelayMs, attempt, opts.signal)) return { ok: false, error: "TTS cancelled" };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }
  return { ok: false, error: "TTS failed" };
}

async function consumeVertexAudioSse(
  body: ReadableStream<Uint8Array>,
  onAudioDelta: (audio: TtsPcm) => Promise<void>,
  watchdog: { idleReadTimeoutMs: number; abort: () => void }
): Promise<number> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let dataLines: string[] = [];
  let audioDeltas = 0;
  let finished = false;
  const dispatch = async (): Promise<void> => {
    if (!dataLines.length) return;
    const data = dataLines.join("\n");
    dataLines = [];
    if (data === "[DONE]") return;
    let parsed: unknown;
    try { parsed = JSON.parse(data) as unknown; }
    catch { throw new TtsProtocolError("TTS stream contained malformed JSON"); }
    const error = geminiErrorMessage(parsed);
    if (error) throw new TtsProtocolError(error);
    const deltas = extractVertexAudioParts(parsed);
    for (const audio of deltas) {
      audioDeltas++;
      await onAudioDelta(audio);
    }
    const candidates = (parsed as { candidates?: unknown })?.candidates;
    if (Array.isArray(candidates)) {
      for (const candidate of candidates) {
        const reason = (candidate as { finishReason?: unknown; finish_reason?: unknown }).finishReason ??
          (candidate as { finish_reason?: unknown }).finish_reason;
        if (typeof reason === "string") {
          if (reason !== "STOP") throw new TtsProtocolError(`TTS stream ended with ${reason}`);
          finished = true;
        }
      }
    }
  };
  try {
    while (true) {
      const { value, done } = await readWithIdleWatchdog(reader, watchdog.idleReadTimeoutMs, watchdog.abort);
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      if (buffered.length > TTS_MAX_SSE_EVENT_CHARS) throw new TtsProtocolError("TTS stream event exceeded size limit");
      let index: number;
      while ((index = buffered.indexOf("\n")) >= 0) {
        let line = buffered.slice(0, index);
        buffered = buffered.slice(index + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line) { await dispatch(); continue; }
        if (line.startsWith(":")) continue;
        if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    buffered += decoder.decode();
    if (buffered.startsWith("data:")) dataLines.push(buffered.slice(5).replace(/^ /, ""));
    await dispatch();
  } finally {
    reader.releaseLock();
  }
  if (!finished) throw new TtsProtocolError("TTS stream ended before STOP");
  return audioDeltas;
}

function extractVertexAudioParts(parsed: unknown): TtsPcm[] {
  if (!parsed || typeof parsed !== "object") return [];
  const candidates = (parsed as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates)) return [];
  const out: TtsPcm[] = [];
  for (const candidate of candidates) {
    const parts = (candidate as { content?: { parts?: unknown } }).content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const inline = (part as { inlineData?: { data?: unknown; mimeType?: unknown }; inline_data?: { data?: unknown; mime_type?: unknown } }).inlineData ??
        (part as { inline_data?: { data?: unknown; mime_type?: unknown } }).inline_data;
      if (!inline || typeof inline.data !== "string") continue;
      const mime = (inline as { mimeType?: unknown }).mimeType ??
        (inline as { mime_type?: unknown }).mime_type;
      if (typeof mime !== "string") {
        throw new TtsProtocolError("TTS stream returned unsupported audio format");
      }
      const format = parseStableL16Mime(mime);
      if (!format || (format.sampleRate ?? 24_000) !== 24_000 || (format.channels ?? 1) !== 1) {
        throw new TtsProtocolError("TTS stream returned unsupported audio format");
      }
      const pcm = decodeCanonicalBase64(inline.data);
      if (pcm.byteLength % 2) throw new TtsProtocolError("TTS stream ended with a partial PCM sample");
      out.push({ pcm, sampleRate: 24_000, channels: 1 });
    }
  }
  return out;
}

function extractVertexAudio(parsed: unknown): TtsPcm | null {
  const parts = extractVertexAudioParts(parsed);
  if (!parts.length) return null;
  return {
    pcm: Buffer.concat(parts.map((part) => Buffer.from(part.pcm))),
    sampleRate: 24_000,
    channels: 1,
  };
}

type StreamAttemptResult =
  | { ok: true; audioDeltas: number }
  | { ok: false; error: string; retryable: boolean; audioAccepted: boolean };

async function streamTtsAttempt(opts: {
  apiKey: string;
  body: object;
  fetchFn: typeof fetch;
  signal?: AbortSignal;
  onAudioDelta: (audio: TtsPcm) => void | Promise<void>;
  overallTimeoutMs: number;
  idleReadTimeoutMs: number;
}): Promise<StreamAttemptResult> {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  // addEventListener does not replay an abort that happened before registration.
  if (opts.signal?.aborted) controller.abort();
  let overallTimedOut = false;
  const timer = setTimeout(() => {
    overallTimedOut = true;
    controller.abort();
  }, opts.overallTimeoutMs);
  let audioAccepted = false;
  try {
    const response = await opts.fetchFn(TTS_URL, {
      method: "POST",
      headers: {
        accept: "text/event-stream",
        "api-revision": "2026-05-20",
        "content-type": "application/json",
        "x-goog-api-key": opts.apiKey,
      },
      body: JSON.stringify(opts.body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = await interactionHttpError(response);
      return {
        ok: false,
        error,
        retryable: isRetryableTtsFailure(response.status, error),
        audioAccepted: false,
      };
    }
    if (!response.body) {
      return {
        ok: false,
        error: "TTS stream response had no body",
        retryable: true,
        audioAccepted: false,
      };
    }
    const consumed = await consumeInteractionAudioSse(response.body, async (audio) => {
      if (controller.signal.aborted) {
        throw abortError("TTS provider request aborted");
      }
      // Fence retries before invoking an external consumer: it may enqueue and
      // then fail while applying backpressure, which is still accepted audio.
      audioAccepted = true;
      await waitForConsumerOrAbort(opts.onAudioDelta(audio), controller.signal);
    }, {
      idleReadTimeoutMs: opts.idleReadTimeoutMs,
      abort: () => controller.abort(),
    });
    return { ok: true, audioDeltas: consumed };
  } catch (error) {
    const cancelled = Boolean(opts.signal?.aborted);
    return {
      ok: false,
      error: cancelled
        ? "TTS cancelled"
        : error instanceof TtsIdleReadTimeoutError
          ? "TTS stream idle read timed out"
          : overallTimedOut
          ? "TTS timed out"
          : safeTtsError(error),
      retryable: !audioAccepted && !cancelled && !(error instanceof TtsProtocolError),
      audioAccepted,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

async function waitForConsumerOrAbort(
  value: void | Promise<void>,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) throw abortError("TTS provider request aborted");
  const consumer = Promise.resolve(value);
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(abortError("TTS provider request aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void consumer.then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function abortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

class TtsProtocolError extends Error {
  override readonly name = "TtsProtocolError";
}

class TtsIdleReadTimeoutError extends Error {
  override readonly name = "TtsIdleReadTimeoutError";
  constructor() {
    super("TTS stream idle read timed out");
  }
}

async function consumeInteractionAudioSse(
  body: ReadableStream<Uint8Array>,
  onAudioDelta: (audio: TtsPcm) => Promise<void>,
  watchdog: { idleReadTimeoutMs: number; abort: () => void }
): Promise<number> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let dataLines: string[] = [];
  let eventName = "";
  let completed = false;
  let doneMarker = false;
  let audioDeltas = 0;
  let pcmTail = Buffer.alloc(0);
  let audioFormat: { sampleRate: number; channels: number } | undefined;
  let reachedEof = false;

  const acceptAudio = async (delta: unknown): Promise<void> => {
    const parsed = parseAudioDelta(delta, audioFormat);
    if (!parsed) return;
    if (
      audioFormat &&
      (audioFormat.sampleRate !== parsed.sampleRate || audioFormat.channels !== parsed.channels)
    ) {
      throw new TtsProtocolError("TTS stream changed audio format mid-response");
    }
    audioFormat ??= { sampleRate: parsed.sampleRate, channels: parsed.channels };
    const combined = pcmTail.byteLength
      ? Buffer.concat([pcmTail, Buffer.from(parsed.pcm)])
      : Buffer.from(parsed.pcm);
    const completeBytes = combined.byteLength - (combined.byteLength % 2);
    pcmTail = completeBytes === combined.byteLength
      ? Buffer.alloc(0)
      : Buffer.from(combined.subarray(completeBytes));
    if (completeBytes === 0) return;
    audioDeltas += 1;
    await onAudioDelta({
      pcm: new Uint8Array(combined.subarray(0, completeBytes)),
      sampleRate: parsed.sampleRate,
      channels: parsed.channels,
    });
  };

  const dispatchEvent = async (): Promise<void> => {
    if (dataLines.length === 0) {
      eventName = "";
      return;
    }
    const data = dataLines.join("\n");
    dataLines = [];
    const declaredEvent = eventName;
    eventName = "";
    if (data === "[DONE]") {
      doneMarker = true;
      return;
    }
    if (doneMarker) {
      throw new TtsProtocolError("TTS stream contained data after [DONE]");
    }
    if (completed) {
      throw new TtsProtocolError("TTS stream contained data after completion");
    }
    if (declaredEvent && !isKnownInteractionEvent(declaredEvent)) return;
    let event: unknown;
    try {
      event = JSON.parse(data) as unknown;
    } catch {
      throw new TtsProtocolError("TTS stream contained malformed JSON");
    }
    if (!event || typeof event !== "object") {
      throw new TtsProtocolError("TTS stream contained a malformed event");
    }
    const record = event as {
      event_type?: unknown;
      delta?: unknown;
      interaction?: { status?: unknown };
      message?: unknown;
      error?: { message?: unknown };
    };
    const eventType = typeof record.event_type === "string"
      ? record.event_type
      : declaredEvent;
    if (!isKnownInteractionEvent(eventType)) return;
    if (
      eventType === "error" ||
      eventType === "interaction.failed" ||
      eventType === "interaction.cancelled"
    ) {
      const detail = typeof record.message === "string"
        ? record.message
        : typeof record.error?.message === "string"
          ? record.error.message
          : "TTS stream reported an error";
      throw new TtsProtocolError(safeTtsError(detail));
    }
    if (eventType === "step.delta") await acceptAudio(record.delta);
    if (eventType === "interaction.completed") {
      if (record.interaction?.status !== "completed") {
        throw new TtsProtocolError("TTS stream completed with a non-completed status");
      }
      completed = true;
    }
  };

  const acceptLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      await dispatchEvent();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    if (field === "data") dataLines.push(value);
    const eventChars = dataLines.reduce((sum, part) => sum + part.length, 0);
    if (eventChars > TTS_MAX_SSE_EVENT_CHARS) {
      throw new TtsProtocolError("TTS stream event exceeded the buffer limit");
    }
  };

  try {
    stream: while (true) {
      const { value, done } = await readWithIdleWatchdog(
        reader,
        watchdog.idleReadTimeoutMs,
        watchdog.abort
      );
      if (done) {
        reachedEof = true;
        break;
      }
      buffered += decoder.decode(value, { stream: true });
      if (buffered.length > TTS_MAX_SSE_EVENT_CHARS) {
        throw new TtsProtocolError("TTS stream line exceeded the buffer limit");
      }
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        await acceptLine(line);
        // `[DONE]` is the protocol terminator. Do not wait for the HTTP peer to
        // close a keep-alive connection after the terminal SSE record.
        if (doneMarker) break stream;
      }
    }
    if (!doneMarker) {
      buffered += decoder.decode();
      if (buffered) await acceptLine(buffered);
      await dispatchEvent();
    }
  } finally {
    if (!reachedEof) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (pcmTail.byteLength > 0) {
    throw new TtsProtocolError("TTS stream ended with a partial PCM sample");
  }
  if (!completed) throw new TtsProtocolError("TTS stream ended before completion");
  if (!doneMarker) throw new TtsProtocolError("TTS stream ended before [DONE]");
  return audioDeltas;
}

async function readWithIdleWatchdog(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  abort: () => void
): Promise<{ value: Uint8Array | undefined; done: boolean }> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return reader.read();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      abort();
      reject(new TtsIdleReadTimeoutError());
    }, timeoutMs);
    void reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function parseAudioDelta(
  delta: unknown,
  inheritedFormat?: { sampleRate: number; channels: number }
): TtsPcm | null {
  if (!delta || typeof delta !== "object") return null;
  const record = delta as {
    type?: unknown;
    data?: unknown;
    sample_rate?: unknown;
    channels?: unknown;
    mime_type?: unknown;
    uri?: unknown;
    url?: unknown;
    file_uri?: unknown;
  };
  if (record.type !== "audio") return null;
  if (record.uri != null || record.url != null || record.file_uri != null) {
    throw new TtsProtocolError("TTS stream returned referenced audio instead of inline PCM");
  }
  let fromMime: { sampleRate?: number; channels?: number } | undefined;
  if ("mime_type" in record) {
    if (typeof record.mime_type !== "string") {
      throw new TtsProtocolError("TTS stream contained invalid audio metadata");
    }
    fromMime = parseStableL16Mime(record.mime_type) ?? undefined;
    if (!fromMime) {
      throw new TtsProtocolError("TTS stream returned unsupported audio encoding");
    }
  }
  if (typeof record.data !== "string" || !isStrictBase64(record.data)) {
    throw new TtsProtocolError("TTS stream contained malformed audio data");
  }
  const pcm = Buffer.from(record.data, "base64");
  if (pcm.byteLength === 0) throw new TtsProtocolError("TTS stream contained empty audio data");
  const fieldRate = optionalPositiveAudioInteger(record, "sample_rate");
  const fieldChannels = optionalPositiveAudioInteger(record, "channels");
  if (
    (fieldRate !== undefined && fromMime?.sampleRate !== undefined && fieldRate !== fromMime.sampleRate) ||
    (fieldChannels !== undefined && fromMime?.channels !== undefined && fieldChannels !== fromMime.channels)
  ) {
    throw new TtsProtocolError("TTS stream returned conflicting audio metadata");
  }
  // AudioDelta format fields are optional. The request pins inline L16 at
  // 24 kHz, and Gemini TTS is mono; explicit fields still must agree with that
  // contract and with every earlier delta.
  const sampleRate = fieldRate ?? fromMime?.sampleRate ?? inheritedFormat?.sampleRate ?? 24_000;
  const channels = fieldChannels ?? fromMime?.channels ?? inheritedFormat?.channels ?? 1;
  if (sampleRate !== 24_000 || channels !== 1) {
    throw new TtsProtocolError("TTS stream returned unsupported PCM format");
  }
  return { pcm, sampleRate, channels };
}

function optionalPositiveAudioInteger(
  record: Record<string, unknown>,
  key: string
): number | undefined {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new TtsProtocolError("TTS stream contained invalid audio metadata");
  }
  return value;
}

function parseStableL16Mime(
  mime: string
): { sampleRate?: number; channels?: number } | null {
  const parts = mime.split(";");
  if (parts.shift()?.trim().toLowerCase() !== "audio/l16") return null;
  const parsed: { sampleRate?: number; channels?: number } = {};
  for (const rawPart of parts) {
    const match = /^\s*([a-z][a-z0-9_-]*)\s*=\s*(\d+)\s*$/i.exec(rawPart);
    if (!match) throw new TtsProtocolError("TTS stream contained invalid audio metadata");
    const value = Number(match[2]);
    const key = match[1]!.toLowerCase();
    if (key !== "rate" && key !== "channels") {
      throw new TtsProtocolError("TTS stream contained unsupported audio metadata");
    }
    const property = key === "rate" ? "sampleRate" : "channels";
    const existing = parsed[property];
    if (existing !== undefined && existing !== value) {
      throw new TtsProtocolError("TTS stream returned conflicting audio metadata");
    }
    parsed[property] = value;
  }
  return parsed;
}

function isStrictBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  // The canonical round trip rejects invalid encodings without regex stack growth on long audio.
  return Buffer.from(value, "base64").toString("base64") === value;
}

function decodeCanonicalBase64(value: string): Uint8Array {
  if (!isStrictBase64(value)) {
    throw new TtsProtocolError("TTS stream contained invalid base64 audio");
  }
  const decoded = Buffer.from(value, "base64");
  if (!decoded.byteLength) throw new TtsProtocolError("TTS stream contained empty audio");
  return decoded;
}

function isKnownInteractionEvent(value: string): boolean {
  return value === "step.start" || value === "step.delta" ||
    value === "interaction.completed" || value === "interaction.failed" ||
    value === "interaction.cancelled" || value === "error";
}

type TtsHttpErrorContext = {
  attempt?: number;
  requestFingerprint?: string;
};

function ttsRequestFingerprint(
  provider: "vertex" | "developer",
  model: string,
  method: string,
  body: unknown
): string {
  return createHash("sha256")
    .update(JSON.stringify({ provider, model, method, body }))
    .digest("hex")
    .slice(0, 12);
}

async function interactionHttpError(
  response: Response,
  context: TtsHttpErrorContext = {}
): Promise<string> {
  return (await readTtsHttpFailure(response, context)).error;
}

async function readTtsHttpFailure(
  response: Response,
  context: TtsHttpErrorContext
): Promise<{ error: string; unqualifiedInvalidArgument: boolean }> {
  const raw = await readResponsePrefix(response, TTS_MAX_ERROR_BODY_BYTES);
  let parsed: unknown;
  let base: string;
  try {
    parsed = JSON.parse(raw) as unknown;
    base = geminiErrorMessage(parsed) ?? `TTS HTTP ${response.status}`;
  } catch {
    base = `TTS HTTP ${response.status}: non-JSON body`;
  }
  const details = (parsed as { error?: { code?: unknown; status?: unknown; details?: unknown } } | null)?.error;
  const unqualifiedInvalidArgument = response.status === 400
    && details?.code === 400
    && details.status === "INVALID_ARGUMENT"
    && base === "Request contains an invalid argument."
    && (details.details == null || (Array.isArray(details.details) && details.details.length === 0));
  return { error: appendTtsHttpDiagnostics(base, response, parsed, context), unqualifiedInvalidArgument };
}

function appendTtsHttpDiagnostics(
  base: string,
  response: Response,
  parsed: unknown,
  context: TtsHttpErrorContext
): string {
  const fields = [`http=${response.status}`];
  const error = parsed && typeof parsed === "object"
    ? (parsed as { error?: unknown }).error
    : undefined;
  if (error && typeof error === "object") {
    const structured = error as { code?: unknown; status?: unknown; details?: unknown };
    if (typeof structured.code === "number" && Number.isFinite(structured.code)) {
      fields.push(`code=${structured.code}`);
    }
    const status = safeDiagnosticToken(structured.status);
    if (status) fields.push(`status=${status}`);
    if (Array.isArray(structured.details)) {
      const reasons = structured.details
        .map((detail) => detail && typeof detail === "object"
          ? safeDiagnosticToken((detail as { reason?: unknown }).reason)
          : undefined)
        .filter((reason): reason is string => Boolean(reason))
        .slice(0, 3);
      if (reasons.length) fields.push(`reason=${reasons.join(",")}`);
    }
  }
  const requestId = ["x-request-id", "x-goog-request-id", "x-guploader-uploadid"]
    .map((name) => safeDiagnosticToken(response.headers.get(name)))
    .find((value): value is string => Boolean(value));
  if (requestId) fields.push(`request=${requestId}`);
  if (context.attempt !== undefined) fields.push(`attempt=${context.attempt}`);
  if (context.requestFingerprint) fields.push(`fingerprint=${context.requestFingerprint}`);
  return `${base} [${fields.join("; ")}]`.slice(0, 500);
}

function safeDiagnosticToken(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.trim().replace(/[^A-Za-z0-9._:/-]/g, "_").slice(0, 100);
}

async function readResponsePrefix(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total <= maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.byteLength;
      if (chunk.byteLength < value.byteLength) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

function safeTtsError(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  const sanitized = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return (sanitized || "TTS failed").slice(0, 500);
}

export function isRetryableTtsFailure(status: number, error: string): boolean {
  if (status === 429 || status >= 500) return true;
  // Observed from Gemini 3.1 Flash TTS on an otherwise valid request; replaying
  // the exact payload succeeds. Keep this deliberately narrow so detailed 400s
  // and policy/validation failures remain fail-fast.
  if (status !== 400) return false;
  const detail = error.trim();
  return /^Request contains an invalid argument\.?(?:\s+\[|$)/i.test(detail) ||
    /^TTS HTTP 400: non-JSON body(?:\s+\[|$)/.test(detail);
}

async function ttsRetryDelay(
  baseMs: number,
  attempt: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false;
  const delayMs = Math.max(0, baseMs) * attempt;
  if (delayMs === 0) return !signal?.aborted;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function extractInteractionAudio(parsed: unknown): TtsPcm | null {
  if (!parsed || typeof parsed !== "object") return null;
  const steps = (parsed as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return null;
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const content = (step as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const rec = part as {
        type?: unknown;
        data?: unknown;
        sample_rate?: unknown;
        channels?: unknown;
        mime_type?: unknown;
      };
      if (rec.type !== "audio" || typeof rec.data !== "string" || !rec.data) continue;
      let pcm: Uint8Array;
      try {
        pcm = Buffer.from(rec.data, "base64");
      } catch {
        continue;
      }
      if (pcm.byteLength === 0) continue;
      const fromMime = parseL16Mime(typeof rec.mime_type === "string" ? rec.mime_type : "");
      const sampleRate =
        (typeof rec.sample_rate === "number" && rec.sample_rate > 0
          ? rec.sample_rate
          : fromMime.sampleRate) || 24_000;
      const channels =
        (typeof rec.channels === "number" && rec.channels > 0
          ? rec.channels
          : fromMime.channels) || 1;
      return { pcm, sampleRate, channels };
    }
  }
  return null;
}

function parseL16Mime(mime: string): { sampleRate?: number; channels?: number } {
  const rate = /rate=(\d+)/i.exec(mime);
  const ch = /channels=(\d+)/i.exec(mime);
  return {
    ...(rate ? { sampleRate: Number(rate[1]) } : {}),
    ...(ch ? { channels: Number(ch[1]) } : {}),
  };
}

function geminiErrorMessage(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== "object") return undefined;
  const err = (parsed as { error?: { message?: unknown } }).error;
  return typeof err?.message === "string" && err.message.trim() ? err.message.trim() : undefined;
}
