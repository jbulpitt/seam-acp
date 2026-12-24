// Repeated long chunks are a stronger loop signal than short tokens.
const REPEATS_SHORT = 12; // for chunks <= 40 chars
const REPEATS_LONG = 4; // for longer chunks
const SHORT_MAX = 40;
// Blank chunks bypass the trimmed-text repeat counter; they are counted apart.
const BLANK_RUN = 30;

export interface RunawayOutput {
  /** What to tell the thread. */
  notice: string;
  detail: { reason: string; chunkLen: number; chunkPreview?: string; repeats: number; whitespaceRun: number };
}

/** Spots an agent stuck emitting the same chunk, or blank ones, over and over. */
export class RunawayOutputGuard {
  private chunk: string | null = null;
  private count = 0;
  private blanks = 0;
  private tripped = false;

  /** Answers once, on the chunk that trips it. */
  feed(text: string): RunawayOutput | undefined {
    if (this.tripped) return;
    const trimmed = text.trim();
    if (trimmed) {
      this.blanks = 0;
      if (trimmed === this.chunk) this.count += 1;
      else {
        this.chunk = trimmed;
        this.count = 1;
      }
    } else this.blanks += 1;
    const chunk = this.chunk;
    const blank = this.blanks >= BLANK_RUN;
    if (!blank && !(chunk !== null && this.count >= (chunk.length <= SHORT_MAX ? REPEATS_SHORT : REPEATS_LONG))) return;
    this.tripped = true;
    const preview = (chunk ?? "").length > 80 ? `${chunk!.slice(0, 77)}...` : chunk ?? "";
    return {
      notice: blank
        ? "⚠️ Agent got stuck emitting blank output — turn cancelled. Try rephrasing."
        : `⚠️ Agent got stuck repeating the same output (\`${preview}\`) — turn cancelled. Try rephrasing.`,
      detail: { reason: blank ? "whitespace" : "repeated chunk", chunkLen: chunk?.length ?? 0,
        chunkPreview: chunk?.slice(0, 80), repeats: this.count, whitespaceRun: this.blanks },
    };
  }
}
