/**
 * Progressive, message-per-flush renderer for streamed agent text.
 *
 * This is a faithful, reusable extraction of the OUTPUT streaming pipeline the
 * user-turn path runs inline in `handleIncomingMessageInner` — the machinery
 * that makes a normal turn read naturally: incremental REAL messages posted at
 * clean paragraph / fence boundaries, with linebreaks and code fences intact.
 *
 * Feed each agent-text chunk in as it arrives; call {@link finalize} at
 * end-of-turn. Each time a clean, substantial boundary is reached (or the buffer
 * crosses the hard cap, or a fence closes, or the idle timer fires) the renderer
 * posts a fresh message via the `send` callback — it never edits a single
 * tail-capped message and never dumps everything at the end.
 *
 * The pipeline mirrors the main path piece-for-piece and constant-for-constant:
 *   - {@link FenceStream} pulls every ```lang … ``` block out of the prose so
 *     the splitter never sees a fence; closed fences are re-emitted verbatim as
 *     their own message (kept intact across flushes).
 *   - {@link splitForFlush} decides where to cut buffered prose (paragraph →
 *     line → sentence, honoring `---` breaks and open markdown links), bounded by
 *     `hardMax` with a `softMin` floor for soft (mid-stream) flushes.
 *   - a {@link SerialQueue} serializes every drain so concurrent feeds (the ACP
 *     read loop calls handlers without awaiting) can never reorder sends.
 *   - an idle-flush timer force-drains a slow trickle that never crosses the cap
 *     or hits a boundary; a fence watchdog + size ceiling force-close a fence
 *     that stays open too long or grows without bound.
 *
 * NOT included (deliberately turn-specific — they stay in the main path): the
 * runaway-loop / whitespace / retry-runaway detectors. This class is display
 * plumbing only; callers keep their own lossless full-text capture.
 */
import { FenceStream, type CompletedFence } from "./fence-stream.js";
import { splitForFlush } from "./stream-flush.js";
import { SerialQueue } from "./serial-queue.js";
import type { FenceRegistry } from "../plugins/fence-registry.js";

/** Posts one flushed message. The renderer serializes calls and logs failures. */
export type SendMessage = (text: string) => Promise<void>;

/** Discord's invalid payload cannot succeed unchanged on another flush. */
export function isInvalidMessagePayloadError(err: unknown): boolean {
  return err !== null && typeof err === "object" && "code" in err && err.code === 50035;
}

export interface StreamingMessageRendererOptions {
  /** Hard upper bound for a single sent message. Default 1800 (Discord headroom). */
  hardMax?: number;
  /** Minimum size for a soft (non-forced) mid-stream flush. Default 800. */
  softMin?: number;
  /** Force-flush a buffered trickle after this idle gap. Default 4000ms. */
  idleFlushMs?: number;
  /** Force-close a fence left open longer than this. Default 60000ms. */
  fenceMaxOpenMs?: number;
  /** Force-close a fence whose captured content grows past this. Default 16000. */
  fenceBufferCeiling?: number;
  /** Clock injection point (fence timing). Default {@link Date.now}. */
  now?: () => number;
  /** Structured logger for failed sends, skipped text and watchdog trips. */
  logger?: { warn: (obj: unknown, msg?: string) => void };
  /** Ordered file output for registered fence contributions. */
  sendFile?: (file: { data: Buffer; filename: string; mimeType: string }) => Promise<void>;
  fences?: FenceRegistry;
  /** Optional directive handler (seam-choice, seam-attach, …). Called for each
   *  closed fence before it is posted; returning true means it was handled and
   *  nothing is posted for it. */
  handleFence?: (fence: CompletedFence, notice?: string) => Promise<boolean>;
}

