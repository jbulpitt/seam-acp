import { Collection, MessageType } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { userQueueFixture, deferred } from "./helpers/user-message-queue.js";
import type { IncomingMessage } from "../packages/core/src/platforms/chat-adapter.js";
import { loadParkedAttachmentBytes } from "../packages/core/src/core/parked-prompts/attachments.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const wait = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 10 });
type Mode = "interrupt" | "queue" | "inbox";

async function fixture(mode: Mode = "interrupt") {
  const h = await userQueueFixture("discord", mode === "inbox");
  if (mode === "queue") h.host.setMessagesWhileBusy(h.channel, "queue");
  const runs: Promise<void>[] = [], releases: Array<() => void> = [];
  const logger = { child: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  logger.child.mockReturnValue(logger);
  const input = new DiscordAdapter({ logger: logger as any, config: {
    DISCORD_ALLOWED_USER_IDS: new Set(["42", "43"]), DISCORD_USER_NAMES: new Map(), threadPresets: new Map(),
  } as any });
  const fetch = vi.fn(async () => new Collection<string, any>());
  const thread = { id: h.channel.id, parentId: h.channel.parentId, name: "synthetic-thread",
    isThread: () => true, lastMessageId: "300", messages: { fetch } };
  (input as any).client = { user: { id: "bot" }, guilds: { cache: new Map([
    ["guild", { id: "guild", channels: { fetchActiveThreads: async () => ({ threads: new Map([[thread.id, thread]]) }) } }],
  ]) } };
  input.onMessage(message => {
    const run = (h.host as any).handleIncomingMessage(message) as Promise<void>;
    runs.push(run); return run;
  });
  const native = (id: string, text: string, attachments: IncomingMessage["attachments"] = [], type = MessageType.Default, authorId = "42") => ({
    id, content: text, type, channel: thread, author: { id: authorId, bot: false, username: authorId === "42" ? "Tester" : "OtherTester" },
    attachments: new Collection(attachments.map((a, n) => [String(n), { ...a, name: a.filename }])),
  });
  const replay = async (message: ReturnType<typeof native>) => {
    thread.lastMessageId = message.id;
    fetch.mockResolvedValue(new Collection([[message.id, message]]));
    await input.catchUpMessagesAfter("50");
  };
  cleanups.push(async () => {
    for (const release of releases) release();
    h.active.resolve(); await Promise.allSettled(runs); await h.close();
  });
  return { ...h, input, fetch, native, replay, runs, releases };
}

async function finish(h: Awaited<ReturnType<typeof fixture>>, queued: boolean) {
  h.active.resolve();
  if (queued) {
    await wait(() => expect(h.store.turnAttempts.list("pending").some(a => a.spec.kind === "parked")).toBe(true));
    await h.watcher.tick();
  }
  await wait(() => expect(h.host.isChannelBusy(h.channel)).toBe(false));
}

describe("Discord restart replay through real admission", () => {
  it.each<Mode>(["interrupt", "queue", "inbox"])("an older page waits behind newer live work in %s mode", async mode => {
    const h = await fixture(mode), reading = deferred(), release = deferred();
    h.releases.push(release.resolve);
    const missed = h.native("100", "MISSED_REQUEST");
    h.fetch.mockImplementationOnce(async () => {
      reading.resolve(); await release.promise; return new Collection([[missed.id, missed]]);
    });
    const scan = h.input.catchUpMessagesAfter("50");
    await reading.promise;
    await h.message("200", "NEWER_ACTIVE"); await h.began.promise;
    const elicitationCancel = vi.spyOn((h.host as any).elicitations, "cancelForSession");
    const actionCancel = vi.spyOn((h.host as any).actionCards, "cancelForSession");
    const generation = (h.host as any).channelGenerations.get(h.channel.id);
    release.resolve(); await scan;
    await wait(() => expect(h.store.getInbound("100")).not.toBeNull());

    expect(h.store.getInbound("200")?.state).toBe("running");
    expect(h.store.turnAttempts.get("inbound-200")?.state).toBe("active");
    expect(h.store.getInbound("100")?.preemptive).toBe(false);
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    expect(elicitationCancel).not.toHaveBeenCalled(); expect(actionCancel).not.toHaveBeenCalled();
    expect((h.host as any).channelGenerations.get(h.channel.id)).toBe(generation);
    expect(h.prompts).toHaveLength(1);
    expect(h.host.drainInbox(h.record)).toEqual([]);
    if (mode === "queue") expect(h.store.getParkedByChannel("discord", h.channel.id)?.prompt).toBe("MISSED_REQUEST");
    await finish(h, mode === "queue");

    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[0]).toContain("NEWER_ACTIVE"); expect(h.prompts[1]).toContain("MISSED_REQUEST");
    expect(h.store.turnAttempts.get("inbound-200")?.state).toBe("completed");
    // The thread is free as soon as the turn ends; its message row closes just after.
    await wait(() => expect(h.store.getInbound("100")?.state).toBe("completed"));
    expect(h.maxConcurrent()).toBe(1);
    expect(h.posted.filter(p => p.text === "SYNTHETIC_FINAL")).toHaveLength(2);
    await h.replay(missed); await Promise.all(h.runs);
    expect(h.prompts).toHaveLength(2);
  });

  it("still interrupts older running work when the replay has no newer admission", async () => {
    const h = await fixture();
    await h.message("100", "OLDER_ACTIVE"); await h.began.promise;
    await h.replay(h.native("200", "NORMAL_REPLACEMENT"));
    await wait(() => expect(h.prompts).toHaveLength(2));
    await finish(h, false);

    expect(h.router.abortTurn).toHaveBeenCalledOnce();
    expect(h.store.getInbound("200")?.preemptive).toBe(true);
    expect(h.store.turnAttempts.get("inbound-100")?.state).toBe("cancelled");
    expect(h.prompts[1]).toContain("NORMAL_REPLACEMENT"); expect(h.maxConcurrent()).toBe(1);
  });

  it.each<Mode>(["interrupt", "queue", "inbox"])("keeps normal %s behavior for two missed messages admitted in order", async mode => {
    const h = await fixture(mode);
    await h.replay(h.native("100", "FIRST_ACTIVE")); await h.began.promise;
    await h.replay(h.native("200", "SECOND_MISSED"));
    await wait(() => expect(h.store.getInbound("200")).not.toBeNull());
    if (mode === "interrupt") {
      await wait(() => expect(h.router.abortTurn).toHaveBeenCalledOnce());
      expect(h.store.getInbound("200")?.preemptive).toBe(true);
    } else {
      expect(h.router.abortTurn).not.toHaveBeenCalled();
      expect(h.prompts).toHaveLength(1);
      if (mode === "queue") expect(h.store.getParkedByChannel("discord", h.channel.id)?.prompt).toBe("SECOND_MISSED");
      else expect(h.host.drainInbox(h.record).map(row => row.body).join("\n")).toContain("SECOND_MISSED");
    }
    await finish(h, mode === "queue");
    expect(h.prompts).toHaveLength(mode === "inbox" ? 1 : 2);
  });

  it.each(["other-thread", "other-platform", "queue_999999", "interrupt_999999"])("does not mistake %s for newer real work in this thread", async other => {
    const h = await fixture();
    h.store.admitInbound({ messageId: other.startsWith("other-") ? "999999" : other,
      platform: other === "other-platform" ? "google-chat" : "discord",
      channelRef: other === "other-thread" ? "different-thread" : h.channel.id,
      sessionRecordId: h.record.id, authorId: "42", text: "OTHER_ADMISSION", preemptive: false,
      createdUtc: new Date().toISOString() });
    await h.message("100", "OLDER_ACTIVE"); await h.began.promise;
    await h.replay(h.native("200", "NORMAL_REPLACEMENT"));
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(h.router.abortTurn).toHaveBeenCalledOnce();
    expect(h.store.getInbound("200")?.preemptive).toBe(true);
  });

  it("does not replay a cancel command interaction as a prompt or cancel newer work", async () => {
    const h = await fixture();
    await h.message("200", "NEWER_ACTIVE"); await h.began.promise;
    await h.replay(h.native("100", "/seam cancel", [], MessageType.ChatInputCommand));
    await Promise.all(h.runs);
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    expect(h.store.getInbound("100")).toBeNull(); expect(h.prompts).toHaveLength(1);
    await finish(h, false);
    expect(h.prompts).toHaveLength(1);
  });

  it.each(["voice", "file"])("deduplicates catch-up while the live %s is being processed", async kind => {
    const h = await fixture(), began = deferred(), release = deferred();
    h.releases.push(release.resolve);
    const voice = kind === "voice";
    const attachment = { platform: "discord", filename: voice ? "voice-message.ogg" : "image.png",
      contentType: voice ? "audio/ogg" : "image/png", size: 4, url: "data:application/octet-stream;base64,Ynl0ZQ==" };
    const processing = voice ? vi.spyOn(h.host as any, "transcribeVoiceNotes").mockImplementation(async () => {
      began.resolve(); await release.promise;
      await h.output.sendMessage(h.channel, "Heard: SYNTHETIC_TRANSCRIPT"); return "SYNTHETIC_TRANSCRIPT";
    }) : h.output.downloadAttachment.mockImplementation(async () => { began.resolve(); await release.promise; return Buffer.from("byte"); });
    await h.message("100", "LIVE_CAPTION", "topic-a", [attachment]); await began.promise;
    await h.replay(h.native("100", "LIVE_CAPTION", [attachment]));
    await Promise.all(h.runs);
    expect(h.store.getInbound("100")).not.toBeNull(); expect(processing).toHaveBeenCalledOnce();
    release.resolve(); await finish(h, false);
    expect(h.prompts).toHaveLength(1);
    expect(h.posted.filter(p => p.text?.startsWith("Heard:"))).toHaveLength(voice ? 1 : 0);
  });

  it("serializes duplicate queued-file downloads before admission and posts one batch notice", async () => {
    const h = await fixture("queue"), began = deferred(), release = deferred();
    h.releases.push(release.resolve);
    await h.message("100", "FIRST_ACTIVE"); await h.began.promise;
    const download = vi.fn(async () => { began.resolve(); await release.promise; return new Response("byte"); });
    vi.stubGlobal("fetch", download);
    const attachment = { filename: "same.txt", contentType: "text/plain", size: 4, url: "https://synthetic.invalid/file" };
    const live = h.message("200", "ONE_CONTRIBUTION", "topic-a", [attachment]); await began.promise;
    await h.replay(h.native("200", "ONE_CONTRIBUTION", [attachment]));
    expect(h.store.getInbound("200")).toBeNull(); expect(download).toHaveBeenCalledOnce();
    release.resolve(); await live; await Promise.all(h.runs);
    const batch = h.store.getParkedByChannel("discord", h.channel.id)!;
    expect(batch.prompt).toBe("ONE_CONTRIBUTION"); expect(batch.attachments).toHaveLength(1);
    expect(h.posted.filter(p => p.panel?.title?.startsWith("⏳"))).toHaveLength(1);
    expect(download).toHaveBeenCalledOnce();
  });

  async function offlineBatch(mode: Mode) {
    const h = await fixture(mode);
    h.setReady(false); h.manager.start();
    const newer = { filename: "same.txt", contentType: "text/plain", size: 7, url: "data:text/plain;base64,Tl9CWVRFUw==" };
    const older = { ...newer, url: "data:text/plain;base64,TV9CWVRFUw==" };
    if (mode === "queue") {
      await h.host.submitUserMessage({ messageId: "200", channel: h.channel, authorId: "42", authorName: "Tester",
        authorIsBot: false, text: "NEWER_REQUEST", attachments: [newer], userMessageAction: "queue" });
    } else await h.message("200", "NEWER_REQUEST", "topic-a", [newer]);
    await wait(() => expect(h.store.getParkedByChannel("discord", h.channel.id)?.noticeMessageId).toBeTruthy());
    const first = h.store.getParkedByChannel("discord", h.channel.id)!;
    expect(first.kind).toBe(mode === "queue" ? "user_queue" : "bridge_offline");
    const notices = h.output.sendPanel.mock.calls.length;
    await h.replay(h.native("100", "MISSED_REQUEST", [older], MessageType.Default, "43"));
    await Promise.all(h.runs);

    expect((await loadParkedAttachmentBytes(h.dir, first.id, first.attachments[0]!, true))?.toString()).toBe("N_BYTES");
    const batch = h.store.getParkedByChannel("discord", h.channel.id)!;
    expect(batch).toMatchObject({ id: first.id, kind: first.kind, authorId: "42", authorName: "Tester",
      prompt: "[From Tester (id 42)]\nNEWER_REQUEST\n\n---\n\n[From OtherTester (id 43)]\nMISSED_REQUEST" });
    expect(batch.deliveryChannel).toEqual(first.deliveryChannel);
    expect(batch.attachments).toHaveLength(2);
    expect((await loadParkedAttachmentBytes(h.dir, batch.id, batch.attachments[1]!, true))?.toString()).toBe("M_BYTES");
    expect(h.store.getInbound("200")).toMatchObject({ state: "completed", authorId: "42", authorName: "Tester" });
    expect(h.store.getInbound("100")).toMatchObject({ state: "completed", authorId: "43", authorName: "OtherTester" });
    // The card moves below the message that joined.
    await h.moved();
    expect(h.output.sendPanel).toHaveBeenCalledTimes(notices + 1);
    expect(h.output.deleteMessage).toHaveBeenLastCalledWith(expect.objectContaining({ id: first.noticeMessageId }));
    expect(h.prompts).toEqual([]);

    h.setReady(true); await h.manager.drain();
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]!.split("NEWER_REQUEST")).toHaveLength(2);
    expect(h.prompts[0]!.split("MISSED_REQUEST")).toHaveLength(2);
    const transfers = h.hub.writeAttachment.mock.calls as unknown as Array<[string, string, string, Buffer]>;
    expect(transfers.map(call => call[3].toString())).toEqual(["N_BYTES", "M_BYTES"]);
    expect(new Set(transfers.map(call => call[2])).size).toBe(2);
    await h.manager.fireLocation("local"); await h.watcher.tick(); await h.replay(h.native("100", "MISSED_REQUEST", [older]));
    await Promise.all(h.runs);
    expect(h.prompts).toHaveLength(1); expect(h.hub.writeAttachment).toHaveBeenCalledTimes(2);
    expect(h.router.abortTurn).not.toHaveBeenCalled();
  }

  it.each<Mode>(["interrupt", "inbox"])("offline %s regression: keeps newer parked work and appends an older replay", offlineBatch);
  it("control (already passed): offline Queue appends to a user_queue row", () => offlineBatch("queue"));

  it.each<Mode>(["interrupt", "inbox"])("control (already passed): a genuinely newer offline message replaces parked work in %s mode", async mode => {
    const h = await fixture(mode);
    h.setReady(false); h.manager.start();
    const attachment = { filename: "old.txt", contentType: "text/plain", size: 3, url: "data:text/plain;base64,T0xE" };
    await h.message("100", "REPLACED_REQUEST", "topic-a", [attachment]);
    await wait(() => expect(h.store.getParkedByChannel("discord", h.channel.id)?.noticeMessageId).toBeTruthy());
    const old = h.store.getParkedByChannel("discord", h.channel.id)!;
    await h.replay(h.native("200", "NEWEST_REQUEST", [], MessageType.Default, "43"));
    await Promise.all(h.runs);
    const replacement = h.store.getParkedByChannel("discord", h.channel.id)!;
    expect(replacement.id).not.toBe(old.id);
    expect(replacement).toMatchObject({ prompt: "NEWEST_REQUEST", authorId: "43", attachments: [] });
    expect(await loadParkedAttachmentBytes(h.dir, old.id, old.attachments[0]!)).toBeNull();
    h.setReady(true); await h.manager.drain();
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1)); await h.watcher.tick();
    expect(h.prompts).toHaveLength(1); expect(h.prompts[0]).toContain("NEWEST_REQUEST");
    expect(h.prompts[0]).not.toContain("REPLACED_REQUEST");
  });
});
