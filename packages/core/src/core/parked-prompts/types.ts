import type { ChannelRef } from "../../platforms/chat-adapter.js";
import type { TurnAuthor } from "../turn-authors.js";

/**
 * One parked user-message batch — at most one per bound session.
 *
 * #88: waiting for a remote bridge to finish hello + prepare() so it can run
 * as a live turn (`kind: "bridge_offline"`).
 * #89: waiting for the current turn on this thread to finish
 * (`kind: "user_queue"`). Same row, same replace/cancel/fire helpers.
 *
 * Distinct from wakes (#59): no due time, no catch-up window. Delivery is
 * event-driven (`onBridgeReady` and, for #89, turn-end),
 * not a sweeper.
 */

/** Why the row is waiting. Fire hooks cover both. */
export type ParkedKind = "bridge_offline" | "user_queue";

/** One persisted attachment. Bytes live under data/parked-attachments/<id>/. */
export interface ParkedAttachment {
  filename: string;
  mime: string;
  size: number;
  /** Unique stored name; omitted on legacy manifests. */
  storageName?: string;
  /** Contribution storage survives a concurrent claim of its previous batch. */
  storageId?: string;
  voiceSourceUrl?: string;
  /** Contributor of this file; absent means the row's author. */
  authorName?: string;
}

/** One message of a waiting batch, kept so a slash command can take its own turn. */
export interface ParkedPart {
  /** The contribution's id; its files are stored under it. */
  id: string;
  text: string;
  author: TurnAuthor;
  /** Typed by one person with nothing attached. */
  commandable: boolean;
  /** Who released it with Interrupt, if not its author; they can only narrow its limits. */
  releasedBy?: TurnAuthor;
}

export interface ParkedPrompt {
  id: string;
  platform: string;
  /** The thread id — unique with platform (D1). */
  channelRef: string;
  parentRef: string | null;
  /** Remote bridge id this prompt must run on, or `"local"` for a #89 queue. */
  location: string;
  /** #88 offline-bridge vs #89 user-queued next turn. */
  kind: ParkedKind;
  prompt: string;
  authorId: string;
  authorName: string | null;
  /** Everyone who has added to this batch. Absent on rows saved before it was recorded. */
  authors?: TurnAuthor[];
  /** Discord message id of the parked notice, so replace/cancel can edit it. */
  noticeMessageId: string | null;
  attachments: ParkedAttachment[];
  createdUtc: string;
  /** Changes on each append; dispatch admission compares this revision. */
  revision?: number;
  /** First contribution owns replies, independently of the session binding. */
  deliveryChannel?: ChannelRef;
  /** The queued messages in order. Absent on rows that were not built by queueing. */
  parts?: ParkedPart[];
}
