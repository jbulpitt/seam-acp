import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { testSessionRouter } from "./helpers/session-fixture.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { WakeManager } from "../packages/core/src/core/wake/manager.js";
import type { WakeEvent } from "../packages/core/src/core/wake/types.js";
import { DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { dispatchDirs, parseDispatchSpec, type DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { multiplexChatAdapters } from "../packages/core/src/platforms/google-chat/multiplex.js";
import type { ChatAdapter } from "../packages/core/src/platforms/chat-adapter.js";

let dir: string;
let store: SessionStore;
let watcher: DispatchWatcher | undefined;
const logger = { child: () => logger, info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-wake-platform-"));
  store = new SessionStore(path.join(dir, "seam.db"));
  vi.clearAllMocks();
});
afterEach(async () => {
  watcher?.stop();
  await watcher?.drain();
  watcher = undefined;
  vi.restoreAllMocks();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(platform: string, channelRef = "123456789012345678") {
  const config = { DATA_DIR: dir, REPOS_ROOT: dir, threadPresets: new Map(), bridgePresets: new Map(),
    DISCORD_ALLOWED_USER_IDS: new Set(), DISCORD_USER_NAMES: new Map() } as any;
  const discord = new DiscordAdapter({ config, logger: logger as any });
  const fetch = vi.fn(async () => ({ isThread: () => true, locked: false, archived: false }));
  (discord as any).client.channels.fetch = fetch;
  const chatLookup = vi.fn(async () => undefined);
  const chat = { platform: "google-chat", getThreadLiveState: chatLookup } as unknown as ChatAdapter;
  // Deliberately misleading inference: admission must carry the stored platform.
  const inferPlatform = vi.fn(() => "discord");
  const adapter = multiplexChatAdapters([discord, chat], inferPlatform);
  const orch = new Orchestrator({ config, adapter, store, logger: logger as any,
    renderer: {} as any, router: testSessionRouter({}) });
  const wake: WakeEvent = { id: "synthetic-wake", platform, channelRef,
    parentRef: platform === "google-chat" ? "SYNTHETIC_SPACE" : "123456789012345679",
    fireAtUtc: new Date(Date.now() - 1000).toISOString(), prompt: "synthetic follow-up",
    reason: "synthetic due wake", createdBy: `${platform}:${channelRef}`, correlationId: null,
    chainDepth: 0, catchupSeconds: 900, fireOnStartup: false, createdUtc: new Date().toISOString() };
  store.upsertWake(wake);
  const onFire = vi.fn((row: WakeEvent, consume: () => void) => orch.fireWake(row, consume));
  const manager = new WakeManager({ store, logger: logger as any, onFire });
  const admit = vi.spyOn(store.turnAttempts, "admit");
  const consume = vi.spyOn(store, "deleteWake");
  return { wake, manager, fetch, chatLookup, inferPlatform, onFire, admit, consume };
}

async function expectOneAdmission(f: ReturnType<typeof fixture>) {
  await f.manager.sweep();
  await f.manager.sweep();
  expect(f.onFire).toHaveBeenCalledOnce();
  expect(f.admit).toHaveBeenCalledOnce();
  expect(f.consume).toHaveBeenCalledExactlyOnceWith(f.wake.id);
  expect(store.getWake(f.wake.id)).toBeNull();
  const id = `wake-${f.wake.id}`;
  const attempt = store.turnAttempts.get(id)!;
  expect(attempt).toMatchObject({ state: "pending", spec: { id, target: f.wake.channelRef,
    targetPlatform: f.wake.platform, kind: "wake", session: "live", prompt: f.wake.prompt } });
  const files = fs.readdirSync(dispatchDirs(dir).pending);
  expect(files).toEqual([`${id}.json`]);
  expect(parseDispatchSpec(id, fs.readFileSync(path.join(dispatchDirs(dir).pending, files[0]!), "utf8")))
    .toMatchObject({ id, targetPlatform: f.wake.platform });
  const onDispatch = vi.fn(async (_spec: DispatchSpec) => ({ output: "synthetic result", stopReason: "end_turn" }));
  watcher = new DispatchWatcher({ dataDir: dir, attempts: store.turnAttempts, logger: logger as any,
    onDispatch, pollMs: 1_000_000 });
  await watcher.start();
  await watcher.tick();
  expect(onDispatch).toHaveBeenCalledOnce();
  expect(onDispatch.mock.calls[0]![0]).toMatchObject({ id, targetPlatform: f.wake.platform });
}

describe("recorded wake platform through fireWake and the multiplex adapter", () => {
  it.each(["SYNTHETIC_SPACE", "SYNTHETIC_SPACE.SYNTHETIC_TOPIC"])("Chat %s bypasses Discord-only checks and admits once", async channel => {
    const f = fixture("google-chat", channel);
    f.fetch.mockRejectedValue(Object.assign(new Error("Invalid Form Body: invalid snowflake"), { code: 50035 }));
    await f.manager.sweep();
    expect(f.fetch).not.toHaveBeenCalled();
    await expectOneAdmission(f);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.chatLookup).not.toHaveBeenCalled();
    expect(f.inferPlatform).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalledWith(expect.anything(), "wake: thread state check failed; handing off to dispatch");
  });

  it("a postable Discord wake keeps its preflight and admits once", async () => {
    const f = fixture("discord");
    await expectOneAdmission(f);
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(f.wake.channelRef, { force: true });
    expect(f.chatLookup).not.toHaveBeenCalled();
  });

  it.each(["deleted", "locked"])("a %s Discord thread consumes the wake without admission", async state => {
    const f = fixture("discord");
    if (state === "deleted") f.fetch.mockRejectedValue(Object.assign(new Error("Unknown Channel"), { code: 10003 }));
    else f.fetch.mockResolvedValue({ isThread: () => true, locked: true, archived: false });
    await f.manager.sweep(); await f.manager.sweep();
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(f.consume).toHaveBeenCalledExactlyOnceWith(f.wake.id);
    expect(store.getWake(f.wake.id)).toBeNull();
    expect(f.admit).not.toHaveBeenCalled();
    expect(store.turnAttempts.list("pending")).toEqual([]);
    expect(f.chatLookup).not.toHaveBeenCalled();
  });

  it.each([
    ["network", { code: "ECONNRESET" }], ["5xx", { status: 503 }], ["rate limit", { status: 429 }],
  ])("a transient Discord %s lookup failure keeps its cause and admits once", async (_label, fields) => {
    const f = fixture("discord");
    const cause = Object.assign(new Error("synthetic Discord lookup failure"), fields);
    f.fetch.mockRejectedValueOnce(cause);
    await expectOneAdmission(f);
    expect(logger.warn).toHaveBeenCalledWith({ id: f.wake.id, err: cause }, "wake: thread state check failed; handing off to dispatch");
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(f.chatLookup).not.toHaveBeenCalled();
  });
});