// Same constants the user-turn path uses in handleIncomingMessageInner.
const DEFAULT_HARD_MAX = 1800;
const DEFAULT_SOFT_MIN = 800;
const DEFAULT_IDLE_FLUSH_MS = 4000;
const DEFAULT_FENCE_MAX_OPEN_MS = 60_000;
const DEFAULT_FENCE_BUFFER_CEILING = 16_000;

export class StreamingMessageRenderer {
  private readonly fenceStream = new FenceStream();
  /** Unsent text, oldest first. Each commit ends a part, and work queued before
   *  that commit reads no further, so later text cannot be sent ahead of it. */
  private parts = [""];
  // Serialize every drain. maybeFlush(), the idle timer, fence boundaries, and
  // finalize all trigger drains; without this they could run concurrently, each
  // issuing an independent send whose delivery order isn't guaranteed —
  // reordering output. Enqueueing is synchronous, so drains (and their sends)
  // run strictly in call order.
  private readonly flushQueue = new SerialQueue();
  private stopped = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private fenceWatchdogTripped = false;
  private finalized = false;
  private sent = 0;

  private readonly hardMax: number;
  private readonly softMin: number;
  private readonly idleFlushMs: number;
  private readonly fenceMaxOpenMs: number;
  private readonly fenceBufferCeiling: number;
  private readonly now: () => number;
  private readonly logger?: { warn: (obj: unknown, msg?: string) => void };
  private readonly sendFile?: (file: {
    data: Buffer;
    filename: string;
    mimeType: string;
  }) => Promise<void>;
  private fenceCounter = 0;
  private readonly fences?: FenceRegistry;
  private readonly handleFence?: (fence: CompletedFence, notice?: string) => Promise<boolean>;

  constructor(
    private readonly send: SendMessage,
    opts: StreamingMessageRendererOptions = {}
  ) {
    this.hardMax = opts.hardMax ?? DEFAULT_HARD_MAX;
    this.softMin = opts.softMin ?? DEFAULT_SOFT_MIN;
    this.idleFlushMs = opts.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS;
    this.fenceMaxOpenMs = opts.fenceMaxOpenMs ?? DEFAULT_FENCE_MAX_OPEN_MS;
    this.fenceBufferCeiling = opts.fenceBufferCeiling ?? DEFAULT_FENCE_BUFFER_CEILING;
    this.now = opts.now ?? Date.now;
    if (opts.logger) this.logger = opts.logger;
    if (opts.sendFile) this.sendFile = opts.sendFile;
    if (opts.handleFence) this.handleFence = opts.handleFence;
    this.fences = opts.fences;
  }

  /** How many messages have been posted so far (progressive flushes + fences +
   *  the terminal drain). Lets callers tell "streamed something" from "empty". */
  get sentCount(): number {
    return this.sent;
  }

  /** Resolves once every drain queued so far has settled. Lets a caller (or a
   *  test) await pending mid-stream flushes without finalizing the renderer. */
  whenIdle(): Promise<void> {
    return this.flushQueue.idle();
  }

  /** Retire queued output after its caller loses delivery ownership. */
  stop(): void {
    this.stopped = true;
    this.finalized = true;
    this.parts = [""];
    this.cancelIdleTimer();
  }

  /** Force-drain prose received so far without ending the stream. */
  async flush(): Promise<void> {
    if (this.finalized) {
      await this.flushQueue.idle();
      return;
    }
    this.cancelIdleTimer();
    void this.commitBuffer();
    await this.flushQueue.idle();
  }

  /** Post what is buffered, closing an open fence, so the next feed starts on its own. */
  async breakOff(): Promise<void> {
    const open = this.fenceStream.forceClose();
    if (open) {
      void this.commitBuffer();
      void this.emitFence(open);
    }
    await this.flush();
  }

