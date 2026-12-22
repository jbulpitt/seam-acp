import { setImmediate } from "node:timers/promises";
import { createHash } from "node:crypto";
import { CARD_GIF_BROWSER_UA, DEFAULT_GIF_MANIFEST_URL, type CardGifCatalog } from "./card-gifs.js";
import { describeGif, normalize, searchTerms } from "./gif-tags.js";
import reviewed from "./gif-visual.json" with { type: "json" };

interface Annotation { tags: string[]; emotions: string[] }
const annotations: Record<string, Annotation> = reviewed;

export interface GifEntry {
  id: string;
  title: string;
  url: string;
  tags: string[];
  emotions: string[];
  visual: boolean;
}

export interface GifFilter {
  query?: string;
  emotion?: string;
  excludeIds?: string[];
  visualOnly?: boolean;
}

function clipId(url: string): string {
  return url.match(/\/klipy-(\d+)\.gif$/)?.[1] ?? createHash("sha256").update(url).digest("hex").slice(0, 16);
}

/** Join by exact URL. Rejected, missing and stale index rows never add clips to the manifest. */
export async function buildGifIndex(urls: readonly string[], metadata: unknown, useAnnotations = true) {
  const titles = new Map<string, { title: string; query?: string }>();
  if (metadata && typeof metadata === "object") {
    for (const row of Object.values(metadata)) {
      if (row?.status === "uploaded" && typeof row.url === "string" && typeof row.title === "string") {
        const query = typeof row.query === "string" && !row.query.startsWith("trending") ? row.query : undefined;
        titles.set(row.url, { title: row.title.trim(), query });
      }
    }
  }
  const index = new Map<string, GifEntry>();
  for (const url of urls) {
    if (index.size && index.size % 200 === 0) await setImmediate();
    const id = clipId(url);
    const source = titles.get(url);
    const title = source?.title || url.split(/[?#]/)[0]!.split("/").pop()!.replace(/\.gif$/i, "").replace(/[-_]/g, " ");
    const visual = useAnnotations ? annotations[id] : undefined;
    const { tags, emotions } = describeGif(title, visual);
    if (source?.query && !tags.includes(source.query)) tags.push(source.query);
    index.set(id, { id, url, title, tags, emotions, visual: !!visual });
  }
  return index;
}

export class GifSearch {
  private readonly rows: { entry: GifEntry; title: string; keywords: string }[];
  constructor(entries: Iterable<GifEntry>) {
    this.rows = Array.from(entries, entry => ({
      entry,
      title: " " + normalize(entry.title) + " ",
      keywords: " " + normalize([...entry.tags, ...entry.emotions].join(" ")) + " ",
    }));
  }

  matches(filter: GifFilter): GifEntry[] {
    const { query = "", emotion, excludeIds = [], visualOnly } = filter;
    const terms = searchTerms(query);
    const phrase = " " + normalize(query) + " ";
    if (query && !phrase.trim()) return [];
    const excluded = new Set(excludeIds);
    const matches: { entry: GifEntry; score: number }[] = [];
    for (const { entry, title, keywords } of this.rows) {
      if (excluded.has(entry.id) || (visualOnly && !entry.visual) || (emotion && !entry.emotions.includes(emotion))) continue;
      let score = 0;
      if (query) {
        if (title.includes(" no" + phrase) || title.includes(" not" + phrase)) continue;
        if (title === phrase) score = 100;
        else if (title.includes(phrase)) score = 80;
        else {
          if (!terms.length) continue;
          const all = terms.every(([word, ...synonyms]) => {
            if (title.includes(" " + word + " ")) score += 5;
            else if (keywords.includes(" " + word + " ")) score += 4;
            else if (synonyms.some(s => keywords.includes(" " + s + " ") || title.includes(" " + s + " "))) score++;
            else return false;
            return true;
          });
          if (!all) continue;
        }
      }
      matches.push({ entry, score: score + Number(entry.visual) });
    }
    return matches.sort((a, b) => b.score - a.score).map(m => m.entry);
  }
}

/** The public curation index is fetched once on demand, never on the status-card path. */
export class ReplyGifLibrary {
  private snapshot?: readonly string[];
  private urls = new Map<string, string>();
  private pending?: Promise<GifSearch>;

  constructor(private readonly catalog: CardGifCatalog) {}

  private sync() {
    const urls = this.catalog.manifest;
    if (this.snapshot !== urls) {
      this.snapshot = urls;
      this.urls = new Map(urls.map(url => [clipId(url), url]));
      this.pending = undefined;
    }
  }

  randomId(excludeIds: string[] = []) {
    this.sync();
    if (!this.urls.size) throw new Error("GIF catalog is empty or still loading.");
    const exclude = new Set(excludeIds);
    const ids = [...this.urls.keys()].filter(id => !exclude.has(id));
    return ids[Math.floor(Math.random() * ids.length)];
  }

  url(id: string) {
    this.sync();
    return this.urls.get(id);
  }

  async search(filter: GifFilter): Promise<GifEntry[]> {
    this.sync();
    if (!this.urls.size) throw new Error("GIF catalog is empty or still loading.");
    const snapshot = this.catalog.manifest;
    const search = this.pending ??= this.load(snapshot).catch(error => {
      if (snapshot === this.snapshot) this.pending = undefined;
      throw error;
    });
    const index = await search;
    if (snapshot !== this.catalog.manifest) return this.search(filter);
    return index.matches(filter);
  }

  private async load(urls: readonly string[]) {
    const curated = this.catalog.url === DEFAULT_GIF_MANIFEST_URL;
    let metadata: unknown;
    if (curated) {
      const response = await fetch(new URL("state/index.json", this.catalog.url), {
        headers: { "user-agent": CARD_GIF_BROWSER_UA, accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error("GIF metadata fetch failed (HTTP " + response.status + ").");
      metadata = await response.json();
    }
    return new GifSearch((await buildGifIndex(urls, metadata, curated)).values());
  }
}
