import { SnowflakeUtil } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import { multiplexChatAdapters } from "../packages/core/src/platforms/google-chat/multiplex.js";

const id = (ms: number) => SnowflakeUtil.generate({ timestamp: ms }).toString();
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function restartHarness() {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-platform-catchup-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(path.join(dir, "test.db"));
  cleanups.push(() => store.close());
  const logger = { child: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  logger.child.mockReturnValue(logger);
  const discord = new DiscordAdapter({ logger: logger as any,
    config: { DISCORD_ALLOWED_USER_IDS: new Set(["human"]), DISCORD_USER_NAMES: new Map() } as any });
  const since = Date.parse("2026-10-10T21:00:00Z");
  const after = id(since), older = id(since - 1_000), missed = id(since + 1_000);
  const busyFetch = vi.fn(async () => new Map([[missed, { id: missed, author: { id: "human", bot: false } }]]));
  const threads = new Map([["discord-thread", { id: "discord-thread", lastMessageId: missed, messages: { fetch: busyFetch } }]]);
  const fetchActiveThreads = vi.fn(async () => ({ threads }));
  (discord as any).client = { guilds: { cache: new Map([["guild", { id: "guild", channels: { fetchActiveThreads } }]]) } };
  const handled: string[] = [];
  (discord as any).handleMessage = vi.fn(async (message: { id: string }) => { handled.push(message.id); });
  const googleRequest = vi.fn();
  const chat = new GoogleChatAdapter({ api: { request: googleRequest }, subscription: "projects/test/subscriptions/events",
    allowedUserIds: new Set(["users/human"]), defaultCwd: "/synthetic", logger: logger as any });
  const adapter = multiplexChatAdapters([discord, chat]);
  const admit = (platform: string, messageId: string, createdUtc = new Date(since).toISOString()) => {
    const channelRef = platform === "discord" ? "discord-thread" : "AAA.TTT";
    store.admitInbound({ platform, messageId, channelRef, sessionRecordId: `${platform}:${channelRef}`,
      authorId: "human", text: "already admitted", createdUtc });
  };
  const run = (after?: string | null) => Orchestrator.prototype.catchUpAfterRestart.call({ store, adapter, logger } as unknown as Orchestrator, after);
  return { store, adapter, discord, chat, logger, threads, after, older, missed, since, admit, run, busyFetch, handled, fetchActiveThreads, googleRequest };
}

describe("restart catch-up platform ownership", () => {
  it.each(["queue", "interrupt"])("handles downtime messages after a newer %s interaction admission", async action => {
    const h = restartHarness();
    h.admit("discord", h.after);
    h.admit("discord", `${action}_${id(h.since + 2_000)}`, new Date(h.since + 2_000).toISOString());
    const rows = h.store.listInboundNonterminal();

    await expect(h.run()).resolves.toBeUndefined();

    expect(h.busyFetch).toHaveBeenCalledExactlyOnceWith({ after: h.after, limit: 100 });
    expect(h.handled).toEqual([h.missed]);
    expect(h.store.listInboundNonterminal()).toEqual(rows);
  });

  it("does not use a synthetic interaction as a cutoff when no Discord message was admitted", async () => {
    const h = restartHarness();
    h.admit("discord", `queue_${h.after}`);
    h.admit("discord", `interrupt_${h.missed}`);

    await expect(h.run()).resolves.toBeUndefined();

    expect(h.fetchActiveThreads).not.toHaveBeenCalled();
    expect(h.handled).toEqual([]);
  });

  it("replays Discord downtime messages after the newest Discord admission, not a newer Chat hash", async () => {
    const h = restartHarness();
    h.admit("discord", h.after);
    // An older Discord delivery may be admitted later; the snowflake still owns the cutoff.
    h.admit("discord", h.older, new Date(h.since + 2_000).toISOString());
    h.admit("google-chat", "gchat_xPmG7_abcdefghijklmnopqrstuvwxyz0123456789", new Date(h.since + 3_000).toISOString());
    const rows = h.store.listInboundNonterminal();

    await expect(h.run()).resolves.toBeUndefined();

    expect(h.busyFetch).toHaveBeenCalledExactlyOnceWith({ after: h.after, limit: 100 });
    expect(h.handled).toEqual([h.missed]);
    expect(h.store.listInboundNonterminal()).toEqual(rows);
    expect(h.googleRequest).not.toHaveBeenCalled();
  });

  it("does not let a higher numeric ID on another platform silently skip Discord downtime messages", async () => {
    const h = restartHarness();
    h.admit("discord", h.after);
    h.admit("google-chat", id(h.since + 10_000));

    await h.run();

    expect(h.busyFetch).toHaveBeenCalledExactlyOnceWith({ after: h.after, limit: 100 });
    expect(h.handled).toEqual([h.missed]);
  });

  it("does not invent a Discord cutoff when only Chat has been admitted", async () => {
    const h = restartHarness();
    h.admit("google-chat", "gchat_xPmG7_abcdefghijklmnopqrstuvwxyz0123456789");

    await expect(h.run()).resolves.toBeUndefined();

    expect(h.fetchActiveThreads).not.toHaveBeenCalled();
    expect(h.busyFetch).not.toHaveBeenCalled();
    expect(h.handled).toEqual([]);
  });

  it("leaves Chat catch-up to Pub/Sub redelivery without attempting history polling", async () => {
    const h = restartHarness();
    h.admit("discord", h.after);
    h.admit("google-chat", "gchat_xPmG7_abcdefghijklmnopqrstuvwxyz0123456789");
    const adapter = multiplexChatAdapters([h.chat, h.adapter]);

    await expect(Orchestrator.prototype.catchUpAfterRestart.call({ store: h.store, adapter,
      logger: { info: vi.fn() } } as unknown as Orchestrator)).resolves.toBeUndefined();

    expect(h.fetchActiveThreads).not.toHaveBeenCalled();
    expect(h.googleRequest).not.toHaveBeenCalled();
  });

  it("records the underlying listing error and the failed server count", async () => {
    const h = restartHarness();
    h.admit("discord", h.after);
    const cause = new Error("Discord unavailable while listing active threads");
    h.fetchActiveThreads.mockRejectedValueOnce(cause);

    await expect(h.run()).resolves.toBeUndefined();
    expect(h.logger.warn).toHaveBeenCalledWith({ err: cause, guildId: "guild" }, expect.any(String));
    expect(h.logger.info).toHaveBeenCalledWith({ found: 0, failedThreads: 0, failedGuilds: 1 }, expect.any(String));
  });
});

describe("DiscordAdapter.catchUpMessagesAfter (#653)", () => {
  it("fetches only threads with newer messages and replays them oldest first", async () => {
    const logger = { child: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    logger.child.mockReturnValue(logger);
    const adapter = new DiscordAdapter({
      config: { DISCORD_ALLOWED_USER_IDS: new Set(["human"]), DISCORD_USER_NAMES: new Map() } as any,
      logger: logger as any,
    });
    const since = Date.parse("2026-09-25T15:21:49Z");
    const early = id(since + 2_000);
    const late = id(since + 9_000);
    const quietFetch = vi.fn();
    const busyFetch = vi.fn(async () => new Map([
      [late, { id: late, author: { id: "human", bot: false } }],
      [id(since + 5_000), { id: id(since + 5_000), author: { id: "bot", bot: true } }],
      [early, { id: early, author: { id: "human", bot: false } }],
    ]));
    const threads = new Map([
      ["quiet", { lastMessageId: id(since - 60_000), messages: { fetch: quietFetch } }],
      ["busy", { lastMessageId: late, messages: { fetch: busyFetch } }],
    ]);
    (adapter as any).client = {
      guilds: { cache: new Map([["g", { channels: { fetchActiveThreads: async () => ({ threads }) } }]]) },
    };
    const handled: string[] = [];
    (adapter as any).handleMessage = vi.fn(async (msg: { id: string }) => { handled.push(msg.id); });

    const after = id(since);
    const found = await adapter.catchUpMessagesAfter(after);

    expect(found).toBe(2);
    expect(quietFetch).not.toHaveBeenCalled();
    expect(busyFetch).toHaveBeenCalledWith({ after, limit: 100 });
    expect(handled).toEqual([early, late]);
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe("restart catch-up isolation and progress (#1281)", () => {
  it("continues to another thread after a fetch fails, preserving the cause and counts", async () => {
    const h = restartHarness();
    const cause = new Error("Missing Access for one thread");
    h.threads.set("failed", { id: "failed", lastMessageId: h.missed,
      messages: { fetch: vi.fn().mockRejectedValue(cause) } });
    h.fetchActiveThreads.mockResolvedValue({ threads: new Map([...h.threads].reverse()) });

    await expect(h.discord.catchUpMessagesAfter(h.after)).resolves.toBe(1);

    expect(h.handled).toEqual([h.missed]);
    expect(h.logger.warn).toHaveBeenCalledWith({ err: cause, guildId: "guild", threadId: "failed" }, expect.any(String));
    expect(h.logger.info).toHaveBeenCalledWith({ found: 1, failedThreads: 1, failedGuilds: 0 }, expect.any(String));
  });

  it("handles a fast thread without waiting for a slow thread's read", async () => {
    const h = restartHarness();
    const held = deferred();
    const slowFetch = vi.fn(async () => { await held.promise; return new Map(); });
    h.fetchActiveThreads.mockResolvedValue({ threads: new Map([
      ["slow", { id: "slow", lastMessageId: h.missed, messages: { fetch: slowFetch } }],
      ...h.threads,
    ]) });
    const scan = h.discord.catchUpMessagesAfter(h.after);
    try {
      await vi.waitFor(() => expect(h.handled).toEqual([h.missed]));
      expect(slowFetch).toHaveBeenCalledOnce();
    } finally {
      held.resolve();
      await scan;
    }
  });

  it("delivers each completed page oldest first before another thread finishes", async () => {
    const h = restartHarness();
    const late = id(h.since + 3_000);
    h.busyFetch.mockResolvedValue(new Map([
      [late, { id: late, author: { id: "human", bot: false } }],
      [h.missed, { id: h.missed, author: { id: "human", bot: false } }],
    ]));
    h.threads.get("discord-thread")!.lastMessageId = late;
    const held = deferred();
    h.threads.set("slow", { id: "slow", lastMessageId: late,
      messages: { fetch: vi.fn(async () => { await held.promise; return new Map(); }) } });
    const scan = h.discord.catchUpMessagesAfter(h.after);
    try {
      await vi.waitFor(() => expect(h.handled).toEqual([h.missed, late]));
    } finally {
      held.resolve();
      await scan;
    }
  });

  it("continues with another server after active-thread listing fails", async () => {
    const h = restartHarness();
    const cause = new Error("Discord unavailable for one server");
    const failedList = vi.fn().mockRejectedValue(cause);
    (h.discord as any).client.guilds.cache = new Map([
      ["failed-guild", { id: "failed-guild", channels: { fetchActiveThreads: failedList } }],
      ["guild", { id: "guild", channels: { fetchActiveThreads: h.fetchActiveThreads } }],
    ]);

    await expect(h.discord.catchUpMessagesAfter(h.after)).resolves.toBe(1);

    expect(h.handled).toEqual([h.missed]);
    expect(h.logger.warn).toHaveBeenCalledWith({ err: cause, guildId: "failed-guild" }, expect.any(String));
    expect(h.logger.info).toHaveBeenCalledWith({ found: 1, failedThreads: 0, failedGuilds: 1 }, expect.any(String));
  });

  it("keeps at most five thread reads in flight", async () => {
    const h = restartHarness();
    const held = deferred();
    let active = 0, peak = 0, reads = 0;
    h.threads.clear();
    for (let n = 0; n < 8; n++) h.threads.set(`thread-${n}`, { id: `thread-${n}`, lastMessageId: h.missed,
      messages: { fetch: vi.fn(async () => {
        reads++;
        peak = Math.max(peak, ++active);
        await held.promise;
        active--;
        return new Map();
      }) } });
    const scan = h.discord.catchUpMessagesAfter(h.after);
    try {
      await vi.waitFor(() => expect(active).toBe(5));
      expect(reads).toBe(5);
    } finally {
      held.resolve();
      await scan;
    }
    expect(peak).toBe(5);
    expect(reads).toBe(8);
    expect(active).toBe(0);
  });

  it("pages beyond one hundred bot messages to the later person's message", async () => {
    const h = restartHarness();
    const first = new Map(Array.from({ length: 100 }, (_, n) => {
      const messageId = id(h.since + (n + 1) * 1_000);
      return [messageId, { id: messageId, author: { id: "bot", bot: true } }] as const;
    }).reverse());
    const cursor = [...first.keys()][0]!;
    const human = id(h.since + 101_000);
    h.threads.get("discord-thread")!.lastMessageId = human;
    h.busyFetch.mockResolvedValueOnce(first).mockResolvedValueOnce(new Map([
      [human, { id: human, author: { id: "human", bot: false } }],
    ]));

    await expect(h.discord.catchUpMessagesAfter(h.after)).resolves.toBe(1);

    expect(h.busyFetch.mock.calls).toEqual([[{ after: h.after, limit: 100 }], [{ after: cursor, limit: 100 }]]);
    expect(h.handled).toEqual([human]);
  });

  it("filters old messages, disallowed people and bot replies on every page", async () => {
    const h = restartHarness();
    const stranger = id(h.since + 2_000), bot = id(h.since + 3_000);
    h.busyFetch.mockResolvedValue(new Map([
      [bot, { id: bot, author: { id: "bot", bot: true } }],
      [stranger, { id: stranger, author: { id: "stranger", bot: false } }],
      [h.missed, { id: h.missed, author: { id: "human", bot: false } }],
      [h.older, { id: h.older, author: { id: "human", bot: false } }],
    ]));

    await expect(h.discord.catchUpMessagesAfter(h.after)).resolves.toBe(1);
    expect(h.handled).toEqual([h.missed]);
  });

  it("uses the pre-gateway cutoff even if a newer message was admitted live", async () => {
    const h = restartHarness();
    h.admit("discord", h.after);
    const readCutoff = vi.spyOn(h.store, "newestInboundMessageId");
    const beforeGateway = h.store.newestInboundMessageId("discord") ?? null;
    const live = id(h.since + 10_000);
    h.admit("discord", live);
    h.threads.get("discord-thread")!.lastMessageId = live;

    await h.run(beforeGateway);

    expect(h.busyFetch).toHaveBeenCalledExactlyOnceWith({ after: h.after, limit: 100 });
    expect(h.handled).toEqual([h.missed]);
    expect(readCutoff).toHaveBeenCalledTimes(1);
  });

  it("does not reread an absent pre-gateway cutoff after the first live admission", async () => {
    const h = restartHarness();
    const beforeGateway = h.store.newestInboundMessageId("discord") ?? null;
    h.admit("discord", h.after);

    await h.run(beforeGateway);

    expect(h.fetchActiveThreads).not.toHaveBeenCalled();
    expect(h.handled).toEqual([]);
  });
});
