import { testSessionRouter } from "./helpers/session-fixture.js";
import { acknowledgedHandler } from "./acknowledged-handler-fixture.js";
/**
 * #88: park one prompt per thread while its remote bridge is offline.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readdir } from "node:fs/promises";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { ParkedPromptManager } from "../packages/core/src/core/parked-prompts/manager.js";
import { queuedBatchActions } from "../packages/core/src/core/parked-prompts/controls.js";
import { dispatchDirs } from "../packages/core/src/core/dispatch/types.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";
import type { IncomingMessage } from "../packages/core/src/platforms/chat-adapter.js";

const silent = pino({ level: "silent" }) as unknown as Logger;

let dir: string;
let store: SessionStore;

const record = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "discord:thread-1",
  platform: "discord",
  channelRef: "thread-1",
  parentRef: "channel-1",
  agentId: "claude",
  acpSessionId: "acp-1",
  repoPath: "/repo",
  configJson: "{}",
  createdUtc: "2026-01-01T00:00:00.000Z",
  updatedUtc: "2026-01-01T00:00:00.000Z",
  ...over,
});

function userMsg(over: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    channel: { platform: "discord", id: "thread-1", parentId: "channel-1" },
    authorId: "user-1",
    authorName: "Alex",
    authorIsBot: false,
    text: "please keep going when you're back",
    raw: { id: "discord-msg" },
    ...over,
  };
}

function makeOrch(opts?: {
  ready?: boolean;
  getOrStartRuntime?: ReturnType<typeof vi.fn>;
  getThreadLiveState?: () => Promise<{ locked: boolean; archived: boolean } | undefined>;
  rpc?: ReturnType<typeof vi.fn>;
  hasRuntime?: () => boolean;
  abortTurn?: ReturnType<typeof vi.fn>;
}) {
  const getOrStartRuntime =
    opts?.getOrStartRuntime ??
    vi.fn(async () => {
      throw new Error("getOrStartRuntime must not run while the bridge is offline");
    });
  const abortTurn = opts?.abortTurn ?? vi.fn(async () => "idle");
  const killAll = vi.fn(async () => 0);
  const sent: string[] = [];
  const edited: string[] = [];
  const panels: Array<{ title?: string; description?: string }> = [];
  const router = testSessionRouter({
    listProfiles: () => [],
    ensureSessionRecord: (o: { channelRef: string }) =>
      record({ id: `discord:${o.channelRef}`, channelRef: o.channelRef }),
    getProfile: () => ({ id: "claude" }),
    getOrStartRuntime,
    hasRuntime: opts?.hasRuntime ?? (() => false),
    abortTurn,
    invalidate: vi.fn(async () => {}),
    killAll,
  });
  const threadPresets = new Map([["thread-1", { location: "mac" }]]);
  const orch = new Orchestrator({
    logger: silent,
    config: {
      DATA_DIR: dir,
      REPOS_ROOT: dir,
      TURN_TIMEOUT_SECONDS: 60,
      DEFAULT_MODEL: "default",
      threadPresets,
      bridgePresets: new Map([["mac", { id: "mac", shortName: "mac", emoji: "💻" }]]),
    } as any,
    adapter: {
      async sendMessage(_ch: unknown, text: string) {
        sent.push(text);
        return { channel: { platform: "discord", id: "thread-1" }, id: "notice-1" };
      },
      async sendPanel(_ch: unknown, panel: { title?: string; description?: string }) {
        panels.push(panel);
        sent.push(`${panel.title ?? ""} ${panel.description ?? ""}`.trim());
        // Every post is a new message, as on the real platforms.
        return { channel: { platform: "discord", id: "thread-1" }, id: `notice-${panels.length}` };
      },
      async deleteMessage() {},
      async editMessage(_ref: unknown, text: string) {
        edited.push(text);
      },
      async editPanel(_ref: unknown, panel: { title?: string; description?: string }) {
        edited.push(`${panel.title ?? ""} ${panel.description ?? ""}`.trim());
      },
      getThreadLiveState:
        opts?.getThreadLiveState ?? (async () => ({ locked: false, archived: false })),
    } as any,
    router: router as any,
    store,
    renderer: {} as any,
  });
  const ready = opts?.ready === true;
  const rpc = opts?.rpc ?? vi.fn(async () => ({ path: "/repo/.seam-attachments/note.txt" }));
  orch.setBridgeHub({
    isBridgeReady: (id: string) => ready && id === "mac",
    onBridgeReady: () => () => {},
    markSessionBridge: () => {},
    writeAttachment: rpc,
    rpc,
  } as any);
  return { orch, router, getOrStartRuntime, abortTurn, killAll, sent, edited, panels, rpc };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-parked-prompt-"));
  store = new SessionStore(path.join(dir, "test.db"));
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("park while remote bridge offline (#88)", () => {
  it("parks a user message without starting a runtime or mux timeout", async () => {
    const { orch, getOrStartRuntime, sent } = makeOrch({ ready: false });
    await (orch as any).handleIncomingMessage(userMsg());
    expect(getOrStartRuntime).not.toHaveBeenCalled();
    const row = store.getParkedByChannel("discord", "thread-1");
    expect(row?.prompt).toBe("please keep going when you're back");
    expect(row?.location).toBe("mac");
    expect(sent.join(" ")).toContain("⏳ Waiting for mac to reconnect");
  });

  it("sends the title as the message where there are no panels", async () => {
    const { orch, sent } = makeOrch({ ready: false });
    delete (orch as any).adapter.sendPanel;
    await (orch as any).handleIncomingMessage(userMsg());
    expect(sent).toContain("⏳ Waiting for mac to reconnect\n> please keep going when you're back");
  });

  it("skips oversized attachments and still parks the prompt", async () => {
    const { orch, sent } = makeOrch({ ready: false });
    await (orch as any).handleIncomingMessage(
      userMsg({
        attachments: [
          {
            filename: "huge.bin",
            contentType: "application/octet-stream",
            url: "https://cdn.example/huge.bin",
            size: 26 * 1024 * 1024,
          },
        ],
      })
    );
    const row = store.getParkedByChannel("discord", "thread-1");
    expect(row?.prompt).toBe("please keep going when you're back");
    expect(row?.attachments).toEqual([]);
    expect(sent.join(" ")).toMatch(/Skipped oversized/);
    expect(sent.join(" ")).toMatch(/huge\.bin/);
  });

  it("parks a local thread while its real bridge is offline", async () => {
    const { orch } = makeOrch({ ready: false });
    (orch as any).config.threadPresets = new Map();
    const inner = vi.fn(async () => {});
    (orch as any).handleIncomingMessageInner = inner;
    await (orch as any).handleIncomingMessage(userMsg());
    expect(store.getParkedByChannel("discord", "thread-1")).toMatchObject({ location: "local" });
    expect(inner).not.toHaveBeenCalled();
  });

  it("does not park when the bridge is already ready", async () => {
    const { orch } = makeOrch({ ready: true });
    const inner = vi.fn(async () => {});
    (orch as any).handleIncomingMessageInner = inner;
    await (orch as any).handleIncomingMessage(userMsg());
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("does not park a synthetic (no raw) message", async () => {
    const getOrStartRuntime = vi.fn(async () => {
      throw new Error("stop after getOrStartRuntime");
    });
    const { orch } = makeOrch({ ready: false, getOrStartRuntime });
    const msg = userMsg();
    delete msg.raw;
    await expect((orch as any).handleIncomingMessage(msg)).resolves.toBeUndefined();
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
  });

  it("replaces a previous parked prompt and cancels its notice", async () => {
    const { orch, edited } = makeOrch({ ready: false });
    await (orch as any).handleIncomingMessage(userMsg({ text: "first" }));
    const firstId = store.getParkedByChannel("discord", "thread-1")!.id;
    await (orch as any).handleIncomingMessage(userMsg({ text: "second" }));
    const second = store.getParkedByChannel("discord", "thread-1")!;
    expect(second.prompt).toBe("second");
    expect(second.id).not.toBe(firstId);
    expect(store.listParked()).toHaveLength(1);
    expect(edited.join(" ")).toMatch(/replaced by a newer waiting message/);
  });

  it("live user message after reconnect cancels the parked prompt (D2)", async () => {
    const { orch, edited } = makeOrch({ ready: false });
    await (orch as any).handleIncomingMessage(userMsg({ text: "parked" }));
    expect(store.getParkedByChannel("discord", "thread-1")).not.toBeNull();
    orch.setBridgeHub({
      isBridgeReady: () => true,
      onBridgeReady: () => () => {},
      markSessionBridge: () => {},
      rpc: vi.fn(),
    } as any);
    const inner = vi.fn(async () => {});
    (orch as any).handleIncomingMessageInner = inner;
    await (orch as any).handleIncomingMessage(userMsg({ text: "running now" }));
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    expect(inner).toHaveBeenCalledTimes(1);
    expect(edited.join(" ")).toMatch(/newer message is running/);
  });

  it("fireParked does not enqueue if a newer user message already took the thread", async () => {
    const { orch } = makeOrch({ ready: false });
    await (orch as any).handleIncomingMessage(userMsg({ text: "parked" }));
    const parked = store.getParkedByChannel("discord", "thread-1")!;
    orch.setBridgeHub({
      isBridgeReady: () => true,
      onBridgeReady: () => () => {},
      markSessionBridge: () => {},
      rpc: vi.fn(async () => ({ path: "/repo/file" })),
    } as any);
    (orch as any).handleIncomingMessageInner = vi.fn(async () => {});
    await (orch as any).handleIncomingMessage(userMsg({ text: "running now" }));
    await orch.fireParked(parked);
    const pending = await readdir(dispatchDirs(dir).pending).catch(() => []);
    expect(pending).toEqual([]);
  });

  it("cmdCancel on an idle thread with a parked prompt clears it and says so", async () => {
    const { orch } = makeOrch({ ready: false });
    await (orch as any).handleIncomingMessage(userMsg());
    expect(store.getParkedByChannel("discord", "thread-1")).not.toBeNull();
    let reply = "";
    await acknowledgedHandler({
      options: { getString: () => null, getBoolean: () => false },
      deferReply: async () => {},
      editReply: async (text: string | { content?: string }) => {
        reply = typeof text === "string" ? text : text.content ?? "";
      },
      reply: async () => {},
      channelId: "thread-1",
      channel: { parentId: "channel-1", isThread: () => true },
    }, acknowledged => (orch as any).cmdCancel(acknowledged));
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    expect(reply).toMatch(/Cancelled the waiting message\./);
  });

  it("cmdAbort force:true on an idle parked thread clears it and says so", async () => {
    const { orch } = makeOrch({ ready: false });
    await (orch as any).handleIncomingMessage(userMsg());
    let reply = "";
    await (orch as any).cmdAbort({
      options: { getString: () => null, getBoolean: () => true },
      reply: async (opts: { content?: string } | string) => {
        reply = typeof opts === "string" ? opts : (opts.content ?? "");
      },
      deferReply: async () => {},
      editReply: async () => {},
      channelId: "thread-1",
      channel: { parentId: "channel-1", isThread: () => true },
    });
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    expect(reply).toMatch(/Cancelled the waiting message\./);
  });

  it("cmdKill scope:all clears every parked row", async () => {
    store.upsertParked({
      id: "a",
      platform: "discord",
      channelRef: "t1",
      parentRef: null,
      location: "mac",
      kind: "bridge_offline",
      prompt: "one",
      authorId: "u",
      authorName: null,
      noticeMessageId: null,
      attachments: [],
      createdUtc: new Date().toISOString(),
    });
    store.upsertParked({
      id: "b",
      platform: "discord",
      channelRef: "t2",
      parentRef: null,
      location: "office",
      kind: "bridge_offline",
      prompt: "two",
      authorId: "u",
      authorName: null,
      noticeMessageId: null,
      attachments: [],
      createdUtc: new Date().toISOString(),
    });
    const { orch } = makeOrch({ ready: false });
    let reply = "";
    await acknowledgedHandler({
      deferReply: async () => {},
      editReply: async (text: string | { content?: string }) => {
        reply = typeof text === "string" ? text : text.content ?? "";
      },
    }, acknowledged => (orch as any).cmdKill(acknowledged));
    expect(store.listParked()).toEqual([]);
    expect(reply).toMatch(/Cancelled 2 waiting messages\./);
  });

  /** Parked for an away host, then joined: the row keeps no message count. */
  async function twoForAnAwayHost(orch: any) {
    await orch.handleIncomingMessage(userMsg({ text: "first" }));
    await orch.cmdQueue(queueIx("second").ix);
    expect(store.getParkedByChannel("discord", "thread-1")).toMatchObject({ prompt: "first\n\n---\n\nsecond" });
    expect(store.getParkedByChannel("discord", "thread-1")!.parts).toBeUndefined();
  }

  it.each([
    ["cmdCancel", { getString: () => null, getBoolean: () => false }],
    ["cmdKill", { getString: () => null, getBoolean: () => false }],
  ])("%s says messages, and no number, for a batch with no count", async (command, options) => {
    const { orch } = makeOrch({ ready: false });
    await twoForAnAwayHost(orch);
    let reply = "";
    await acknowledgedHandler({
      options,
      deferReply: async () => {},
      editReply: async (text: string | { content?: string }) => {
        reply = typeof text === "string" ? text : text.content ?? "";
      },
      reply: async () => {},
      channelId: "thread-1",
      channel: { parentId: "channel-1", isThread: () => true },
    }, acknowledged => (orch as any)[command](acknowledged));
    expect(reply).toMatch(/Cancelled the waiting messages\./);
    expect(reply).not.toMatch(/\d waiting/);
  });

  it.each([
    [1, "Cancelled the waiting message. Nothing else was changed."],
    [2, "Cancelled the waiting messages. Nothing else was changed."],
  ])("the waiting card's Cancel button names what it cancelled (%i)", async (count, text) => {
    const { orch } = makeOrch({ ready: false });
    if (count === 1) await (orch as any).handleIncomingMessage(userMsg());
    else await twoForAnAwayHost(orch);
    const batch = store.getParkedByChannel("discord", "thread-1")!;
    const cancel = queuedBatchActions(batch)[0]!.find(button => button.label === "Cancel")!;
    const replyEphemeral = vi.fn(async (_text: string) => {});
    await (orch as any).handleQueuedBatchComponent({ channel: userMsg().channel, interactionId: "press",
      messageId: batch.noticeMessageId, customId: cancel.customId, userId: "user-1", replyEphemeral });
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    expect(replyEphemeral.mock.calls.map(call => call[0])).toEqual([text]);
  });

  it("fire drops a Discord-locked thread and does not enqueue a dispatch", async () => {
    const { orch } = makeOrch({
      ready: true,
      getThreadLiveState: async () => ({ locked: true, archived: false }),
    });
    store.upsertParked({
      id: "park-locked",
      platform: "discord",
      channelRef: "thread-1",
      parentRef: "channel-1",
      location: "mac",
      kind: "bridge_offline",
      prompt: "hello",
      authorId: "u",
      authorName: null,
      noticeMessageId: null,
      attachments: [],
      createdUtc: new Date().toISOString(),
    });
    await orch.fireParked(store.getParked("park-locked")!);
    const pending = await readdir(dispatchDirs(dir).pending).catch(() => []);
    expect(pending).toEqual([]);
  });

  it("fire drops a deleted thread and does not enqueue a dispatch", async () => {
    const { orch } = makeOrch({
      ready: true,
      getThreadLiveState: async () => undefined,
    });
    store.upsertParked({
      id: "park-gone",
      platform: "discord",
      channelRef: "thread-1",
      parentRef: "channel-1",
      location: "mac",
      kind: "bridge_offline",
      prompt: "hello",
      authorId: "u",
      authorName: null,
      noticeMessageId: null,
      attachments: [],
      createdUtc: new Date().toISOString(),
    });
    await orch.fireParked(store.getParked("park-gone")!);
    const dirs = dispatchDirs(dir);
    const pending = await readdir(dirs.pending).catch(() => []);
    expect(pending).toEqual([]);
  });

  it("firing a parked prompt does not rebind the session's host (#1299)", async () => {
    const { orch } = makeOrch({ ready: true });
    const markSessionBridge = vi.fn();
    orch.setBridgeHub({
      isBridgeReady: () => true,
      onBridgeReady: () => () => {},
      markSessionBridge,
    } as any);
    store.upsertParked({
      id: "park-running",
      platform: "discord",
      channelRef: "thread-1",
      parentRef: "channel-1",
      location: "mac",
      kind: "bridge_offline",
      prompt: "go",
      authorId: "u",
      authorName: "Alex",
      noticeMessageId: "notice-1",
      attachments: [],
      createdUtc: new Date().toISOString(),
    });

    await orch.fireParked(store.getParked("park-running")!);

    // A running agent's host is bound by its runtime; firing leaves that alone.
    expect(markSessionBridge).not.toHaveBeenCalled();
  });

  it("fire enqueues a live parked dispatch that carries its file, unwritten", async () => {
    const rpc = vi.fn(async () => ({ path: "/Users/alex/proj/.seam-attachments/note.txt" }));
    const { orch } = makeOrch({ ready: true, rpc });
    const parkedDir = path.join(dir, "parked-attachments", "park-fire");
    fs.mkdirSync(parkedDir, { recursive: true });
    fs.writeFileSync(path.join(parkedDir, "note.txt"), "hi");
    store.upsertParked({
      id: "park-fire",
      platform: "discord",
      channelRef: "thread-1",
      parentRef: "channel-1",
      location: "mac",
      kind: "bridge_offline",
      prompt: "use the note",
      authorId: "u",
      authorName: "Alex",
      noticeMessageId: "notice-1",
      attachments: [{ filename: "note.txt", mime: "text/plain", size: 2 }],
      createdUtc: new Date().toISOString(),
    });
    await orch.fireParked(store.getParked("park-fire")!);
    expect(rpc).not.toHaveBeenCalled();
    const dirs = dispatchDirs(dir);
    const pending = await readdir(dirs.pending);
    expect(pending).toHaveLength(1);
    const spec = JSON.parse(fs.readFileSync(path.join(dirs.pending, pending[0]!), "utf8"));
    expect(spec.kind).toBe("parked");
    expect(spec.session).toBe("live");
    expect(spec.location).toBeUndefined();
    expect(spec.prompt).toBe("use the note");
    expect(spec.files).toEqual([{ filename: "note.txt", storageName: "note.txt", storageId: "park-fire" }]);
    expect(fs.existsSync(path.join(parkedDir, "note.txt"))).toBe(true);
  });

  it("leaves the row waiting when a move to a connected host is rolled back before admission", async () => {
    const { orch, edited } = makeOrch({ ready: true });
    store.upsertParked({
      id: "park-back", platform: "discord", channelRef: "thread-1", parentRef: "channel-1",
      location: "office", kind: "bridge_offline", prompt: "run me", authorId: "u", authorName: "Alex",
      noticeMessageId: "notice-1", attachments: [], createdUtc: new Date().toISOString(),
    });
    // The thread is on connected "mac" when the fire starts and back on offline "office" mid-fire.
    vi.spyOn(orch as any, "editParkedNotice").mockImplementationOnce(async () => {
      (orch as any).config.threadPresets.set("thread-1", { location: "office" });
    });
    await orch.fireParked(store.getParked("park-back")!);
    expect(store.getParked("park-back")).not.toBeNull();
    expect(store.turnAttempts.list("pending")).toEqual([]);
    expect(edited.join(" ")).toContain("⏳ Waiting for office to reconnect");
  });

  it("manager + ready event fires the parked row", async () => {
    const { orch } = makeOrch({ ready: false });
    await (orch as any).handleIncomingMessage(userMsg());
    expect(store.listParked()).toHaveLength(1);
    const listeners: Array<(id: string) => void> = [];
    let ready = false;
    const hub = {
      isBridgeReady: (id: string) => ready && id === "mac",
      onBridgeReady: (fn: (id: string) => void) => {
        listeners.push(fn);
        return () => {};
      },
      markSessionBridge: () => {},
      rpc: vi.fn(async () => ({ path: "/repo/file" })),
    };
    orch.setBridgeHub(hub as any);
    const done = new Promise<void>((resolve, reject) => {
      const m = new ParkedPromptManager({
        store,
        hub,
        logger: silent,
        onFire: async (p, consume) => {
          try {
            const result = await orch.fireParked(p, consume);
            resolve();
            return result;
          } catch (err) {
            reject(err);
          }
        },
      });
      m.start();
      void (async () => {
        await new Promise((r) => setImmediate(r));
        ready = true;
        listeners[0]!("mac");
      })();
      (orch as any)._parkedTestManager = m;
    });
    await done;
    (orch as any)._parkedTestManager.stop();
    expect(store.listParked()).toEqual([]);
    const dirs = dispatchDirs(dir);
    const pending = await readdir(dirs.pending);
    expect(pending.length).toBe(1);
  });
});

