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

/** For a platform with no panels. An ended card's text already says its state. */
export const plainNotice = (notice: ParkedNotice): string =>
  notice.waiting ? [notice.title, notice.text].filter(Boolean).join("\n") : notice.text ?? notice.title;
