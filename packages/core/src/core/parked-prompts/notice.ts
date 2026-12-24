import { graphemeLength, promptExcerpt, PROMPT_EXCERPT_CHARS, PROMPT_EXCERPT_WORDS } from "../prompt-excerpt.js";
import { BATCH_SEPARATOR } from "../turn-authors.js";
import type { ParkedPrompt } from "./types.js";

/**
 * What the waiting message's card says. A waiting card names its reason in the
 * title and keeps its buttons; `text` is for what the person has to know.
 */
export type ParkedNotice =
  | { waiting: true; title: string; text?: string }
  | { waiting: false; title: string; text?: string };

export const WAITING_FOR_REPLY: ParkedNotice = { waiting: true, title: "⏳ Waiting for the last reply to finish" };
export const STARTING_NEXT: ParkedNotice = { waiting: true, title: "⏳ Starting next" };
export const waitingForHost = (host: string, text?: string): ParkedNotice =>
  ({ waiting: true, title: `⏳ Waiting for ${host} to reconnect`, ...(text ? { text } : {}) });
export const waitingForYou = (text: string): ParkedNotice => ({ waiting: true, title: "⏳ Waiting for you", text });

/** `host` is named only when it is not the one the messages were waiting for. */
export const startedNotice = (host?: string): ParkedNotice =>
  ({ waiting: false, title: host ? `▶️ Started on ${host}` : "▶️ Started" });
export const interruptedNotice = (text: string): ParkedNotice => ({ waiting: false, title: "⏭️ Interrupted", text });
export const goneNotice = (text: string): ParkedNotice => ({ waiting: false, title: "No longer waiting", text });
export const cancelledNotice = (text: string): ParkedNotice => ({ waiting: false, title: "🚫 Cancelled", text });
/** A card left behind by a move that could not be deleted. */
export const MOVED_NOTICE: ParkedNotice = { waiting: false, title: "Moved below" };

/** How many messages a batch holds; undefined when some joined and the count was not kept. */
export const waitingCount = (batch: Pick<ParkedPrompt, "parts" | "revision">): number | undefined =>
  batch.parts?.length ?? (batch.revision ? undefined : 1);
export const theWaiting = (batch: Pick<ParkedPrompt, "parts" | "revision">): string =>
  `the waiting message${waitingCount(batch) === 1 ? "" : "s"}`;

type Batch = Pick<ParkedPrompt, "prompt" | "parts" | "revision">;

/** A later message is cut short only if at least this much of it can show. */
const MIN_CUT_CHARS = 40, MIN_CUT_WORDS = 5;

/** A row first parked for an offline host keeps no parts; its revision counts the appends. */
function waitingTexts(batch: Batch): string[] {
  if (batch.parts) return batch.parts.map(part => part.text);
  const pieces = batch.prompt.split(BATCH_SEPARATOR);
  // More pieces than messages: one of them has its own "---", so show the text unsplit.
  return pieces.length === (batch.revision ?? 0) + 1 ? pieces : [batch.prompt];
}

/** One line of card markdown: no heading, and no code fence a cut could leave open. */
function cardLine(text: string): string {
  return text
    .replace(/^ {0,3}(?:(`{3,})|~{3,})[\w+#.-]*[ \t\r]*$/gm, (_, ticks?: string) => ticks ?? "```")
    .replace(/\s+/g, " ").trim()
    .replace(/^(?:#{1,6} )+/, "")
    // Google Chat reads a line that starts with "~~~" as a fence whatever follows it.
    .replace(/^~{3,}/, "```");
}

function closeCode(line: string): string {
  let open = "";
  for (const [run] of line.matchAll(/`+/g)) open = !open ? run : open === run ? "" : open;
  return open.length >= 3 ? `${line} ${open}` : line;
}

/** The waiting messages as the card shows them: one paragraph each, within one excerpt's budget. */
export function waitingExcerpt(batch: Batch): string {
  const messages = waitingTexts(batch).map(cardLine).filter(Boolean);
  const shown: string[] = [];
  let chars = PROMPT_EXCERPT_CHARS, words = PROMPT_EXCERPT_WORDS;
  for (const message of messages) {
    const length = graphemeLength(message), count = message.split(" ").length;
    const whole = length <= chars && count <= words;
    if (!whole && shown.length && (chars < MIN_CUT_CHARS || words < MIN_CUT_WORDS)) break;
    shown.push(closeCode(promptExcerpt(message, { chars, words })));
    if (!whole) break;
    chars -= length;
    words -= count;
    // Zero would mean no limit to promptExcerpt.
    if (chars <= 0 || words <= 0) break;
  }
  const more = messages.length - shown.length;
  return [...shown, ...(more ? [`and ${more} more`] : [])].join("\n\n");
}

/** For a platform with no panels. An ended card's text already says its state. */
export const plainNotice = (notice: ParkedNotice): string =>
  notice.waiting ? [notice.title, notice.text].filter(Boolean).join("\n") : notice.text ?? notice.title;