function queueIx(prompt: string, over: Record<string, unknown> = {}) {
  let reply = "";
  const ix = {
    options: {
      getString: (name: string) => (name === "prompt" ? prompt : null),
      getBoolean: () => false,
    },
    deferReply: async () => {},
    editReply: async (text: string) => {
      reply = text;
    },
    reply: async (opts: { content?: string } | string) => {
      reply = typeof opts === "string" ? opts : (opts.content ?? "");
    },
    channelId: "thread-1",
    channel: { parentId: "channel-1", isThread: () => true },
    user: { id: "user-1", username: "Alex", globalName: null },
    ...over,
  };
  return {
    ix,
    get reply() {
      return reply;
    },
  };
}

function insertBufferedVoice(): void {
  store.insertThreadVoiceSession({
    id: "tv_cancel_guard",
    platform: "discord",
    channelRef: "thread-1",
    parentRef: "channel-1",
    guildId: "guild-1",
    voiceChannelId: "vc-1",
    ownerUserId: "user-1",
    ownerName: "Alex",
    status: "ready",
    noticeMessageId: null,
    transmittedAudioMs: 0,
    createdUtc: "2026-08-27T12:00:00.000Z",
    updatedUtc: "2026-08-27T12:00:00.000Z",
    endedUtc: null,
    endReason: null,
  });
  store.appendThreadVoiceSegment({
    id: "tvs_cancel_guard",
    sessionId: "tv_cancel_guard",
    sequence: 1,
    authorId: "user-1",
    transcript: "must survive ACP cancellation",
    state: "pending",
    audioMs: 200,
    dispatchId: null,
    capturedStartedUtc: "start",
    capturedEndedUtc: "end",
    createdUtc: "2026-08-27T12:00:00.000Z",
    updatedUtc: "2026-08-27T12:00:00.000Z",
    error: null,
  });
}

