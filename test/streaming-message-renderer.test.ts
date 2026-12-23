import { describe, it, expect, vi } from "vitest";
import { pino } from "pino";
import { PluginHost } from "../packages/core/src/plugins/host.js";
import { BUILTIN_PLUGINS } from "../packages/core/src/plugins/builtins.js";
import { StreamingMessageRenderer } from "../packages/core/src/core/streaming-message-renderer.js";

/** Collects every posted message, in order. */
function collector() {
  const sent: string[] = [];
  const send = async (text: string) => {
    sent.push(text);
  };
  return { sent, send };
}

describe("StreamingMessageRenderer (real FenceStream + splitForFlush + SerialQueue)", () => {
  it.each(["progressive", "snapshot"])("drops a permanent 50035 rejection once during a %s send", async mode => {
    const paragraph = "a".repeat(900);
    const error = Object.assign(new Error("Invalid Form Body"), { code: 50035, status: 400 });
    const rejected: string[] = [];
    const sent: string[] = [];
    const logger = { warn: vi.fn() };
    const r = new StreamingMessageRenderer(async text => {
      if (text.includes(paragraph)) { rejected.push(text); throw error; }
      sent.push(text);
    }, { logger });
    r.feed(mode === "progressive" ? `${paragraph}\n\n` : paragraph);
    if (mode === "snapshot") await r.flush();
    else await r.whenIdle();
    r.feed("Closing reply.");
    await r.flush();
    await r.finalize();
    expect(rejected).toEqual([paragraph]);
    expect(sent).toEqual(["Closing reply."]);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({ err: error, chars: paragraph.length },
      "assistant text send failed");
  });

  it("logs a failed progressive send once and retains it for the terminal drain", async () => {
    const { sent, send } = collector();
    const error = Object.assign(new Error("Missing Access"), { code: 50001 });
    const sink = vi.fn(send).mockRejectedValueOnce(error);
    const logger = { warn: vi.fn() };
    const r = new StreamingMessageRenderer(sink, { logger });
    const paragraph = "a".repeat(900);
    r.feed(`${paragraph}\n\n`);
    await r.whenIdle();
    expect(sent).toEqual([]);
    expect(r.sentCount).toBe(0);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({ err: error, chars: paragraph.length },
      "assistant text send failed");
    r.feed("Closing reply.");
    await r.finalize();
    expect(sent).toEqual([paragraph, "Closing reply."]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("retains a failed snapshot across flush without consuming it or the next feed", async () => {
    const { sent, send } = collector();
    const logger = { warn: vi.fn() };
    const sink = vi.fn(send).mockRejectedValueOnce(new Error("Missing Permissions"));
    const r = new StreamingMessageRenderer(sink, { logger });
    r.feed("Before.");
    await r.flush();
    expect(sent).toEqual([]);
    r.feed(" After.");
    await r.finalize();
    expect(sent).toEqual(["Before. After."]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("does not duplicate pending prose when a fence and more text arrive during its send", async () => {
    const sent: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const sending = new Promise<void>(resolve => { started = resolve; });
    const r = new StreamingMessageRenderer(async text => {
      if (sent.length === 0) { started(); await pending; }
      sent.push(text);
    });
    const paragraph = "a".repeat(900);
    r.feed(`${paragraph}\n\n`);
    await sending;
    r.feed("```ts\nconst x = 1;\n```\n\nAfter.");
    release();
    await r.finalize();
    expect(sent.map(text => text.trim())).toEqual([paragraph, "```ts\nconst x = 1;\n```", "After."]);
  });

  it("logs nonempty text skipped after finalize with the existing reason", async () => {
    const { sent, send } = collector();
    const logger = { warn: vi.fn() };
    const r = new StreamingMessageRenderer(send, { logger });
    r.feed("First.");
    await r.finalize();
    r.feed("Late reply.");
    r.feed("");
    expect(sent).toEqual(["First."]);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({ chars: 11, reason: "the renderer was already finalized" },
      "assistant text skipped");
  });

  it("emits MULTIPLE messages at clean paragraph boundaries with linebreaks preserved", async () => {
    const { sent, send } = collector();
    const r = new StreamingMessageRenderer(send);
    // Each paragraph is past SOFT_MIN (800) so the boundary soft-flushes mid-stream,
    // and each carries an internal "\n" so we can prove linebreaks survive.
    const p1 = "First.\n" + "a".repeat(900);
    const p2 = "Second.\n" + "b".repeat(900);
    const p3 = "Third.";

    // Await between feeds to mirror real streamed arrival — a gap between chunks
    // lets the queued soft-flush run before the next chunk lands.
    r.feed(`${p1}\n\n`);
    await r.whenIdle();
    r.feed(`${p2}\n\n`);
    await r.whenIdle();
    r.feed(p3);
    await r.whenIdle();

    // The first two paragraphs already flushed as their own messages mid-stream
    // (before finalize) — this is streaming, not an end-of-turn dump.
    expect(sent).toEqual([p1, p2]);
    expect(sent[0]).toContain("First.\n");
    expect(sent[1]).toContain("Second.\n");

    await r.finalize();
    // finalize drains the remainder (the short trailing paragraph).
    expect(sent).toEqual([p1, p2, p3]);
  });

  it("force-drains a long unbroken buffer into multiple messages at the hard cap", async () => {
    const { sent, send } = collector();
    const r = new StreamingMessageRenderer(send);
    const big = "x".repeat(5000); // no boundaries anywhere
    r.feed(big);
    await r.finalize();

    expect(sent.length).toBe(Math.ceil(big.length / 1800));
    expect(sent.join("")).toBe(big); // lossless
    expect(sent.every((m) => m.length <= 1800)).toBe(true);
  });

  it("keeps a code fence intact as ONE message across flushes", async () => {
    const { sent, send } = collector();
    const r = new StreamingMessageRenderer(send);
    const code = "const a = 1;\nconst b = 2;\nconst c = 3;";
    // Feed the fence split across chunk boundaries — including the opening ``` and
    // the closing ``` arriving in separate feeds.
    r.feed("Intro line here.\n\n``");
    r.feed("`ts\n");
    r.feed(code.slice(0, 15));
    r.feed(code.slice(15));
    r.feed("\n``");
    r.feed("`\n\nAfter the fence.");
    await r.finalize();

    // The fence is reconstructed verbatim as exactly one message, never split.
    const fenceMsg = sent.find((m) => m.startsWith("```ts"));
    expect(fenceMsg).toBe("```ts\n" + code + "\n```");
    // The surrounding prose is present too (as its own message(s)).
    expect(sent.some((m) => m.includes("Intro line here."))).toBe(true);
    expect(sent.some((m) => m.includes("After the fence."))).toBe(true);
  });

  it("finalize drains a short remainder that never hit a boundary", async () => {
    const { sent, send } = collector();
    const r = new StreamingMessageRenderer(send);
    r.feed("just a short line, no boundary");
    await r.whenIdle();
    // Below SOFT_MIN with no paragraph break → nothing flushed yet.
    expect(sent).toEqual([]);
    await r.finalize();
    expect(sent).toEqual(["just a short line, no boundary"]);
    expect(r.sentCount).toBe(1);
  });

  it("emits an unclosed fence at finalize with a notice (nothing dropped)", async () => {
    const { sent, send } = collector();
    const r = new StreamingMessageRenderer(send);
    r.feed("```js\nconsole.log(1)\n"); // fence never closed
    await r.finalize();
    const msg = sent.find((m) => m.startsWith("```js"));
    expect(msg).toContain("console.log(1)");
    expect(msg).toContain("not closed by the agent");
  });

  it("SerialQueue keeps sends in call order even when the sink resolves out of order", async () => {
    const sent: string[] = [];
    // A sink whose EARLIER calls resolve LATER — if sends weren't serialized,
    // completion order would scramble. The SerialQueue must preserve call order.
    let n = 0;
    const send = async (text: string) => {
      const delay = 30 - n * 10; // 30ms, 20ms, 10ms, …
      n += 1;
      await new Promise((res) => setTimeout(res, Math.max(0, delay)));
      sent.push(text);
    };
    const r = new StreamingMessageRenderer(send);
    // Three unbroken over-cap paragraphs → three ordered force-drained messages.
    const a = "a".repeat(1900);
    const b = "b".repeat(1900);
    const c = "c".repeat(1900);
    r.feed(a);
    r.feed(b);
    r.feed(c);
    await r.finalize();

    // Order preserved: all a's, then all b's, then all c's — no interleave.
    expect(sent.join("")).toBe(a + b + c);
    expect(sent[0]!.startsWith("a")).toBe(true);
    expect(sent[sent.length - 1]!.endsWith("c")).toBe(true);
  });

  it("finalize is idempotent", async () => {
    const { sent, send } = collector();
    const r = new StreamingMessageRenderer(send);
    r.feed("hello world");
    await r.finalize();
    const after = sent.length;
    await r.finalize(); // second call is a no-op drain
    r.feed("ignored after finalize");
    await r.finalize();
    expect(sent.length).toBe(after);
    expect(sent).toEqual(["hello world"]);
  });

  it("force-closes a fence that blows past the size ceiling", async () => {
    const { sent, send } = collector();
    const r = new StreamingMessageRenderer(send, { fenceBufferCeiling: 200 });
    r.feed("```txt\n" + "z".repeat(300)); // > ceiling, still open
    await r.finalize();
    const msg = sent.find((m) => m.startsWith("```txt"));
    expect(msg).toContain("z".repeat(300));
    expect(msg).toContain("size ceiling");
  });

  it("with sendFile, a latex fence is posted as a PNG and not reconstructed source", async () => {
    const { sent, send } = collector();
    const files: Array<{ data: Buffer; filename: string; mimeType: string }> = [];
    const sendFile = async (file: { data: Buffer; filename: string; mimeType: string }) => {
      files.push(file);
    };
    const plugins = new PluginHost(pino({ level: "silent" }));
    await plugins.loadBuiltins(BUILTIN_PLUGINS);
    const r = new StreamingMessageRenderer(send, { sendFile, fences: plugins.fences });
    r.feed("Before the equation.\n\n```latex\ne^{i\\pi}+1=0\n```\n\nAfter.");
    await r.finalize();

    expect(files).toHaveLength(1);
    expect(files[0]!.filename).toMatch(/^math-\d+\.png$/);
    expect(files[0]!.mimeType).toBe("image/png");
    expect(
      files[0]!.data.subarray(0, 8).equals(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      )
    ).toBe(true);
    expect(sent.some((m) => m.includes("```latex"))).toBe(false);
    expect(sent.some((m) => m.includes("e^{i\\pi}+1=0"))).toBe(false);
    expect(sent.some((m) => m.includes("Before the equation."))).toBe(true);
    expect(sent.some((m) => m.includes("After."))).toBe(true);
    await plugins.dispose();
  });

  it("without sendFile, a latex fence is still reconstructed as source", async () => {
    const { sent, send } = collector();
    const plugins = new PluginHost(pino({ level: "silent" }));
    await plugins.loadBuiltins(BUILTIN_PLUGINS);
    const r = new StreamingMessageRenderer(send, { fences: plugins.fences });
    r.feed("```latex\ne^{i\\pi}+1=0\n```");
    await r.finalize();
    const fenceMsg = sent.find((m) => m.startsWith("```latex"));
    expect(fenceMsg).toBe("```latex\ne^{i\\pi}+1=0\n```");
    await plugins.dispose();
  });
});

describe("StreamingMessageRenderer handleFence", () => {
  it("hands a directive fence to the handler instead of posting it, and posts other fences", async () => {
    const { sent, send } = collector();
    const handled: string[] = [];
    const r = new StreamingMessageRenderer(send, {
      handleFence: async (fence) => {
        if (fence.lang !== "seam-choice") return false;
        handled.push(fence.content);
        return true;
      },
    });
    r.feed('Pick one:\n\n```seam-choice\n{"title":"T","options":[]}\n```\n\n');
    r.feed("```ts\nconst x = 1;\n```\n\nDone.");
    await r.finalize();

    expect(handled).toEqual(['{"title":"T","options":[]}']);
    expect(sent.join("\n")).not.toContain("seam-choice");
    expect(sent).toContain("```ts\nconst x = 1;\n```");
    expect(sent[0]).toContain("Pick one:");
    expect(sent.at(-1)).toContain("Done.");
  });
});

describe("StreamingMessageRenderer ordering around fences", () => {
  it("posts prose before a fence ahead of it, even when the rest arrives in the same chunk", async () => {
    const { sent, send } = collector();
    const r = new StreamingMessageRenderer(send);
    r.feed("Intro.\n\n```ts\nconst x = 1;\n```\n\nDone.");
    await r.finalize();
    expect(sent.map((m) => m.trim())).toEqual(["Intro.", "```ts\nconst x = 1;\n```", "Done."]);
  });
});

describe("StreamingMessageRenderer keeps feed order while sends are slow (#1332)", () => {
  const block = "\n```seam-attach\nchart.png\n```\n";
  const pause = () => new Promise(resolve => setTimeout(resolve, 30));

  /** The first send hangs until released, so later work queues behind it. */
  function slowFirstSend() {
    const sent: string[] = [];
    let release!: (error?: Error) => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = error => error ? reject(error) : resolve();
    });
    let calls = 0;
    const r = new StreamingMessageRenderer(async text => {
      if (calls++ === 0) await gate;
      sent.push(text.trim());
    }, {
      idleFlushMs: 5,
      handleFence: async () => { sent.push("BLOCK"); return true; },
    });
    return { r, sent, release };
  }

  it("does not let an idle drain queued before a block take the text after it", async () => {
    const { r, sent, release } = slowFirstSend();
    r.feed("Earlier message.");
    void r.flush();
    r.feed("Before the block.");
    await pause();
    r.feed(block);
    r.feed("After the block.");
    release();
    await r.finalize();
    expect(sent).toEqual(["Earlier message.", "Before the block.", "BLOCK", "After the block."]);
  });

  it("does not let an idle drain queued before a tool call take the text after it", async () => {
    const { r, sent, release } = slowFirstSend();
    r.feed("Earlier message.");
    void r.flush();
    r.feed("Before the tool call.");
    await pause();
    void r.flush();
    r.feed("After the tool call.");
    release();
    await r.finalize();
    expect(sent).toEqual(["Earlier message.", "Before the tool call.", "After the tool call."]);
  });

  it("does not let an over-the-cap drain queued before a block take the text after it", async () => {
    const { r, sent, release } = slowFirstSend();
    r.feed("Earlier message.");
    void r.flush();
    r.feed("word ".repeat(400));
    r.feed(block);
    r.feed("After the block.");
    release();
    await r.finalize();
    expect(sent.map(text => text.startsWith("word") ? "long" : text))
      .toEqual(["Earlier message.", "long", "long", "BLOCK", "After the block."]);
    expect(sent.join(" ").match(/word/g)).toHaveLength(400);
  });

  it("merges small pieces that wait behind a slow send", async () => {
    const { r, sent, release } = slowFirstSend();
    r.feed("Earlier message.");
    void r.flush();
    for (const piece of ["One. ", "Two. ", "Three."]) {
      r.feed(piece);
      await pause();
    }
    release();
    await r.finalize();
    expect(sent).toEqual(["Earlier message.", "One. Two. Three."]);
  });

  it("sends a failed drain's text once, still ahead of the block and later text", async () => {
    const { r, sent, release } = slowFirstSend();
    const first = "first ".repeat(200).trim();
    const second = "second ".repeat(150).trim();
    r.feed(`${first}\n\n${second}`);
    await pause();
    r.feed(block);
    r.feed("After the block.");
    release(new Error("Missing Access"));
    await r.finalize();
    expect(sent).toEqual([first, second, "BLOCK", "After the block."]);
  });

  it("sends a failed commit's text once, ahead of the text after the next block", async () => {
    const sent: string[] = [];
    let calls = 0;
    const r = new StreamingMessageRenderer(async text => {
      if (calls++ === 0) throw new Error("Missing Access");
      sent.push(text.replace(/\s+/g, " ").trim());
    }, { handleFence: async () => { sent.push("BLOCK"); return true; } });
    r.feed(`Before.${block}Between.${block}After.`);
    await r.finalize();
    expect(sent).toEqual(["BLOCK", "Before. Between.", "BLOCK", "After."]);
  });
});
