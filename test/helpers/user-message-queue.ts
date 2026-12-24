import { vi } from "vitest";
import { randomUUID } from "node:crypto";
import { renderGoogleChatPanel } from "../../packages/core/src/platforms/google-chat/card-renderer.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { SessionStore } from "../../packages/core/src/core/session-store.js";
import { Orchestrator } from "../../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../../packages/core/src/platforms/discord/renderer.js";
import { GoogleChatAdapter } from "../../packages/core/src/platforms/google-chat/adapter.js";
import { createRuntimeDispatchWatcher } from "../../packages/core/src/core/dispatch/watcher.js";
import { ParkedPromptManager } from "../../packages/core/src/core/parked-prompts/manager.js";
import { testSessionRouter } from "./session-fixture.js";
import { fixtureModelCatalog } from "../model-catalog-fixture.js";
import type { IncomingMessage, ChannelRef } from "../../packages/core/src/platforms/chat-adapter.js";

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

export async function userQueueFixture(platform = "discord", inbox = false, options: { directory?: string; legacyTopics?: boolean; config?: Record<string, unknown> } = {}) {
  const dir = options.directory ?? mkdtempSync(path.join(tmpdir(), "seam-user-queue-"));
  const store = new SessionStore(path.join(dir, "seam.db"));
  const channel: ChannelRef = platform === "discord" ? { platform, id: "100", parentId: "10" }
    : { platform, id: options.legacyTopics ? "home.topic-a" : "home" };
  const logs: any[] = [];
  const now = new Date().toISOString(), logger = pino({ level: "trace" }, { write(line) { logs.push(JSON.parse(line)); } });
  const record = { id: `${platform}:${channel.id}`, platform, channelRef: channel.id, parentRef: channel.parentId ?? null,
    agentId: "codex", acpSessionId: "same-acp", repoPath: dir, configJson: "{}", createdUtc: now, updatedUtc: now };
  if (!store.get(record.id)) store.upsert(record);
  if (options.legacyTopics) store.upsert({ ...record, id: `${platform}:home.topic-b`, channelRef: "home.topic-b" });
  const active = deferred(), began = deferred(), activeEnded = deferred();
  const prompts: string[] = [], runs: Promise<void>[] = [], posted: Array<{ channel: ChannelRef; text?: string; panel?: any }> = [];
  const panels = new Map<string, { panel: any; channel: ChannelRef }>();
  let component: (event: any) => Promise<void> = async () => { throw new Error("components not installed"); };
  let feed: (event: any) => Promise<void> = async () => {};
  let busy = false, cancelled = false, concurrent = 0, maxConcurrent = 0, ready = true;
  const runtime = { onEvent(handler: typeof feed) { feed = handler; },
    getSessionInfo: () => ({ sessionId: "same-acp" }), getProcessId: () => undefined,
    getProviderIdentity: () => "fixture", getFastModeOutcome: () => undefined,
    getPromptCapabilities: () => ({}), idle: async () => {},
    prompt: vi.fn(async (text: string) => {
      prompts.push(text); busy = true; concurrent++; maxConcurrent = Math.max(concurrent, maxConcurrent);
      try {
        if (text.endsWith("ACTIVE")) { began.resolve(); await active.promise; if (cancelled) return { stopReason: "cancelled", cancelled: true }; }
        await feed({ kind: "agent-text", text: "SYNTHETIC_FINAL" });
        return { stopReason: "end_turn" };
      } finally { busy = false; concurrent--; if (text.endsWith("ACTIVE")) activeEnded.resolve(); }
    }),
  };
  const router = testSessionRouter({ listProfiles: () => [], getProfile: () => undefined,
    ensureSessionRecord: (input: { platform: string; channelRef: string }) => store.getByChannel(input.platform, input.channelRef)!, isBusy: () => busy,
    describeConfig: () => ({ agent: { value: "codex" }, model: { value: "test" }, effort: { value: null },
      cwd: { value: dir }, location: { value: "local" }, fastMode: { value: false },
      role: { value: null }, disableThreadPrefix: { value: false } }),
    getOrStartRuntime: vi.fn(async () => runtime),
    abortTurn: vi.fn(async () => { cancelled = true; active.resolve(); await activeEnded.promise; return "cancelled"; }),
  });
  const api = { request: vi.fn(async (_scope: string, request: any): Promise<any> => ({
    name: request.method === "PATCH" ? request.url.split("/v1/")[1] : `spaces/home/messages/sent-${api.request.mock.calls.length}`,
    thread: request.data?.thread ?? { name: "spaces/home/threads/output" }, sender: { name: "users/seam", type: "BOT" },
  })) };
  const space = { name: "spaces/home", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" };
  const input = new GoogleChatAdapter({ logger, api, writeIntervalMs: 0, defaultCwd: dir,
    subscription: "projects/test/subscriptions/events", allowedUserIds: new Set(["users/42", "users/43"]),
    spaceEvents: { space: () => space, appUser: () => "users/seam", recordAppUser: vi.fn() } as any });
  const output = {
    platform, onMessage: () => {},
    onComponent(handler: any, acknowledgement: any) { component = handler; input.onComponent(handler, acknowledgement); },
    isAllowedUser: (p: string, user: string) => p === "discord" ? ["42", "43"].includes(user) : input.isAllowedUser(p, user),
    sendPanel: vi.fn(async (target: ChannelRef, panel: any) => {
      posted.push({ channel: target, panel });
      const ref = platform === "google-chat" ? await input.sendPanel(target, panel) : { channel: target, id: `panel-${posted.length}` };
      panels.set(ref.id, { panel, channel: target }); return ref;
    }),
    editPanel: vi.fn(async (ref: any, panel: any) => { panels.set(ref.id, { panel, channel: ref.channel }); if (platform === "google-chat") await input.editPanel(ref, panel); }),
    deleteMessage: vi.fn(async (ref: any) => { panels.delete(ref.id); if (platform === "google-chat") await input.deleteMessage(ref); }),
    sendMessage: vi.fn(async (target: ChannelRef, text: string, options?: any) => {
      posted.push({ channel: target, text });
      return platform === "google-chat" ? input.sendMessage(target, text, options) : { channel: target, id: `msg-${posted.length}` };
    }), editMessage: vi.fn(async () => {}), findMessageByNonce: vi.fn(async () => ({ status: "absent" })),
    getThreadLiveState: vi.fn(async () => ({ locked: false, archived: false })),
    downloadAttachment: vi.fn(async (attachment: any) => Buffer.from(attachment.url.split(",")[1], "base64")),
  };
  const host = new Orchestrator({ store, router: router as any, adapter: output as any, renderer: discordRenderer,
    modelCatalog: fixtureModelCatalog([]), logger: logger as any,
    config: { DATA_DIR: dir, REPOS_ROOT: dir, DEFAULT_MODEL: "test", TURN_TIMEOUT_SECONDS: 60,
      SEAM_MIDTURN_REPLY_MODE: inbox ? "inbox" : "abort", SEAM_TURN_RESUME_ENABLED: true,
      DISCORD_ALLOWED_USER_IDS: new Set(["42", "43"]), SEAM_CONFIG_ADMIN_USER_IDS: new Set(["42"]),
      SEAM_PARTICIPANT_USER_IDS: new Set(["43"]), SEAM_DISPATCH_STATUS_PANEL: false, REPO_EMOJIS: new Map(), channelPresets: new Map(), threadPresets: new Map(), ...options.config } as any });
  const readyListeners = new Set<(host: string) => void>();
  const hub = { isBridgeReady: () => ready, onBridgeReady: (listener: (host: string) => void) => { readyListeners.add(listener); return () => readyListeners.delete(listener); },
    markSessionBridge: () => {}, rpc: vi.fn(async () => null), writeAttachment: vi.fn(async (_host: string, _cwd: string, name: string) => ({ path: `${dir}/${name}` })) };
  host.setBridgeHub(hub as any);
  input.setCommandDeps({ store, router, mutation: { readThreadPresetEntry: () => undefined },
    runtimeTransition: {}, configPlan: {}, modelCatalog: fixtureModelCatalog([]),
    cancelChannel: (target: ChannelRef) => host.cancelChannel(target),
    deliveryForChannel: (target: ChannelRef, id?: string) => host.deliveryForChannel(target, id),
    submitUserMessage: (message: IncomingMessage) => host.submitUserMessage(message),
    messagesWhileBusy: (target: ChannelRef) => host.messagesWhileBusy(target),
    setMessagesWhileBusy: (target: ChannelRef, mode: "queue" | "interrupt") => host.setMessagesWhileBusy(target, mode),
  } as any);
  input.onMessage(message => { const run = (host as any).handleIncomingMessage(message) as Promise<void>; runs.push(run); return run; });
  const watcher = createRuntimeDispatchWatcher({ runtime: host, attempts: store.turnAttempts, dataDir: dir, logger, pollMs: 1_000_000 });
  host.setDispatchWatcher(watcher); await watcher.start();
  const manager = new ParkedPromptManager({ store, hub, logger, onFire: (p, consume) => host.fireParked(p, consume),
    isChannelBusy: (id, p) => host.isChannelBusy({ platform: p, id }) });
  host.setParkedManager(manager);
  async function message(id: string, text: string, topic = "topic-a", attachments?: IncomingMessage["attachments"]) {
    if (platform === "google-chat") return input.receiveEvent({ type: "MESSAGE", space,
      user: { name: "users/42", displayName: "Tester", type: "HUMAN" },
      message: { name: `spaces/home/messages/${id}`, text, thread: { name: `spaces/home/threads/${topic}` }, threadReply: true,
        attachment: attachments?.map(a => ({ contentName: a.filename, contentType: a.contentType,
          attachmentDataRef: { resourceName: a.url } })) } }, undefined, undefined, "workspace");
    let admitted!: () => void; let fail!: (error: unknown) => void;
    const receipt = new Promise<void>((resolve, reject) => { admitted = resolve; fail = reject; });
    const run = (host as any).handleIncomingMessage({ messageId: id, channel, text, raw: { id }, authorId: "42",
      authorName: "Tester", authorIsBot: false, attachments, onAdmitted: admitted }) as Promise<void>;
    runs.push(run); void run.catch(fail); return receipt;
  }
  async function command(id: string, action: "queue" | "interrupt" | "queue-mode", args: string, topic = "topic-a") {
    if (platform === "google-chat") return input.receiveEvent({ type: "MESSAGE", space,
      user: { name: "users/42", displayName: "Tester", type: "HUMAN" }, message: {
        name: `spaces/home/messages/${id}`, text: `/${action} ${args}`, argumentText: args,
        slashCommand: { commandId: action === "queue-mode" ? 8 : action === "queue" ? 9 : 10 },
        thread: { name: `spaces/home/threads/${topic}` }, threadReply: true } });
    if (action === "queue-mode") { host.setMessagesWhileBusy(channel, args === "on" ? "queue" : "interrupt"); return; }
    const interaction = { id, channelId: channel.id, channel: { id: channel.id, parentId: channel.parentId, isThread: () => true },
      user: { id: "42", username: "Tester" }, options: { getString: () => args },
      deferred: false, replied: false, reply: vi.fn(async () => {}), followUp: vi.fn(async () => {}) };
    await (host as any)[action === "queue" ? "cmdQueue" : "cmdInterrupt"](interaction);
  }
  /** Admission returns before the card has finished moving. */
  const moved = async () => { await Promise.all([...(host as any).cardMoves.values()]); };
  function batchCard() {
    const p = store.getParkedByChannel(channel.platform, channel.id)!;
    return { ...panels.get(p.noticeMessageId!)!, messageId: p.noticeMessageId!, batch: p };
  }
  async function click(card: ReturnType<typeof batchCard>, action: "Interrupt" | "Cancel", user = "42", id = randomUUID(), target = channel) {
    const control = card.panel.actions?.flat().find((b: any) => b.label === action);
    if (!control) throw new Error(`Missing ${action} on batch card`);
    const replies: string[] = [];
    if (platform === "google-chat") {
      const before = api.request.mock.calls.length;
      const buttons = renderGoogleChatPanel(card.panel, "batch").cardsV2[0]!.card.sections.flatMap(s => s.widgets.flatMap(w => "buttonList" in w ? w.buttonList.buttons : []));
      const button = buttons.find(b => b.text === action)!;
      await input.receiveEvent({ type: "CARD_CLICKED", space, user: { name: `users/${user}`, displayName: "Tester", type: "HUMAN" },
        message: { name: card.messageId, thread: { name: `spaces/home/threads/${card.channel.id.split(".")[1] ?? "topic-a"}` } },
        common: { invokedFunction: "seam_component" }, action: { actionMethodName: "seam_component",
          parameters: "action" in button.onClick ? button.onClick.action.parameters : [] } }, undefined, id);
      for (const [,req] of api.request.mock.calls.slice(before)) if (req.data?.privateMessageViewer && req.data.text) replies.push(req.data.text);
    } else {
      const reply = async (text: string) => { replies.push(text); };
      await component({ interactionId: id, customId: control.customId, userId: user, userName: "Tester", channel: target,
        messageId: card.messageId, kind: "button", replyEphemeral: reply, followUpEphemeral: reply, editReplyEphemeral: reply });
    }
    return replies;
  }
  let closed = false;
  return { dir, store, record, channel, host, router, runtime, input, api, output, prompts, posted, watcher, manager, hub, logs, panels, batchCard, click,
    installComponents() { host.install(); },
    active, began, activeEnded, message, command, moved,
    maxConcurrent: () => maxConcurrent, setReady(value: boolean) { ready = value; if (value) for (const listener of readyListeners) listener("local"); },
    async close(preserveFiles = false) {
      if (closed) return; closed = true;
      active.resolve(); await Promise.allSettled(runs); manager.stop(); await manager.drain(); watcher.stop(); await watcher.drain();
      await (host as any).settleTrackedContinuations(); host.suspendForRestart(); host.stopSentinelWatcher();
      store.close(); if (!preserveFiles) rmSync(dir, { recursive: true, force: true });
    } };
}
