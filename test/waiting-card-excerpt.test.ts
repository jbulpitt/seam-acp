import { describe, expect, it } from "vitest";
import { waitingExcerpt } from "../packages/core/src/core/parked-prompts/notice.js";
import type { ParkedPart } from "../packages/core/src/core/parked-prompts/types.js";
import { renderGoogleChatPanel } from "../packages/core/src/platforms/google-chat/card-renderer.js";

const parts = (...texts: string[]): ParkedPart[] =>
  texts.map((text, i) => ({ id: `${i}`, text, author: { id: "42", name: "A" }, commandable: true }));
const excerpt = (...texts: string[]) => waitingExcerpt({ prompt: "unused", parts: parts(...texts) });
const chatText = (description: string) => JSON.stringify(renderGoogleChatPanel({ description, fields: [], color: 0 }, "c"));
const long = (length: number) => "ninechars ".repeat(length / 10).trim();

describe("waiting card excerpt", () => {
  it("gives each message a paragraph and skips one that is only a file", () => {
    expect(excerpt("first\nmessage", "", "second")).toBe("first message\n\nsecond");
  });

  it("cuts the message that overflows and counts the ones after it", () => {
    const shown = excerpt(long(500), long(500), "third", "fourth").split("\n\n");
    expect(shown).toHaveLength(3);
    expect(shown[1]).toMatch(/ninechars…$/);
    expect(shown[2]).toBe("and 2 more");
    expect(shown.slice(0, 2).join("").length).toBeLessThanOrEqual(602);
  });

  it("counts a message rather than showing a sliver of it", () => {
    expect(excerpt(long(580), long(100)).split("\n\n")[1]).toBe("and 1 more");
  });

  it("stops at the word budget", () => {
    expect(excerpt("a ".repeat(100).trim(), "next").split("\n\n")[1]).toBe("and 1 more");
  });

  it("counts a message with room for only a word or so", () => {
    expect(excerpt("a ".repeat(99).trim(), "please look at this one for me").split("\n\n")[1]).toBe("and 1 more");
    expect(excerpt("a ".repeat(99).trim(), "ok").split("\n\n")[1]).toBe("ok");
  });

  it("separates a row parked for an offline host by its appends", () => {
    expect(waitingExcerpt({ prompt: "LATER\n\n---\n\nMORE", revision: 1 })).toBe("LATER\n\nMORE");
  });

  it("does not split at a separator a message typed itself", () => {
    expect(waitingExcerpt({ prompt: "above\n\n---\n\nbelow" })).toBe("above --- below");
    expect(waitingExcerpt({ prompt: "above\n\n---\n\nbelow\n\n---\n\nnext", revision: 1 }))
      .toBe("above --- below --- next");
  });

  it.each([
    ["a fenced snippet", "```ts\nconst kept = 1;\n```"],
    ["a snippet the excerpt cuts", "```\nconst kept = 1;\n" + "x = 2;\n".repeat(200) + "```"],
    ["a tilde fence", "~~~\nconst kept = 1;\n~~~"],
    ["a one-line fence cut short", "```const kept = 1; " + long(700)],
    ["a tilde fence with a spaced language", "~~~ python\nconst kept = 1;\n~~~"],
    ["a tilde fence with a title", "~~~python title\nconst kept = 1;\n~~~"],
    ["tildes followed by words", "~~~ please fix const kept = 1;"],
    ["tildes under a heading mark", "# ~~~ const kept = 1;"],
  ])("keeps the text of %s on a Google Chat card", (_name, message) => {
    expect(chatText(excerpt(message))).toMatch(/<code>[^<]*const kept = 1;/);
  });

  it("drops a leading heading mark, so bold inside leaves no stray asterisk", () => {
    const shown = excerpt("# A title with **bold** text\nand more");
    expect(shown).toBe("A title with **bold** text and more");
    expect(chatText(shown)).toContain("A title with <b>bold</b> text and more");
    expect(chatText(shown)).not.toContain("*");
  });

  it("keeps a # that is not a heading", () => {
    expect(excerpt("#1417 is broken")).toBe("#1417 is broken");
  });
});
