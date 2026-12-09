/**
 * Decide whether a finished turn should get a spoken Discord attachment.
 * Default off: only threads with `tts: true` speak.
 */
import { synthesizeSpeechWithGemini, type TtsPace, type TtsStyle } from "./gemini-tts.js";
import type { GeminiSpeechAuth } from "./google-speech-provider.js";
import { encodePcmToOggOpus } from "./pcm-to-opus.js";
import { speechSegments, type SpeechInput } from "./speech-input.js";

export const TTS_MAX_CHARS = 4000;
export const REPLY_AUDIO_MAX_BYTES = 25 * 1024 * 1024;

/** Keep a speakable prefix when the full reply exceeds {@link TTS_MAX_CHARS}. */
export function clipSpokenText(text: string, max = TTS_MAX_CHARS): { text: string; clipped: boolean } {
  const t = text.trim();
  if (t.length <= max) return { text: t, clipped: false };
  const slice = t.slice(0, max);
  const cut = Math.max(
    slice.lastIndexOf("\n"),
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? ")
  );
  const out = (cut >= max * 0.5 ? slice.slice(0, cut + 1) : slice).trim();
  return { text: out, clipped: true };
}

export type SpeakSkipReason =
  | "disabled"
  | "no-key"
  | "empty"
  | "too-long"
  | "had-audio"
  | "not-ok";

export type SpeakDecision =
  | { speak: true; text: string }
  | { speak: false; reason: SpeakSkipReason };

export function shouldSpeakReply(opts: {
  enabled: boolean;
  apiKey: string;
  provider?: "developer" | "vertex";
  prose: string;
  alreadyHadAudio: boolean;
  turnOk: boolean;
}): SpeakDecision {
  if (!opts.enabled) return { speak: false, reason: "disabled" };
  if (!opts.turnOk) return { speak: false, reason: "not-ok" };
  if (opts.alreadyHadAudio) return { speak: false, reason: "had-audio" };
  if ((opts.provider ?? "developer") === "developer" && !opts.apiKey.trim()) {
    return { speak: false, reason: "no-key" };
  }
  const text = opts.prose.trim();
  if (!text) return { speak: false, reason: "empty" };
  if (text.length > TTS_MAX_CHARS) return { speak: false, reason: "too-long" };
  return { speak: true, text };
}

/**
 * Prefer prose after the last tool call (the curated summary). Fall back to
 * the full visible turn when there were no tools, or tools produced no follow-up.
 */
export function selectSpokenProse(opts: {
  all: string;
  afterLastTool: string;
  sawTool: boolean;
}): string {
  const after = opts.afterLastTool.trim();
  if (opts.sawTool && after) return after;
  return opts.all.trim();
}

export type SpokenOgg =
  | {
      ok: true;
      ogg: Uint8Array;
      filename: string;
      mimeType: string;
      voiceMessage: { durationSeconds: number; waveform: string };
    }
  | { ok: false; error: string };

/**
 * Discord voice-message metadata from signed 16-bit little-endian PCM.
 * The waveform is a compact peak envelope (at most 256 one-byte points).
 */
export function voiceMessageMetadataFromPcm(
  pcm: Uint8Array,
  sampleRate: number,
  channels: number
): { durationSeconds: number; waveform: string } {
  const bytesPerFrame = channels * 2;
  const frames = Math.floor(pcm.byteLength / bytesPerFrame);
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || channels <= 0 || frames <= 0) {
    throw new Error("invalid PCM for voice-message metadata");
  }

  const durationSeconds = frames / sampleRate;
  const pointCount = Math.min(256, frames, Math.max(1, Math.ceil(durationSeconds * 10)));
  const samples = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const peaks = new Uint16Array(pointCount);
  let maxPeak = 0;

  for (let point = 0; point < pointCount; point += 1) {
    const startFrame = Math.floor((point * frames) / pointCount);
    const endFrame = Math.max(startFrame + 1, Math.floor(((point + 1) * frames) / pointCount));
    let peak = 0;
    for (let frame = startFrame; frame < endFrame; frame += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        const offset = (frame * channels + channel) * 2;
        peak = Math.max(peak, Math.abs(samples.readInt16LE(offset)));
      }
    }
    peaks[point] = peak;
    maxPeak = Math.max(maxPeak, peak);
  }

  const envelope = Buffer.alloc(pointCount);
  if (maxPeak > 0) {
    for (let i = 0; i < pointCount; i += 1) {
      envelope[i] = Math.round((peaks[i]! / maxPeak) * 255);
    }
  }
  return { durationSeconds, waveform: envelope.toString("base64") };
}