function cancelIx() {
  return {
    options: { getString: () => null, getBoolean: () => false },
    deferReply: async () => {},
    editReply: async () => {},
    reply: async () => {},
    channelId: "thread-1",
    channel: { parentId: "channel-1", isThread: () => true },
  };
}

describe("Voice Console cancel coexistence", () => {
  it("plain cancel aborts ACP gracefully without cancelling VC speech or deleting buffered voice", async () => {
    insertBufferedVoice();
    const abortTurn = vi.fn(async () => "cancelled");
    const { orch } = makeOrch({ ready: true, abortTurn, hasRuntime: () => true });
    const cancelBindingSpeech = vi.fn(async () => {});
    orch.setVoiceConsoleManager({} as any, { cancelBindingSpeech } as any);

    await acknowledgedHandler(cancelIx(), acknowledged => (orch as any).cmdCancel(acknowledged));

    expect(abortTurn).toHaveBeenCalledWith("discord:thread-1", { force: false });
    expect(cancelBindingSpeech).not.toHaveBeenCalled();
    expect(store.listThreadVoiceSegments("tv_cancel_guard")[0]).toMatchObject({
      state: "pending",
      transcript: "must survive ACP cancellation",
    });
  });

  it("force cancel stops binding-local speech but preserves capture state and buffered voice", async () => {
    insertBufferedVoice();
    const abortTurn = vi.fn(async () => "cancelled");
    const { orch } = makeOrch({ ready: true, abortTurn, hasRuntime: () => true });
    const cancelVisibleTurn = vi.fn(async () => {});
    const cancelBindingSpeech = vi.fn(async () => {});
    const stopAllForGlobalCancel = vi.fn(async () => {});
    (orch as any).voiceConsoleSpeechByChannel.set("thread-1", {
      consoleId: "console-1", bindingId: "binding-1", turnId: "turn-1",
    });
    orch.setVoiceConsoleManager({} as any, {
      cancelVisibleTurn,
      cancelBindingSpeech,
      stopAllForGlobalCancel,
    } as any);

    await (orch as any).cmdAbort(cancelIx());

    expect(cancelVisibleTurn).toHaveBeenCalledOnce();
    expect(cancelBindingSpeech).toHaveBeenCalledWith("thread-1");
    expect(stopAllForGlobalCancel).not.toHaveBeenCalled();
    expect(abortTurn).toHaveBeenCalledWith("discord:thread-1", { force: true, byPerson: true });
    expect(store.listThreadVoiceSegments("tv_cancel_guard")[0]).toMatchObject({
      state: "pending",
      transcript: "must survive ACP cancellation",
    });
  });

  it("scope-all tears down every Voice Console without discarding durable text", async () => {
    insertBufferedVoice();
    const { orch, killAll } = makeOrch({ ready: true });
    const cancelVisibleTurn = vi.fn(async () => {});
    const stopAllForGlobalCancel = vi.fn(async () => {});
    (orch as any).voiceConsoleSpeechByChannel.set("thread-1", {
      consoleId: "console-1", bindingId: "binding-1", turnId: "turn-1",
    });
    orch.setVoiceConsoleManager({} as any, {
      cancelVisibleTurn,
      stopAllForGlobalCancel,
    } as any);

    await acknowledgedHandler(cancelIx(), acknowledged => (orch as any).cmdKill(acknowledged));

    expect(cancelVisibleTurn).toHaveBeenCalledOnce();
    expect(stopAllForGlobalCancel).toHaveBeenCalledWith("global cancel");
    expect(killAll).toHaveBeenCalledOnce();
    expect(store.listThreadVoiceSegments("tv_cancel_guard")[0]).toMatchObject({
      state: "pending",
      transcript: "must survive ACP cancellation",
    });
  });
});

