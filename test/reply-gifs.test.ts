import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { SeamMcpServer, type SeamMcpServerDeps } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { StreamingMessageRenderer } from "../packages/core/src/core/streaming-message-renderer.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { renderGoogleChatPanel } from "../packages/core/src/platforms/google-chat/card-renderer.js";
import { CardGifCatalog, DEFAULT_GIF_MANIFEST_URL } from "../packages/core/src/plugins/card-visuals/card-gifs.js";
import { ReplyGifLibrary } from "../packages/core/src/plugins/card-visuals/gif-library.js";
import { emotionNames } from "../packages/core/src/plugins/card-visuals/gif-tags.js";
import reviewed from "../packages/core/src/plugins/card-visuals/gif-visual.json" with { type: "json" };
import { visualHost } from "./plugin-card-visuals-fixture.js";

const logger = pino({ level: "silent" });
const close: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of close.splice(0).reverse()) await stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const url = (id: string) => "https://images.test/klipy-" + id + ".gif";
const clips = [
  ["9007199254740993", "Happy Corgi Dancing"],
  ["2", "Cat Celebrating"],
  ["3", "Cat"],
  ["4", "Michael Scott's Shrug"],
  ["5", "No Thank You"],
  ["6", "Not Impressed"],
  ["7", "Thank you"],
  ["1002723424595766", "Kitten"],
] as const;
const urls = clips.map(([id]) => url(id));
const metadata = Object.fromEntries(clips.map(([id, title]) => [id, { status: "uploaded", title, url: url(id) }]));
const channel = { platform: "discord", id: "here" };
const session = { id: "discord:here", channelRef: "here", platform: "discord", agentId: "codex", acpSessionId: "acp" };

async function fixture() {
  const real = globalThis.fetch;
  const reads: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    reads.push(String(input));
    if (String(input) === DEFAULT_GIF_MANIFEST_URL) return Response.json({ gifs: urls });
    if (String(input) === new URL("state/index.json", DEFAULT_GIF_MANIFEST_URL).href) return Response.json(metadata);
    throw new Error("Unexpected network request");
  });
  const host = await visualHost();
  close.push(() => host.dispose());
  await host.jobs.startAfterAdmission(Promise.resolve());
  await host.jobs.drain();
  const server = new SeamMcpServer({ logger, resolveSession: token => token === "here" ? session : undefined,
    pluginTools: host.mcp } as SeamMcpServerDeps);
  await server.start();
  close.push(() => server.stop());
  const rpc = async (name?: string, args: object = {}) => {
    const res = await real(`http://127.0.0.1:${server.port}/mcp`, { method: "POST",
      headers: { "content-type": "application/json", "x-seam-session": "here" },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: name ? "tools/call" : "tools/list",
        params: name ? { name, arguments: args } : {} }) });
    return await res.json() as any;
  };
  const call = async (name: string, args: object = {}) => (await rpc(name, args)).result.structuredContent;
  const visible: string[] = [];
  const adapter = {
    sendPanel: vi.fn(async (_: unknown, panel: any) => { visible.push(panel.imageUrl); }),
    sendMessage: vi.fn(async (_: unknown, text: string) => { visible.push(text); }),
  };
  const orch = Object.assign(Object.create(Orchestrator.prototype), { adapter, fences: host.fences });
  return { rpc, call, reads, visible, adapter, orch };
}