  /** Feed one chunk of streamed agent text. Runs it through the fence extractor
   *  and routes each ordered segment: prose into the flush pipeline, a fence-open
   *  commits the preceding prose, a fence-close re-emits the fence as its own
   *  message. No-op once finalized. */
  feed(chunk: string): void {
    if (!chunk) return;
    if (this.finalized) {
      this.logger?.warn({ chars: chunk.length, reason: "the renderer was already finalized" },
        "assistant text skipped");
      return;
    }
    const result = this.fenceStream.feed(chunk, this.now());
    for (const seg of result.segments) {
      if (seg.kind === "prose") {
        if (seg.text) {
          this.append(seg.text);
          this.maybeFlush();
          this.armIdleFlush();
        }
      } else if (seg.kind === "fence-open") {
        // Commit any pending prose before the fence so message ordering matches
        // the agent's stream order.
        this.cancelIdleTimer();
        void this.commitBuffer();
      } else {
        // fence-close: re-emit the fence verbatim as its own message.
        void this.emitFence(seg.fence);
      }
    }
    // Watchdog: a fence open too long is snapshotted, emitted with a notice, and
    // treated as closed so subsequent bytes flow as prose.
    if (
      !this.fenceWatchdogTripped &&
      this.fenceStream.inFence &&
      this.fenceStream.openSinceMs(this.now()) > this.fenceMaxOpenMs
    ) {
      this.tripFenceWatchdog("_(fence exceeded the watchdog timeout and was closed early)_");
    }
    // Hard ceiling: even inside an open fence, force-close if the captured
    // content grows past the ceiling. Defends against a runaway model loop
    // spamming inside a fence without losing legitimate long fences.
    if (
      !this.fenceWatchdogTripped &&
      this.fenceStream.inFence &&
      this.fenceStream.currentFenceContentLength() > this.fenceBufferCeiling
    ) {
      this.tripFenceWatchdog("_(fence exceeded the size ceiling and was closed early)_");
    }
  }

  /** End-of-turn: drain the fence extractor (an unclosed fence is emitted with a
   *  notice, not dropped), then force-drain every remaining byte. Idempotent — a
   *  second call just awaits the queue. */
  async finalize(): Promise<void> {
    if (this.finalized) {
      await this.flushQueue.idle();
      return;
    }
    this.finalized = true;
    this.cancelIdleTimer();
    const tail = this.fenceStream.flush();
    for (const seg of tail.segments) {
      if (seg.kind === "prose") {
        if (seg.text) this.append(seg.text);
      } else if (seg.kind === "fence-open") {
        // Shouldn't appear in flush output, but handle defensively.
        void this.commitBuffer();
      } else {
        void this.commitBuffer();
        void this.emitFence(seg.fence);
      }
    }
    if (tail.unclosed && !this.fenceWatchdogTripped) {
      this.logger?.warn(
        { lang: tail.unclosed.lang, chars: tail.unclosed.content.length },
        "turn ended with an unclosed code fence; emitting partial"
      );
      // Drain any prose preceding the unclosed fence first.
      void this.commitBuffer();
      void this.emitFence(tail.unclosed, "_(fence was not closed by the agent)_");
    }
    // Must drain everything. An open link will never be closed, so allow unsafe
    // cuts here.
    void this.drainBuffer(true, true);
    await this.flushQueue.idle();
  }

  /** Fence handlers and source fallback share the prose output queue. */
  private emitFence(fence: CompletedFence, notice?: string): Promise<void> {
    return this.flushQueue.run(async () => {
      if (this.stopped) return;
      if (this.handleFence && (await this.handleFence(fence, notice))) {
        this.sent += 1;
        return;
      }
      const reconstructed = "```" + (fence.lang ?? "") + "\n" + fence.content + "\n```";
      const fallback = async (fallbackNotice = notice) => {
        await this.sendBounded(fallbackNotice ? `${reconstructed}\n${fallbackNotice}` : reconstructed);
      };
      if (await this.fences?.render({ fence, counter: ++this.fenceCounter, notice, output: {
        sendText: text => this.sendBounded(text),
        ...(this.sendFile ? { sendFile: async (file: { data: Buffer; filename: string; mimeType: string }) => {
          await this.sendFile!(file);
          this.sent += 1;
        } } : {}),
        fallback,
      } })) return;
      await fallback();
    });
  }