describe("/seam queue (#89)", () => {
  it.each(["pending", "batched"] as const)(
    "refuses to create a parallel parked prompt while Thread Voice text is %s",
    async (state) => {
      store.insertThreadVoiceSession({
        id: "tv_queue_guard",
        platform: "discord",
        channelRef: "thread-1",
        parentRef: "channel-1",
        guildId: "guild-1",
        voiceChannelId: "vc-1",
        ownerUserId: "user-1",
        ownerName: "Alex",
        status: "ready",
        noticeMessageId: null,
        transmittedAudioMs: 0,
        createdUtc: "2026-08-27T12:00:00.000Z",
        updatedUtc: "2026-08-27T12:00:00.000Z",
        endedUtc: null,
        endReason: null,
      });
      store.appendThreadVoiceSegment({
        id: "tvs_queue_guard",
        sessionId: "tv_queue_guard",
        sequence: 1,
        authorId: "user-1",
        transcript: "already owned by Thread Voice",
        state: "pending",
        audioMs: 200,
        dispatchId: null,
        capturedStartedUtc: "start",
        capturedEndedUtc: "end",
        createdUtc: "2026-08-27T12:00:00.000Z",
        updatedUtc: "2026-08-27T12:00:00.000Z",
        error: null,
      });
      if (state === "batched") {
        store.claimPendingThreadVoiceBatch("tv_queue_guard", "tvd_queue_guard");
      }
      const { orch } = makeOrch({ ready: true });
      const q = queueIx("must not become a parallel prompt");

      await (orch as any).cmdQueue(q.ix);

      expect(q.reply).toMatch(/Thread Voice already has buffered or batched text/);
      expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
      expect(fs.existsSync(dispatchDirs(dir).pending)).toBe(false);
    }
  );

  it("mid-turn queue parks and does not abort the running turn", async () => {
    const abortTurn = vi.fn(async () => "cancelled");
    const { orch, sent } = makeOrch({ ready: true, abortTurn, hasRuntime: () => true });
    (orch as any).channelQueues.set("thread-1", new Promise(() => {}));
    const q = queueIx("do this next");
    await (orch as any).cmdQueue(q.ix);
    expect(abortTurn).not.toHaveBeenCalled();
    const row = store.getParkedByChannel("discord", "thread-1");
    expect(row?.prompt).toBe("do this next");
    expect(row?.kind).toBe("user_queue");
    // The title says why; the body is the message alone.
    expect(sent).toContain("⏳ Waiting for the last reply to finish do this next");
    expect(q.reply).toBe("⏳ Queued. The waiting card shows what it's waiting for.");
  });

  it("second /seam queue appends to the same batch and updates its notice", async () => {
    const { orch, edited } = makeOrch({ ready: true });
    (orch as any).channelQueues.set("thread-1", new Promise(() => {}));
    await (orch as any).cmdQueue(queueIx("first").ix);
    const firstId = store.getParkedByChannel("discord", "thread-1")!.id;
    await (orch as any).cmdQueue(queueIx("second").ix);
    const second = store.getParkedByChannel("discord", "thread-1")!;
    expect(second.prompt).toBe("first\n\n---\n\nsecond");
    expect(second.id).toBe(firstId);
    expect(store.listParked()).toHaveLength(1);
    expect(edited).toContain("⏳ Waiting for the last reply to finish first --- second");
  });

  it("idle + host ready claims a sitting batch with the new contribution exactly once", async () => {
    const { orch, edited } = makeOrch({ ready: false });
    await (orch as any).cmdQueue(queueIx("old parked").ix);
    expect(store.getParkedByChannel("discord", "thread-1")?.prompt).toBe("old parked");
    orch.setBridgeHub({
      isBridgeReady: () => true,
      onBridgeReady: () => () => {},
      markSessionBridge: () => {},
      rpc: vi.fn(),
    } as any);
    const q = queueIx("run me now");
    await (orch as any).cmdQueue(q.ix);
    // It starts once the card has moved below.
    await vi.waitFor(() => expect(store.getParkedByChannel("discord", "thread-1")).toBeNull());
    expect(q.reply).toMatch(/Queued/);
    expect(edited).toContain("⏳ Starting next old parked --- run me now");
    await vi.waitFor(async () => expect(await readdir(dispatchDirs(dir).pending)).toHaveLength(1));
    const pending = await readdir(dispatchDirs(dir).pending);
    expect(pending).toHaveLength(1);
    const spec = JSON.parse(
      fs.readFileSync(path.join(dispatchDirs(dir).pending, pending[0]!), "utf8")
    );
    expect(spec.prompt).toBe("old parked\n\n---\n\nrun me now");
    await orch.tryFireParked("thread-1");
    const still = await readdir(dispatchDirs(dir).pending);
    expect(still).toHaveLength(1);
  });

  it("idle + host ready runs immediately with no parked row left sitting", async () => {
    const abortTurn = vi.fn(async () => "idle");
    const { orch } = makeOrch({ ready: true, abortTurn });
    const q = queueIx("run me now");
    await (orch as any).cmdQueue(q.ix);
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    expect(abortTurn).not.toHaveBeenCalled();
    expect(q.reply).toMatch(/Queued/);
    await vi.waitFor(async () => expect(await readdir(dispatchDirs(dir).pending)).toHaveLength(1));
    const pending = await readdir(dispatchDirs(dir).pending);
    expect(pending).toHaveLength(1);
    const spec = JSON.parse(
      fs.readFileSync(path.join(dispatchDirs(dir).pending, pending[0]!), "utf8")
    );
    expect(spec.kind).toBe("parked");
    expect(spec.session).toBe("live");
    expect(spec.prompt).toBe("run me now");
    expect(spec.location).toBeUndefined();
  });

  it("offline @bridge parks; does not start a runtime", async () => {
    const { orch, getOrStartRuntime } = makeOrch({ ready: false });
    await (orch as any).cmdQueue(queueIx("when mac is back").ix);
    expect(getOrStartRuntime).not.toHaveBeenCalled();
    const row = store.getParkedByChannel("discord", "thread-1");
    expect(row?.kind).toBe("user_queue");
    expect(row?.prompt).toBe("when mac is back");
    expect(row?.location).toBe("mac");
  });

  it("bare Discord message while queued aborts live and cancels the parked row", async () => {
    const abortTurn = vi.fn(async () => "cancelled");
    const { orch, router, edited } = makeOrch({ ready: true, abortTurn, hasRuntime: () => true });
    vi.spyOn(router, "isBusy").mockReturnValue(true);
    (orch as any).channelQueues.set("thread-1", Promise.resolve());
    await (orch as any).cmdQueue(queueIx("queued").ix);
    expect(store.getParkedByChannel("discord", "thread-1")).not.toBeNull();
    const inner = vi.fn(async () => {});
    (orch as any).handleIncomingMessageInner = inner;
    await (orch as any).handleIncomingMessage(userMsg({ text: "run this instead" }));
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    expect(inner).toHaveBeenCalledTimes(1);
    expect(edited.join(" ")).toMatch(/newer message is running/);
    expect(abortTurn).toHaveBeenCalled();
  });

  it("tryFireParked on turn-end fires a user_queue row when idle and ready", async () => {
    const { orch } = makeOrch({ ready: true });
    (orch as any).channelQueues.set("thread-1", new Promise(() => {}));
    await (orch as any).cmdQueue(queueIx("after this turn").ix);
    expect(store.getParkedByChannel("discord", "thread-1")).not.toBeNull();
    (orch as any).channelQueues.delete("thread-1");
    await orch.tryFireParked("thread-1");
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    await vi.waitFor(async () => expect(await readdir(dispatchDirs(dir).pending)).toHaveLength(1));
    const pending = await readdir(dispatchDirs(dir).pending);
    expect(pending).toHaveLength(1);
    const spec = JSON.parse(
      fs.readFileSync(path.join(dispatchDirs(dir).pending, pending[0]!), "utf8")
    );
    expect(spec.prompt).toBe("after this turn");
    expect(spec.kind).toBe("parked");
  });

  it("fireParked while the thread is busy retains the row and does not enqueue", async () => {
    const { orch } = makeOrch({ ready: true });
    (orch as any).channelQueues.set("thread-1", new Promise(() => {}));
    store.upsertParked({
      id: "park-busy",
      platform: "discord",
      channelRef: "thread-1",
      parentRef: "channel-1",
      location: "mac",
      kind: "user_queue",
      prompt: "after this turn",
      authorId: "u",
      authorName: null,
      noticeMessageId: null,
      attachments: [],
      createdUtc: new Date().toISOString(),
    });
    const parked = store.getParked("park-busy")!;
    await orch.fireParked(parked);
    expect(store.getParkedByChannel("discord", "thread-1")?.id).toBe("park-busy");
    const pending = await readdir(dispatchDirs(dir).pending).catch(() => []);
    expect(pending).toEqual([]);
  });

  it("fireParked while busy does not restore a row a newer message already cancelled", async () => {
    const { orch } = makeOrch({ ready: true });
    (orch as any).channelQueues.set("thread-1", new Promise(() => {}));
    store.upsertParked({
      id: "park-old",
      platform: "discord",
      channelRef: "thread-1",
      parentRef: "channel-1",
      location: "mac",
      kind: "user_queue",
      prompt: "stale",
      authorId: "u",
      authorName: null,
      noticeMessageId: null,
      attachments: [],
      createdUtc: "2026-08-18T00:00:00.000Z",
    });
    const parked = store.getParked("park-old")!;
    store.deleteParked(parked.id);
    (orch as any).lastUserMessageAt.set("thread-1", Date.now());
    await orch.fireParked(parked);
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    const pending = await readdir(dispatchDirs(dir).pending).catch(() => []);
    expect(pending).toEqual([]);
  });

  it("tryFireParked no-ops when the host is still down (row stays)", async () => {
    const { orch } = makeOrch({ ready: false });
    await (orch as any).cmdQueue(queueIx("wait for mac").ix);
    await orch.tryFireParked("thread-1");
    expect(store.getParkedByChannel("discord", "thread-1")?.prompt).toBe("wait for mac");
  });

  it("tryFireParked no-ops while the channel is still busy", async () => {
    const { orch } = makeOrch({ ready: true });
    (orch as any).channelQueues.set("thread-1", new Promise(() => {}));
    await (orch as any).cmdQueue(queueIx("not yet").ix);
    await orch.tryFireParked("thread-1");
    expect(store.getParkedByChannel("discord", "thread-1")?.prompt).toBe("not yet");
  });

  it("/seam cancel while running AND queued clears both; parked does not fire after", async () => {
    const abortTurn = vi.fn(async () => "cancelled");
    const { orch } = makeOrch({ ready: true, abortTurn, hasRuntime: () => true });
    (orch as any).channelQueues.set("thread-1", new Promise(() => {}));
    await (orch as any).cmdQueue(queueIx("should not fire").ix);
    let reply = "";
    await acknowledgedHandler({
      options: { getString: () => null, getBoolean: () => false },
      deferReply: async () => {},
      editReply: async (text: string | { content?: string }) => {
        reply = typeof text === "string" ? text : text.content ?? "";
      },
      reply: async () => {},
      channelId: "thread-1",
      channel: { parentId: "channel-1", isThread: () => true },
    }, acknowledged => (orch as any).cmdCancel(acknowledged));
    expect(store.getParkedByChannel("discord", "thread-1")).toBeNull();
    expect(abortTurn).toHaveBeenCalled();
    expect(reply).toMatch(/Also cancelled the waiting message\./);
    (orch as any).channelQueues.delete("thread-1");
    await orch.tryFireParked("thread-1");
    const pending = await readdir(dispatchDirs(dir).pending).catch(() => []);
    expect(pending).toEqual([]);
  });

  it("participants are allowed queue; lock-exempt; cancel scope:all stays privileged", () => {
    const locked = {
      channelPresets: new Map([["channel-1", { locked: true }]]),
      threadPresets: new Map(),
      SEAM_CONFIG_ADMIN_USER_IDS: new Set(["admin"]),
      SEAM_PARTICIPANT_USER_IDS: new Set(["student"]),
    } as any;
    const participants = {
      SEAM_PARTICIPANT_USER_IDS: new Set(["student"]),
      SEAM_CONFIG_ADMIN_USER_IDS: new Set(["admin"]),
    } as any;
    expect(Orchestrator.isLockedSlashRefused(locked, "channel-1", "queue", "student")).toBe(false);
    expect(Orchestrator.isParticipantSlashRefused(participants, "queue", "student")).toBe(false);
    expect(
      Orchestrator.isParticipantSlashRefused(participants, "cancel", "student", { scope: "all" })
    ).toBe(true);
  });
});
