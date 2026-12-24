import { authorLabel, BATCH_SEPARATOR, mergeAuthors, quoteLabels } from "../turn-authors.js";
import type { ParkedPart, ParkedPrompt } from "./types.js";

/** The batch as it would read had only `parts` been queued. */
function batchOf(batch: ParkedPrompt, parts: ParkedPart[]): ParkedPrompt {
  const shared = mergeAuthors(parts.map(p => p.author)).length > 1;
  const ids = new Set(parts.map(p => p.id));
  return { ...batch, parts,
    authors: mergeAuthors(parts.map(p => p.author), parts.flatMap(p => p.releasedBy ?? [])),
    authorId: parts[0]!.author.id, authorName: parts[0]!.author.name,
    prompt: parts.map(p => shared ? `${authorLabel(p.author)}\n${quoteLabels(p.text) || "(attachment only)"}` : p.text)
      .join(BATCH_SEPARATOR),
    attachments: batch.attachments.filter(a => ids.has(a.storageId ?? batch.id)),
  };
}

/**
 * A command never shares a turn. `head` is what runs next: the messages before
 * the first command, or that command alone. `rest` stays waiting, in order.
 */
export function splitAtCommand(batch: ParkedPrompt, isCommand: (part: ParkedPart) => boolean):
  { head: ParkedPrompt; rest?: ParkedPrompt; command: boolean } {
  const parts = batch.parts ?? [];
  const at = parts.findIndex(isCommand);
  if (at < 0) return { head: batch, command: false };
  const cut = at || 1;
  // Only a command on its own is the whole batch.
  if (cut === parts.length) return { head: batchOf(batch, parts), command: true };
  return { head: batchOf(batch, parts.slice(0, cut)), rest: batchOf(batch, parts.slice(cut)), command: at === 0 };
}
