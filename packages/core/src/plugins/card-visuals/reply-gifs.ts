import { z } from "zod";
import type { FenceContribution } from "../types.js";
import type { McpContribution, PluginToolResult } from "../mcp-registry.js";
import { invalidArgumentError } from "../../lib/invalid-argument.js";
import { type GifEntry, type ReplyGifLibrary } from "./gif-library.js";
import { emotionFor, emotionNames } from "./gif-tags.js";

const text = z.string().trim().min(1);
const filters = z.object({
  query: text.optional(),
  emotion: text.optional(),
  excludeIds: z.array(text).optional(),
  visualOnly: z.boolean().optional(),
});
const search = filters.extend({ limit: z.number().int().min(1).max(10).default(4) }).strict();
const pick = filters.extend({ random: z.boolean().optional(), id: text.optional() }).strict();
const string = { type: "string", minLength: 1 };
const properties = {
  query: { ...string, description: "Subject, character, show or reaction, e.g. 'cat', 'The Office', 'high five'." },
  emotion: { ...string, description: "Mood filter. " + emotionNames.join(", ") + ". Common synonyms accepted." },
  excludeIds: { type: "array", items: string, description: "Skip previously used GIF IDs." },
  visualOnly: { type: "boolean", description: "Only clips with sampled-frame annotations." },
};

function result(data: object): PluginToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}
function summary({ id, title, emotions, tags, visual }: GifEntry) {
  return { id, title, emotions, tags: tags.slice(0, 5), visual };
}
function selected(id: string, entry?: GifEntry) {
  return result({ ...(entry ? summary(entry) : { id }), reply: "```seam-gif\n" + id + "\n```" });
}

export function replyGifTools(library: () => ReplyGifLibrary | undefined): McpContribution[] {
  const common = {
    access: "read-only", authorization: "user",
    available: () => !!library(),
  } as const;
  const call = async (kind: "search" | "pick", args: Readonly<Record<string, unknown>>) => {
    const parsed = (kind === "pick" ? pick : search).safeParse(args);
    if (!parsed.success) throw invalidArgumentError(new Error(parsed.error.message));
    const input = parsed.data;
    const gifs = library()!;
    if ("id" in input && input.id) {
      if (Object.keys(args).length !== 1) throw invalidArgumentError(new Error("Use id alone to reuse a specific GIF."));
      return gifs.url(input.id) ? selected(input.id) : result({ matches: 0, reason: "Unknown or removed GIF ID." });
    }
    const emotion = input.emotion && emotionFor(input.emotion);
    if (input.emotion && !emotion) throw invalidArgumentError(new Error("Unknown emotion. Try " + emotionNames.join(", ") + "."));
    try {
      if (!("limit" in input) && !input.query && !emotion && !input.visualOnly && input.random !== false) {
        const id = gifs.randomId(input.excludeIds);
        return id ? selected(id) : result({ matches: 0, reason: "All GIFs excluded." });
      }
      const entries = await gifs.search({ ...input, emotion });
      if ("limit" in input) return result({ matches: entries.length, results: entries.slice(0, input.limit).map(summary) });
      if (!entries.length) return result({ matches: 0, reason: "No matching GIF. Try fewer terms or a different emotion." });
      const random = input.random ?? !input.query;
      const entry = entries[random ? Math.floor(Math.random() * entries.length) : 0]!;
      return selected(entry.id, entry);
    } catch (err) {
      return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
    }
  };
  return [
    { ...common, descriptor: {
      name: "gif_search", description: "Browse ranked curated GIFs without posting. Filters intersect. Use a result ID in a seam-gif block at the end of the reply.",
      inputSchema: { type: "object", additionalProperties: false, properties: {
        ...properties, limit: { type: "integer", minimum: 1, maximum: 10, default: 4 },
      } },
    }, instruction: "gif_search({query, emotion?, limit?}) lists GIF choices without posting.",
    handle: ({ args }) => call("search", args) },
    { ...common, descriptor: {
      name: "gif_pick", description: "Select one curated GIF for a reply. Random by default or by emotion, best match for a query. Put the returned reply block at the very end of the response, after all text.",
      inputSchema: { type: "object", additionalProperties: false, properties: {
        ...properties, random: { type: "boolean", description: "Randomize among matching GIFs even with a query." },
        id: { ...string, description: "Exact ID from gif_search. Use alone." },
      } },
    }, instruction: "gif_pick({}) picks randomly. Add emotion, query, random or excludeIds. Only when a GIF is wanted, put its reply block at the very end of your message.",
    handle: ({ args }) => call("pick", args) },
  ];
}

export function replyGifFence(library: () => ReplyGifLibrary | undefined): FenceContribution {
  return {
    tag: "seam-gif",
    instruction: "To show a selected GIF, put just its returned ID in a seam-gif fenced block at the very end of your message, after all text. It posts where the block is.",
    async handle({ fence, output }, { logger }) {
      const url = library()?.url(fence.content.trim());
      if (!url) return output.sendText("That GIF is no longer available in the catalog.");
      if (output.sendImage) {
        try { return await output.sendImage(url); }
        catch (err) { logger.warn({ err }, "reply GIF embed failed, using link"); }
      }
      await output.sendText(url);
    },
  };
}
