import { createHash } from "node:crypto";
import type { TurnAttempt, TurnAttemptStore, ReplyAudio } from "../dispatch/attempt-store.js";
import { speechSegments, type SpeechInput } from "./speech-input.js";
import { REPLY_AUDIO_MAX_BYTES, TTS_MAX_CHARS, type SpokenOgg } from "./voice-replies.js";

export interface ReplyAudioReceipt {
  prepared: true;
  delivered: boolean;
  turnId: string;
  filename: string;
  bytes: number;
}

export class ExplicitReplyAudio {
  private readonly inFlight = new Map<string, Promise<ReplyAudioReceipt>>();
  constructor(private readonly store: TurnAttemptStore,
    private readonly synthesize: (threadId: string, input: SpeechInput) => Promise<SpokenOgg>) {}

  async prepare(attempt: TurnAttempt, input: SpeechInput, presetKey = attempt.spec.target): Promise<ReplyAudioReceipt> {
    const parts = speechSegments(input);
    const chars = parts.reduce((sum, part) => sum + ("text" in part ? part.text.length : 0), 0);
    if (chars > TTS_MAX_CHARS) throw new Error(`Speech exceeds the ${TTS_MAX_CHARS} character limit; shorten the excerpt. It was not clipped.`);
    const requestKey = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const current = this.store.get(attempt.id);
    if (!current || !["active", "suspended"].includes(current.state) || !current.acpSessionId) throw new Error("The requesting turn is no longer active; no speech was prepared.");
    const existing = current.replyAudio;
    if (existing) {
      if (existing.requestKey !== requestKey) throw new Error("This turn already requested a speech clip. Use one text or SSML passage per turn; repeating the same request reuses its receipt.");
      const running = this.inFlight.get(attempt.id);
      if (running) return running;
      if (existing.state === "failed") throw new Error(existing.error);
      if (existing.state === "preparing") throw new Error("Speech preparation was interrupted before its audio was saved; provider acceptance is unknown. It will not be synthesized again.");
      return receipt(attempt.id, existing);
    }
    const state: ReplyAudio = { requestKey, acpSessionId: current.acpSessionId, state: "preparing" };
    if (!this.store.recordReplyAudio(attempt, state)) throw new Error("The requesting turn changed before speech preparation; no synthesis started.");
    const job = (async () => {
      try {
        const result = await this.synthesize(presetKey, input);
        if (!result.ok) throw new Error(result.error);
        if (result.ogg.byteLength > REPLY_AUDIO_MAX_BYTES) throw new Error("Prepared speech exceeds Discord's 25 MiB request-size ceiling; shorten the excerpt.");
        const ready: ReplyAudio = { ...state, state: "prepared", file: { filename: `speech-${createHash("sha256").update(attempt.id).digest("hex").slice(0, 20)}.ogg`,
          mimeType: result.mimeType, dataBase64: Buffer.from(result.ogg).toString("base64") } };
        if (!this.store.recordReplyAudio(attempt, ready)) throw new Error("The requesting turn was cancelled or replaced; its prepared speech was discarded.");
        return receipt(attempt.id, ready);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.store.recordReplyAudio(attempt, { ...state, state: "failed", error });
        throw err;
      }
    })().finally(() => this.inFlight.delete(attempt.id));
    this.inFlight.set(attempt.id, job);
    return job;
  }
}

function receipt(turnId: string, audio: ReplyAudio): ReplyAudioReceipt {
  if (!audio.file) throw new Error("Prepared speech receipt has no audio bytes.");
  return { prepared: true, delivered: audio.state === "delivered", turnId,
    filename: audio.file.filename, bytes: Buffer.from(audio.file.dataBase64, "base64").byteLength };
}
