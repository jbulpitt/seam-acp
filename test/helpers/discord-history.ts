import { Collection } from "discord.js";
import { DiscordAdapter } from "../../packages/core/src/platforms/discord/adapter.js";
import type { ChannelRef, PostedForm } from "../../packages/core/src/platforms/chat-adapter.js";

export interface Posted {
  id?: string;
  content?: string;
  files?: Array<{ name: string; size?: number; title?: string }>;
  embed?: { title?: string; description?: string };
  createdTimestamp?: number;
  author?: string;
  /** Only a message discord.js cached from its own send carries one. */
  nonce?: string;
}

/** Channel history as Discord returns it: content trimmed, spaces in filenames replaced, no nonce.
 *  The lookup over it is the real adapter's. */
export function discordHistory() {
  const messages: Array<{ channelId: string; id: string; createdTimestamp: number; author: { id: string };
    nonce: string | null; content: string; embeds: Array<NonNullable<Posted["embed"]>>;
    attachments: Collection<string, { name: string; size?: number; title?: string }> }> = [];
  let clock = 0;
  const post = (channelId: string, posted: Posted = {}): string => {
    const id = posted.id ?? `history-${messages.length + 1}`;
    messages.push({ channelId, id, nonce: posted.nonce ?? null, author: { id: posted.author ?? "seam-bot" },
      createdTimestamp: posted.createdTimestamp ?? (clock = Math.max(Date.now(), clock + 1)),
      content: (posted.content ?? "").trim(), embeds: posted.embed ? [posted.embed] : [],
      attachments: new Collection((posted.files ?? []).map((file, index) =>
        [`${id}-${index}`, { name: file.name.replaceAll(" ", "_"), size: file.size, title: file.title }])) });
    return id;
  };
  const adapter = Object.create(DiscordAdapter.prototype) as DiscordAdapter;
  Object.assign(adapter, { client: { user: { id: "seam-bot" } }, fetchSendableChannel: async (channelId: string) => ({
    messages: { fetch: async ({ limit = 100, before }: { limit?: number; before?: string }) => {
      const newest = messages.filter(message => message.channelId === channelId)
        .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
      const from = before ? newest.findIndex(message => message.id === before) + 1 : 0;
      return new Collection(newest.slice(from, from + limit).map(message => [message.id, message]));
    } },
  }) });
  return { messages, post,
    find: (channel: ChannelRef, nonce: string, sinceMs: number, sent?: PostedForm) =>
      adapter.findMessageByNonce(channel, nonce, sinceMs, sent) };
}