export async function speakReplyToOgg(opts: {
  text?: string;
  ssml?: string;
  verbatim?: boolean;
  signal?: AbortSignal;
  model?: string;
  voice?: string;
  pace?: TtsPace;
  style?: TtsStyle;
  fetchFn?: typeof fetch;
  ffmpegPath?: string;
} & GeminiSpeechAuth): Promise<SpokenOgg> {
  let segments;
  try { segments = speechSegments(opts as SpeechInput); }
  catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
  const chars = segments.reduce((count, part) => count + ("text" in part ? part.text.length : 0), 0);
  if ((opts.verbatim || opts.ssml !== undefined) && chars > TTS_MAX_CHARS) {
    return { ok: false, error: `Speech exceeds the ${TTS_MAX_CHARS} character limit; shorten the excerpt. It was not clipped.` };
  }
  const pcm: Array<Uint8Array | { silenceMs: number }> = [];
  let format: { sampleRate: number; channels: number } | undefined;
  for (const segment of segments) {
    if ("silenceMs" in segment) { pcm.push(segment); continue; }
    const tts = await synthesizeSpeechWithGemini({
    provider: opts.provider,
    apiKey: opts.apiKey,
    vertexProjectId: opts.vertexProjectId,
    vertexLocation: opts.vertexLocation,
    accessToken: opts.accessToken,
    text: segment.text,
    ...(opts.verbatim || opts.ssml !== undefined ? { verbatim: true } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.voice ? { voice: opts.voice } : {}),
    ...(opts.pace ? { pace: opts.pace } : {}),
    ...(opts.style ? { style: opts.style } : {}),
    ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
    });
    if (!tts.ok) return tts;
    if (format && (format.sampleRate !== tts.audio.sampleRate || format.channels !== tts.audio.channels)) {
      return { ok: false, error: "TTS segments returned incompatible PCM sample rates or channel counts." };
    }
    format = { sampleRate: tts.audio.sampleRate, channels: tts.audio.channels };
    pcm.push(tts.audio.pcm);
  }
  if (!format) return { ok: false, error: "empty speech" };
  const sizes = pcm.map(part => "silenceMs" in part
    ? Math.round(part.silenceMs * format!.sampleRate / 1000) * format!.channels * 2 : part.byteLength);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (!Number.isSafeInteger(total) || ((opts.verbatim || opts.ssml !== undefined) && total > REPLY_AUDIO_MAX_BYTES)) {
    return { ok: false, error: "Speech PCM preparation exceeds 25 MiB; shorten the passage or pauses." };
  }
  const audio = Buffer.concat(pcm.map((part, i) => "silenceMs" in part ? Buffer.alloc(sizes[i]!) : part));
  const voiceMessage = voiceMessageMetadataFromPcm(
    audio, format.sampleRate, format.channels
  );
  const ogg = await encodePcmToOggOpus({
    pcm: audio,
    sampleRate: format.sampleRate,
    channels: format.channels,
    ...(opts.ffmpegPath ? { ffmpegPath: opts.ffmpegPath } : {}),
  });
  if (!ogg.ok) return ogg;
  return {
    ok: true,
    ogg: ogg.ogg,
    filename: "reply.ogg",
    mimeType: "audio/ogg",
    voiceMessage,
  };
}