describe("on-demand GIF replies", () => {
  it("discovers the tools and picks a random clip without contacting the metadata service or posting", async () => {
    const f = await fixture();
    expect((await f.rpc()).result.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["gif_pick", "gif_search"]));
    const pick = await f.call("gif_pick");
    expect(urls).toContain(url(pick.id));
    expect(pick.reply).toBe("```seam-gif\n" + pick.id + "\n```");
    expect(f.reads).toEqual([DEFAULT_GIF_MANIFEST_URL]);
    expect(f.visible).toEqual([]);
  });

  it("ranks exact titles first, combines filters, and keeps IDs as strings", async () => {
    const f = await fixture();
    const [cats, dog] = await Promise.all([
      f.call("gif_search", { query: "cat", limit: 1 }),
      f.call("gif_pick", { query: "dancing dog", emotion: "joy" }),
    ]);
    expect(cats.matches).toBe(3);
    expect(cats.results.map((r: any) => r.id)).toEqual(["3"]);
    expect(dog).toMatchObject({ id: "9007199254740993", title: "Happy Corgi Dancing" });
    expect(f.reads).toHaveLength(2);
    expect(await f.call("gif_pick", { id: dog.id })).toEqual({ id: dog.id, reply: dog.reply });
    expect(await f.call("gif_pick", { query: "The Office shrug" })).toMatchObject({ id: "4" });
    expect(await f.call("gif_pick", { query: "cat", emotion: "happy" })).toMatchObject({ matches: 0 });
    expect(await f.call("gif_pick", { query: "thank you", random: true })).toMatchObject({ id: "7" });
    expect(await f.call("gif_search", { emotion: "impressed" })).toEqual({ matches: 0, results: [] });
    expect(await f.call("gif_pick", { emotion: "happy", excludeIds: [dog.id] })).toMatchObject({ matches: 0 });
    expect(await f.call("gif_pick", { query: "spaceship" })).toMatchObject({ matches: 0 });
  });

  it("can request just sampled-frame matches, including details absent from titles", async () => {
    const f = await fixture();
    expect(await f.call("gif_pick", { emotion: "confused", visualOnly: true })).toMatchObject({ title: "Kitten", visual: true });
    expect(await f.call("gif_pick", { query: "paw on mouth", visualOnly: true })).toMatchObject({ id: "1002723424595766" });
    expect(await f.call("gif_pick", { query: "dog", visualOnly: true })).toMatchObject({ matches: 0 });
    for (const [id, row] of Object.entries(reviewed)) {
      expect(id).toMatch(/^\d+$/);
      expect(row.tags.length).toBeGreaterThan(0);
      for (const emotion of row.emotions) expect(emotionNames).toContain(emotion);
    }
  });

  it("renders a persistent inline image once between prose chunks, independent of the status card", async () => {
    const f = await fixture();
    const { reply } = await f.call("gif_pick", { query: "cat celebrating" });
    const stream = new StreamingMessageRenderer(async text => { f.visible.push(text.trim()); }, {
      handleFence: async fence => { await f.orch.emitClosedFence(channel, fence, 1); return true; },
    });
    for (const chunk of ["Done!\n", reply.slice(0, 6), reply.slice(6), "\nNext."]) stream.feed(chunk);
    await stream.finalize();
    expect(f.visible).toEqual(["Done!", url("2"), "Next."]);
    const panel = f.adapter.sendPanel.mock.calls[0]![1];
    expect((DiscordAdapter as any).buildEmbed(panel).toJSON().image.url).toBe(url("2"));
    expect(renderGoogleChatPanel(panel, "demo").cardsV2[0]?.card.sections[0]?.widgets[0]).toMatchObject({ image: { imageUrl: url("2") } });
  });

  it("renders captured output with a separate delivery nonce and falls back to the chosen URL if embedding fails", async () => {
    const f = await fixture();
    const { reply } = await f.call("gif_pick", { id: "4" });
    f.adapter.sendPanel.mockRejectedValueOnce(new Error("unable to embed"));
    await f.orch.renderCapturedAgentText(channel, reply, vi.fn(), undefined, { nonce: "recorded", enforceNonce: true });
    expect(f.adapter.sendPanel.mock.calls[0]![2]).toMatchObject({ nonce: expect.any(String), enforceNonce: true });
    expect(f.adapter.sendPanel.mock.calls[0]![2].nonce).not.toBe("recorded");
    expect(f.visible).toEqual([url("4")]);
  });

  it("reports invalid arguments, and a missing ID never posts an unrelated clip", async () => {
    const f = await fixture();
    for (const args of [{ emotion: "made-up" }, { query: " " }, { id: "1", random: true }, { url: "https://example.org" }]) {
      expect((await f.rpc("gif_pick", args)).result.isError).toBe(true);
    }
    expect((await f.rpc("gif_search", { limit: 11 })).result.isError).toBe(true);
    expect(await f.call("gif_pick", { id: "123" })).toMatchObject({ matches: 0 });
    await f.orch.renderCapturedAgentText(channel, "```seam-gif\n123\n```", vi.fn());
    expect(f.adapter.sendPanel).not.toHaveBeenCalled();
    expect(f.visible[0]).toMatch(/no longer available/);
  });

  it("keeps old clips out of results after refresh and recovers from a metadata failure", async () => {
    let gifs = [url("2")];
    const catalog = new CardGifCatalog({ url: DEFAULT_GIF_MANIFEST_URL, logger, fetchImpl: async () => Response.json({ gifs }) });
    const lib = new ReplyGifLibrary(catalog);
    const fetch = vi.fn().mockResolvedValueOnce(new Response("", { status: 503 })).mockImplementation(async () => Response.json(metadata));
    vi.stubGlobal("fetch", fetch);
    await expect(lib.search({})).rejects.toThrow("empty");
    await catalog.refresh();
    await expect(lib.search({})).rejects.toThrow("503");
    expect(lib.randomId()).toBe("2");
    expect((await lib.search({})).map(e => e.id)).toEqual(["2"]);
    await catalog.refresh();
    await lib.search({});
    expect(fetch).toHaveBeenCalledTimes(2);
    gifs = [url("3")];
    await catalog.refresh();
    expect(lib.url("2")).toBeUndefined();
    expect((await lib.search({})).map(e => e.id)).toEqual(["3"]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("searches a custom manifest by filename without assuming it has the default curation index", async () => {
    const catalog = new CardGifCatalog({ url: "https://example.test/gifs.json", logger,
      fetchImpl: async () => Response.json({ gifs: ["https://images.test/hello-dog.gif"] }) });
    await catalog.refresh();
    const lib = new ReplyGifLibrary(catalog);
    const rows = await lib.search({ query: "dog" });
    expect(rows[0]?.title).toBe("hello dog");
    expect(lib.url(rows[0]!.id)).toBe("https://images.test/hello-dog.gif");
  });
});
