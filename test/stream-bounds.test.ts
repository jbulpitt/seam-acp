import { describe, expect, it, vi } from "vitest";
import { splitForFlush } from "../packages/core/src/core/stream-flush.js";
import { StreamingMessageRenderer } from "../packages/core/src/core/streaming-message-renderer.js";

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}
const maxLen = 1900;
const opts = { maxLen, softMin: 500, allowUnsafeCut: false };

describe("bounded split", () => {
  it("defers a soft paragraph boundary beyond the cap", () => {
    expect(splitForFlush("A".repeat(9951) + "\n\nTAIL", { ...opts, force: false })).toBeNull();
  });
  it("caps a forced safe prefix before an unfinished link and retains the whole remainder", () => {
    const source = "B".repeat(8957) + "[open](https://example.test/unfinished";
    const split = splitForFlush(source, { ...opts, force: true })!;
    expect(split.send.length).toBeLessThanOrEqual(maxLen);
    expect(split.send + split.keep).toBe(source);
  });
  it("uses an ordinary soft boundary within the cap, even if later prose is over cap", () => {
    const paragraph = "P".repeat(700);
    const rest = "Q".repeat(5000) + "\n\nEND";
    expect(splitForFlush(paragraph + "\n\n" + rest, { ...opts, force: false })).toEqual({ send: paragraph, keep: rest });
  });
});

describe("bounded renderer", () => {
  it.each([
    { name: "soft callback overtaken by buffered input", body: "A".repeat(9951) + "\n\nTAIL-1211" },
    { name: "forced long prefix before an unfinished link", body: "B".repeat(8957) + "[open](https://example.test/unfinished" },
    { name: "ordinary forced plain text", body: "C".repeat(8957) },
    { name: "terminal unfinished link without a safe prefix", body: "[open](https://example.test/" + "u".repeat(4300) },
  ])("preserves ordered complete output for $name", async ({ body }) => {
    const first = gate(), ack = gate();
    const lead = "START-1211 " + "s".repeat(900);
    const attempts: string[] = [], visible: string[] = [];
    const logger = { warn: vi.fn() };
    const renderer = new StreamingMessageRenderer(async text => {
      attempts.push(text);
      if (text.length > 2000) throw Object.assign(new Error("synthetic content exceeds 2000"), { code: 50035, status: 400 });
      if (text === lead) { first.release(); await ack.waiting; }
      visible.push(text);
    }, { hardMax: maxLen, softMin: 500, logger });
    renderer.feed(lead + "\n\n");
    try {
      await first.waiting;
      renderer.feed(body.slice(0, 1)); // Queued soft drain sees the later feed when it runs.
      renderer.feed(body.slice(1));
    } finally { ack.release(); await renderer.whenIdle(); await renderer.finalize(); }
    expect(Math.max(...attempts.map(text => text.length))).toBeLessThanOrEqual(maxLen);
    expect(visible.join("")).toBe(lead + body);
    expect(attempts).toEqual(visible);
    expect(renderer.sentCount).toBe(visible.length);
    expect(logger.warn).not.toHaveBeenCalled();
    await renderer.finalize();
    expect(attempts).toEqual(visible);
  });
  it("keeps normal paragraph, thematic-break, fence and terminal output ordering", async () => {
    const visible: string[] = [];
    const renderer = new StreamingMessageRenderer(async text => { visible.push(text); }, { hardMax: maxLen, softMin: 500 });
    const paragraph = "Normal.\n" + "p".repeat(700);
    renderer.feed(paragraph + "\n\n"); await renderer.whenIdle();
    renderer.feed("Next.\n---\nAfter rule.\n\n```ts\nconst x = 1;\n```\nTail.");
    await renderer.finalize();
    expect(visible.map(text => text.trim())).toEqual([paragraph, "Next.", "After rule.", "```ts\nconst x = 1;\n```", "Tail."]);
    expect(visible.every(text => text.length <= maxLen)).toBe(true);
  });
});
