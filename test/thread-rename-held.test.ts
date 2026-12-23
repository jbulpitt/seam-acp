import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { NAMING_PARENT, namingFixture } from "./plugin-naming-fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

// Discord's limit as discord.js shows it: the rename call simply does not resolve for minutes.
async function heldRename() {
  const h = await namingFixture();
  cleanups.push(h.close);
  const record = await h.create();
  let release!: () => void;
  const window = new Promise<void>(resolve => { release = resolve; });
  h.renameThread.mockClear();
  h.renameThread.mockImplementationOnce(async (channel, name) => { await window; h.names.set(channel.id, name); });
  const role = async (value: string) => {
    const row = h.store.get(record.id)!;
    h.store.upsert({ ...row, configJson: h.store.writeConfig({ ...h.store.readConfig(row), role: value }) });
    await h.orchestrator.flushIdentityEffects(record.id);
  };
  const prefix = () => h.store.get(record.id)!.namePrefix;
  const renameTool = async (name: string) => (await h.host.mcp.dispatch("rename_thread",
    { threadId: "thread", parentId: NAMING_PARENT, platform: "discord", args: { name } } as never)).content[0]!.text;
  const title = () => h.names.get("thread")!;
  const show = () => h.orchestrator.presentThreadConfigurationChange(h.store.get(record.id)!, h.store.get(record.id)!, {
    ok: true, sessionReset: false, runtimeReloaded: false, warnings: [], threadIdentityUpdated: true,
    applied: { agent: "codex", model: "gpt-6.1-sol", effort: "auto", role: "qa", location: "local" },
    changes: Object.fromEntries(["agent", "model", "effort", "role", "disableThreadPrefix", "fastMode"]
      .map(field => [field, { before: "same", after: "same", changed: false }])),
  } as never);
  return { ...h, record, role, prefix, release, renameTool, title, show };
}

describe("a thread rename Discord is holding", () => {
  it("does not hold the caller, sends only the newest name, and stores its prefix once it lands", async () => {
    const h = await heldRename();
    const title = h.names.get("thread");
    const prefix = h.prefix();
    await h.role("qa");
    await h.role("worker");
    await h.role("orchestrator");
    // Still the old title, and the stored prefix still matches it, so a restart here loses nothing.
    expect(h.names.get("thread")).toBe(title);
    expect(h.prefix()).toBe(prefix);

    h.release();
    await vi.waitFor(() => expect(h.names.get("thread")).toMatch(/🪄.*my task$/u));
    expect(h.renameThread.mock.calls.map(([, name]) => name)).toEqual([expect.stringContaining("🧪"), expect.stringContaining("🪄")]);
    expect(h.names.get("thread")!.startsWith(h.prefix()!)).toBe(true);
  }, 30_000);

  it("says the title will follow, and a later change keeps the newest base name", async () => {
    const h = await heldRename();
    await h.role("qa");
    const { reply, editReply } = await h.slash("rename", { "role-name": true });
    expect(JSON.stringify([...reply.mock.calls, ...editReply.mock.calls])).toContain("when Discord allows it");

    expect(await h.show()).toMatchObject({ threadIdentityUpdated: false, threadTitlePending: true });
    await h.role("orchestrator");
    h.release();
    // The base asked for last is "qa", though Discord still showed "my task" when the role changed again.
    await vi.waitFor(() => expect(h.names.get("thread")).toMatch(/🪄.* qa$/u));
  }, 30_000);

  it("keeps the thread managed when rename_thread arrives before the wait is up", async () => {
    const h = await heldRename();
    const changing = h.role("qa");
    await vi.waitFor(() => expect(h.renameThread).toHaveBeenCalled());
    expect(await h.renameTool("new base")).toContain("when Discord allows it");
    await changing;
    h.release();
    await vi.waitFor(() => expect(h.title()).toMatch(/🧪.* new base$/u));
    expect(h.title().startsWith(h.prefix()!)).toBe(true);
  }, 30_000);

  it("saves the prefix of each title that lands, so a restart in between leaves them matching", async () => {
    const h = await heldRename();
    let releaseNewest!: () => void;
    const second = new Promise<void>(resolve => { releaseNewest = resolve; });
    h.renameThread.mockImplementationOnce(async (channel, name) => { await second; h.names.set(channel.id, name); });
    await h.role("qa");
    await h.role("orchestrator");
    h.release();
    await vi.waitFor(() => expect(h.renameThread).toHaveBeenCalledTimes(2));
    expect(h.title()).toContain("🧪");
    expect(h.title().startsWith(h.prefix()!)).toBe(true);
    releaseNewest();
    await vi.waitFor(() => expect(h.title()).toContain("🪄"));
    expect(h.title().startsWith(h.prefix()!)).toBe(true);
  }, 30_000);
});

describe("a thread rename Discord refuses", () => {
  it("saves no prefix and does not call the thread renamed", async () => {
    const h = await heldRename();
    const title = h.title();
    const prefix = h.prefix();
    h.renameThread.mockReset().mockImplementation((async () => false) as never);
    expect(await h.renameTool("new base")).toContain("refused");
    await h.role("qa");
    expect(h.title()).toBe(title);
    expect(h.prefix()).toBe(prefix);
    expect(await h.show()).toMatchObject({ threadIdentityUpdated: false, threadTitlePending: false,
      warning: expect.stringContaining("Discord refused the thread rename") });
  });

  it("is reported by the Discord adapter instead of only logged", async () => {
    const adapter = Object.assign(Object.create(DiscordAdapter.prototype), {
      logger: pino({ level: "silent" }), client: { channels: { fetch: async () => { throw new Error("Missing Permissions"); } } },
    }) as DiscordAdapter;
    expect(await adapter.renameThread({ platform: "discord", id: "thread" }, "name")).toBe(false);
  });
});