  private async sendBounded(text: string): Promise<void> {
    let rest = text;
    try {
      while (rest && !this.stopped) {
        const split = splitForFlush(rest, {
          maxLen: this.hardMax,
          softMin: this.softMin,
          force: true,
          allowUnsafeCut: true,
        });
        const next = split?.send ?? rest.slice(0, this.hardMax);
        if (!next) break;
        await this.sendText(next);
        rest = split?.send ? split.keep : rest.slice(next.length);
      }
    } catch (err) {
      if (!this.stopped) this.parts[0] = rest + this.parts[0];
      throw err;
    }
  }

  private async sendText(text: string): Promise<void> {
    try {
      await this.send(text);
      this.sent += 1;
    } catch (err) {
      this.logger?.warn({ err, chars: text.length }, "assistant text send failed");
      if (!isInvalidMessagePayloadError(err)) throw err;
    }
  }

  private tripFenceWatchdog(notice: string): void {
    this.fenceWatchdogTripped = true;
    const snap = this.fenceStream.forceClose();
    if (!snap) return;
    this.logger?.warn(
      { chars: snap.content.length },
      "open fence tripped the renderer watchdog; emitting partial content"
    );
    void this.emitFence(snap, notice);
  }

  private async drainBufferInner(force: boolean, allowUnsafeCut = false): Promise<void> {
    while (this.parts[0] && !this.stopped) {
      const buffered = this.parts[0];
      const split = splitForFlush(buffered, {
        maxLen: this.hardMax,
        softMin: this.softMin,
        force,
        allowUnsafeCut,
      });
      if (!split) return;
      // Keep the pending prefix locally so a fence commit cannot send it twice.
      const pending = buffered.slice(0, buffered.length - split.keep.length);
      this.parts[0] = split.keep;
      if (split.send) {
        try {
          await this.sendText(split.send);
        } catch (err) {
          if (!this.stopped) this.parts[0] = pending + this.parts[0];
          throw err;
        }
      }
      if (!force) return;
    }
  }

  /** End the current part here and send what is left of it. Text fed after this
   *  call (e.g. after a fence) starts the next part. */
  private commitBuffer(): Promise<void> {
    this.parts.push("");
    return this.flushQueue.run(async () => {
      if (!this.stopped) await this.sendBounded(this.parts.shift()!);
    });
  }

  private drainBuffer(force: boolean, allowUnsafeCut = false): Promise<void> {
    return this.flushQueue.run(() => this.drainBufferInner(force, allowUnsafeCut));
  }

  private append(text: string): void {
    this.parts[this.parts.length - 1] += text;
  }

  /** The part still being fed. */
  private get openPart(): string {
    return this.parts[this.parts.length - 1]!;
  }

  private maybeFlush(): void {
    if (this.openPart.length >= this.hardMax) {
      void this.drainBuffer(true);
      return;
    }
    void this.drainBuffer(false);
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private armIdleFlush(): void {
    this.cancelIdleTimer();
    if (!this.openPart) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      // Idle for idleFlushMs — any open markdown link is probably never going to
      // close. Allow unsafe cuts so we don't strand the buffer.
      if (this.openPart) void this.drainBuffer(true, true);
    }, this.idleFlushMs);
    // Don't let a pending idle flush keep the process alive; finalize() clears it
    // in the normal path anyway.
    this.idleTimer.unref?.();
  }
}

/** Render completed text into the exact message chunks the live renderer uses. */
export async function streamingMessageChunks(text: string): Promise<string[]> {
  if (!text) return [];
  const chunks: string[] = [];
  const renderer = new StreamingMessageRenderer(async (chunk) => {
    chunks.push(chunk);
  });
  renderer.feed(text);
  await renderer.finalize();
  return chunks;
}
