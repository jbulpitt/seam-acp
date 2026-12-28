import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { DispatchSuspendedError } from "../packages/core/src/core/dispatch/attempt-store.js";
import type { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import { PubSubPullTransport } from "../packages/core/src/platforms/google-chat/transport.js";
import { seedLegacyChatRecords } from "./helpers/google-chat-legacy-fixture.js";

const logger = pino({ level: "silent" });
const stores = new Set<SessionStore>();
const dirs: string[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const event = (id: number, text: string) => ({ type: "MESSAGE", space: { name: "spaces/dm" },
  user: { name: "users/42", displayName: "Tester" }, message: {
    name: `spaces/dm/messages/command-${id}`, text, argumentText: text, slashCommand: { commandId: id },
    thread: { name: "spaces/dm/threads/invocation" }, threadReply: true,
  } });
const admissionId = (id: number) => `gchat_${createHash("sha256").update(event(id, "").message.name).digest("base64url")}`;

const space = { name: "spaces/maintenance-fixture", spaceType: "SPACE" };
const spaceChannel = { platform: "google-chat", id: "maintenance-fixture" };
function rebuildEvent(message: string) {
  const raw = event(11, "/rebuild");
  return { ...raw, space, message: { ...raw.message,
    name: `${space.name}/messages/${message}`, thread: undefined, threadReply: false } };
}
const rebuildId = (message: string) => `gchat_${createHash("sha256").update(rebuildEvent(message).message.name).digest("base64url")}`;

function setup(db = ":memory:") {
  const store = new SessionStore(db); stores.add(store);
  seedLegacyChatRecords(store, ["dm.invocation"]);
  let creates = 0;
  const google = async (scope: string, r: any): Promise<any> => {
    if (scope === "pubsub") return {};
    if (r.method === "GET" && r.url.endsWith(space.name)) return space;
    if (r.method === "POST" && r.url.endsWith("/spaces")) return { name: "spaces/session-new", displayName: r.data.displayName,
      spaceType: "SPACE", spaceUri: "https://chat.google.com/room/session-new" };
    if (r.method === "POST" && r.url.endsWith("/members")) return { name: "spaces/session-new/members/42" };
    if (r.method === "PATCH") return {};
    return { name: `spaces/dm/messages/app-${++creates}`, thread: r.data?.thread ?? { name: `spaces/dm/threads/new-${creates}` } };
  };
  const request = vi.fn(google);
  const adapter = new GoogleChatAdapter({ api: { request }, logger, subscription: "projects/test/subscriptions/events",
    defaultCwd: "/projects", allowedUserIds: new Set(["users/42"]), writeIntervalMs: 0,
    spaceEvents: { start: vi.fn(), stop: vi.fn(), handle: vi.fn(), space: () => undefined, appUser: () => undefined,
      recordAppUser: vi.fn(), register: vi.fn() } });
  const ensureSessionRecord = vi.fn((r: any) => ({ id: `google-chat:${r.channelRef}`, platform: "google-chat",
    channelRef: r.channelRef, parentRef: r.parentRef, agentId: "claude", acpSessionId: "saved-session" }));
  const applyAgentChange = vi.fn(async (_ch, _record, _arg, _actor, respond) => {
    await respond("Agent switched to codex"); return { ok: true, message: "Agent switched to codex" };
  });
  const applyModelChange = vi.fn(async (_ch, _record, _arg, _actor, respond) => {
    await respond("Model changed"); return { ok: true, message: "Model changed" };
  });
  const applyRepoChange = vi.fn(async () => ({ ok: true, message: "Repo changed", sessionReset: true, resetPending: false }));
  const configure = vi.fn(async () => ({ ok: true, applied: { effort: "high" }, sessionReset: false, runtimeReloaded: false, warnings: [] }));
  const cancelChannel = vi.fn(async () => ({ parked: null, cancelled: { cancelled: true, starting: false },
    outcome: "idle", queue: { state: "idle", queued: 0 } }));
  const maintainSpace = vi.fn<Orchestrator["maintainSpace"]>(async () => ({ status: "done", reply: "idle" }));
  adapter.setCommandDeps({ store, maintainSpace, router: { ensureSessionRecord,
    bindRecordLocation: () => "local",
    describeConfig: () => ({ agent: { value: "claude" }, model: { value: "claude-default" } }) },
    mutation: { readThreadPresetEntry: () => undefined, applyThreadOverlay: () => ({ ok: true }) },
    runtimeTransition: { applyAgentChange, applyModelChange, configure }, cancelChannel,
    configPlan: { applyRepoChange, listRepos: async () => [] }, modelCatalog: { effortChoices: () => [] } } as any);
  adapter.installSessionSpaces({ config: { DEFAULT_AGENT: "codex", REPOS_ROOT: "/projects" } as any,
    prepare: async snapshot => snapshot, bind: async (channel, snapshot) => {
      const now = new Date().toISOString();
      const record = { id: `google-chat:${channel.id}`, platform: "google-chat", channelRef: channel.id, parentRef: null,
        agentId: snapshot.agentId, acpSessionId: "", repoPath: snapshot.repo, configJson: "{}", createdUtc: now, updatedUtc: now };
      store.upsert(record); return record;
    } });
  const transport = new PubSubPullTransport({ api: { request }, logger, subscription: "projects/test/subscriptions/events",
    receive: (...args) => adapter.receiveEvent(...args) });
  const deliver = (raw: unknown, publication = "first") => transport.process({ ackId: `ack-${publication}`,
    message: { messageId: publication, data: Buffer.from(JSON.stringify(raw)).toString("base64") } });
  return { store, adapter, request, google, maintainSpace, ensureSessionRecord, applyAgentChange, applyModelChange, cancelChannel, deliver, applyRepoChange, configure };
}

describe("durable Google Chat command effects before reply delivery", () => {
  it("resumes an interrupted rebuild from SQLite before redelivery and accepts another rebuild", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gchat-rebuild-receipt-")); dirs.push(dir);
    const db = path.join(dir, "seam.db");
    const h = setup(db);
    const [record] = seedLegacyChatRecords(h.store, [spaceChannel.id]);
    const raw = rebuildEvent("first-rebuild"), messageId = rebuildId("first-rebuild");
    const progressCard = { channel: spaceChannel, id: `${space.name}/messages/rebuild-progress` };
    let interrupt!: () => void;
    const history = new Promise<void>(resolve => { interrupt = resolve; });
    const cutoff = DispatchSuspendedError.shutdown(messageId, "fixture controller stopped during history");
    h.maintainSpace.mockImplementationOnce(async () => {
      h.store.patchSpaceMaintenance(messageId, { progressCard, replyStopped: false });
      await history;
      throw cutoff;
    });
    const first = h.deliver(raw);
    try {
      await vi.waitFor(() => expect(h.maintainSpace).toHaveBeenCalledOnce());
      expect(h.store.getInbound(messageId)?.state).toBe("running");
      expect(h.request.mock.calls.filter(([scope]) => scope === "pubsub")).toHaveLength(0);
      await h.deliver(raw, "duplicate-while-running");
      expect(h.request.mock.calls.filter(([scope]) => scope === "pubsub").map(([, request]) => request.data.ackIds))
        .toEqual([["ack-duplicate-while-running"]]);
    } finally {
      interrupt();
      await expect(first).rejects.toBe(cutoff);
    }
    h.store.close(); stores.delete(h.store);

    const restarted = setup(db);
    restarted.maintainSpace.mockImplementationOnce(async (_record, _action, _stop, options) => {
      expect(options?.maintenanceCommandId).toBe(messageId);
      expect(restarted.store.compareAndSwapAcpSession(record!.id, record!.acpSessionId, "rebuilt-session",
        { source: "fixture", cause: "rebuild attached", spaceMaintenance: { messageId, phase: "applied" } })).toBe(true);
      return { status: "done", reply: "idle" };
    });
    await restarted.adapter.recoverSpaceMaintenance();
    await vi.waitFor(() => expect(restarted.store.getInbound(messageId)).toMatchObject({
      state: "completed", commandResult: { spaceMaintenance: { phase: "applied", progressCard }, replies: [] },
    }));
    expect(restarted.store.get(record!.id)?.acpSessionId).toBe("rebuilt-session");
    await restarted.deliver(raw, "after-restart");
    expect(restarted.maintainSpace).toHaveBeenCalledOnce();
    expect(restarted.request.mock.calls.filter(([, request]) => request.data?.text === "Rebuild finished.")).toHaveLength(1);
    await restarted.deliver(rebuildEvent("another-rebuild"), "next-command");
    expect(restarted.maintainSpace).toHaveBeenCalledTimes(2);
    expect(restarted.store.getInbound(rebuildId("another-rebuild"))?.state).toBe("completed");
  });

  it.each(["confirmed", "reset-cleared", "applied"] as const)("recovers a reset whose last checkpoint is %s", async phase => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gchat-reset-receipt-")); dirs.push(dir);
    const db = path.join(dir, "seam.db");
    const h = setup(db);
    const [record] = seedLegacyChatRecords(h.store, [spaceChannel.id]);
    const messageId = "fixture-reset-confirmation", now = new Date().toISOString();
    const card = { channel: spaceChannel, id: `${space.name}/messages/reset-card` };
    h.store.admitInbound({ messageId, platform: spaceChannel.platform, channelRef: spaceChannel.id,
      sessionRecordId: record!.id, authorId: "42", text: "/reset", createdUtc: now, preemptive: false,
      commandResult: { replies: [], spaceMaintenance: { action: "reset", replyChannel: spaceChannel,
        confirmation: { recordId: record!.id, acpSessionId: record!.acpSessionId, card } } } });
    h.store.claimInbound(messageId, 0, now);
    if (phase !== "confirmed") h.store.upsert({ ...record!, acpSessionId: phase === "applied" ? "replacement" : "" },
      { source: "fixture", cause: "reset checkpoint", spaceMaintenance: { messageId, phase } });
    h.store.close(); stores.delete(h.store);

    const restarted = setup(db);
    restarted.maintainSpace.mockImplementationOnce(async (live, _action, _stop, options) => {
      expect(options).toMatchObject({ maintenanceCommandId: messageId,
        expectedAcpSessionId: phase === "reset-cleared" ? "" : record!.acpSessionId });
      restarted.store.upsert({ ...live, acpSessionId: "replacement" },
        { source: "fixture", cause: "reset attached", spaceMaintenance: { messageId, phase: "applied" } });
      return { status: "done", reply: "idle" };
    });
    await restarted.adapter.recoverSpaceMaintenance();
    await vi.waitFor(() => expect(restarted.store.getInbound(messageId)).toMatchObject({
      state: "completed", commandResult: { replies: [] },
    }));
    expect(restarted.store.get(record!.id)?.acpSessionId).toBe("replacement");
    expect(restarted.maintainSpace).toHaveBeenCalledTimes(phase === "applied" ? 0 : 1);
    const edits = restarted.request.mock.calls.filter(([, request]) => request.method === "PATCH");
    expect(edits).toHaveLength(phase === "applied" ? 1 : 2);
    expect(edits.at(-1)?.[1].url).toContain(card.id);
    expect(JSON.stringify(edits.at(-1)?.[1].data.cardsV2)).toContain(
      "Seam is starting fresh. Your messages are still here. To have Seam read them again, use /rebuild.");
  });

  it("settles the existing rebuild card after an attachment committed before shutdown", async () => {
    const h = setup();
    const [record] = seedLegacyChatRecords(h.store, [spaceChannel.id]);
    const messageId = "fixture-attached-rebuild", now = new Date().toISOString();
    const progressCard = { channel: spaceChannel, id: `${space.name}/messages/rebuild-card` };
    h.store.admitInbound({ messageId, platform: spaceChannel.platform, channelRef: spaceChannel.id,
      sessionRecordId: record!.id, authorId: "42", text: "/rebuild", createdUtc: now, preemptive: false,
      commandResult: { replies: [], spaceMaintenance: { action: "rebuild", replyChannel: spaceChannel, progressCard } } });
    h.store.claimInbound(messageId, 0, now);
    expect(h.store.compareAndSwapAcpSession(record!.id, record!.acpSessionId, "already-rebuilt",
      { source: "fixture", cause: "rebuild attached", spaceMaintenance: { messageId, phase: "applied" } })).toBe(true);
    await h.adapter.recoverSpaceMaintenance();
    await vi.waitFor(() => expect(h.store.getInbound(messageId)).toMatchObject({
      state: "completed", commandResult: { replies: [] },
    }));
    expect(h.maintainSpace).not.toHaveBeenCalled();
    expect(h.request.mock.calls.filter(([, request]) => request.method === "PATCH")).toEqual([
      ["chat", expect.objectContaining({ url: expect.stringContaining(progressCard.id) })],
    ]);
    expect(h.request.mock.calls.filter(([, request]) => request.data?.text === "Rebuild finished.")).toHaveLength(1);
  });

  it.each([5, 6])("does not repeat command %s after ACK failure and a controller/store restart", async id => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gchat-config-receipt-")); dirs.push(dir);
    const db = path.join(dir, "seam.db");
    const h = setup(db);
    const ackFailure = new Error("Pub/Sub ACK unavailable");
    h.request.mockImplementation(async scope => {
      if (scope === "pubsub") throw ackFailure;
      return { name: "spaces/dm/messages/reply", thread: { name: "spaces/dm/threads/invocation" } };
    });
    const raw = event(id, id === 5 ? "/repo new" : "/effort high");
    await expect(h.deliver(raw)).rejects.toBe(ackFailure);
    expect((id === 5 ? h.applyRepoChange : h.configure)).toHaveBeenCalledOnce();
    expect(h.store.getInbound(admissionId(id))?.state).toBe("completed");
    h.store.close(); stores.delete(h.store);
    const restarted = setup(db);
    await restarted.deliver(raw, "redelivery-after-boot");
    expect(restarted.applyRepoChange).not.toHaveBeenCalled();
    expect(restarted.configure).not.toHaveBeenCalled();
    expect(restarted.ensureSessionRecord).not.toHaveBeenCalled();
    expect(restarted.request.mock.calls.map(([scope]) => scope)).toEqual(["pubsub"]);
  });

  it("redelivered /new with a different publication id creates and binds exactly one session Space", async () => {
    const h = setup();
    await h.deliver(event(1, "/new Another task"));
    await h.deliver(event(1, "/new Another task"), "redelivery");
    expect(h.request.mock.calls.filter(([scope]) => scope === "chat")).toHaveLength(1);
    expect(h.request.mock.calls.filter(([, r]) => r.method === "POST" && r.url.endsWith("/spaces"))).toHaveLength(1);
    expect(h.store.getByChannel("google-chat", "session-new")).toMatchObject({ parentRef: null });
    expect(h.ensureSessionRecord).not.toHaveBeenCalled();
    expect(h.request.mock.calls.filter(([scope]) => scope === "pubsub")).toHaveLength(2);
    expect(h.store.getInbound(admissionId(1))?.state).toBe("completed");
  });

  it("an ACK failure and a reopened SQLite store do not repeat /new", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gchat-command-receipt-")); dirs.push(dir);
    const db = path.join(dir, "seam.db");
    const h = setup(db);
    const ackFailure = Object.assign(new Error("Pub/Sub acknowledge unavailable"), { response: { status: 503 } });
    h.request.mockImplementation(async (scope, r) => {
      if (scope === "pubsub") throw ackFailure;
      return h.google(scope, r);
    });
    await expect(h.deliver(event(1, "/new Another task"))).rejects.toBe(ackFailure);
    h.store.close(); stores.delete(h.store);
    const restarted = setup(db);
    await restarted.deliver(event(1, "/new Another task"), "after-restart");
    expect(restarted.request.mock.calls.map(([scope]) => scope)).toEqual(["pubsub"]);
    expect(restarted.ensureSessionRecord).not.toHaveBeenCalled();
  });

  it("ACKs a deterministic reply failure once with its real cause, without repeating cancel or the failed reply", async () => {
    const h = setup();
    const cause = Object.assign(new Error("NOT_FOUND: command thread is not replyable"), { response: { status: 404 } });
    const error = vi.spyOn(logger, "error");
    h.request.mockImplementation(async scope => { if (scope === "chat") throw cause; return {}; });
    await h.deliver(event(2, "/cancel"));
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: cause, messageId: admissionId(2), command: "cancel" }),
      "Google Chat command reply rejected after execution; acknowledging event");
    expect(h.cancelChannel).toHaveBeenCalledOnce();
    expect(h.request.mock.calls.map(([scope]) => scope)).toEqual(["chat", "pubsub"]);
    await h.deliver(event(2, "/cancel"), "duplicate");
    expect(h.cancelChannel).toHaveBeenCalledOnce();
    expect(h.request.mock.calls.map(([scope]) => scope)).toEqual(["chat", "pubsub", "pubsub"]);
  });

  it("a committed model switch is not repeated when Pub/Sub ACK is retried", async () => {
    const h = setup();
    const cause = new Error("network dropped during Pub/Sub ACK");
    h.request.mockImplementation(async (scope, r) => {
      if (scope === "pubsub") throw cause;
      return { name: "spaces/dm/messages/reply", thread: r.data.thread };
    });
    await expect(h.deliver(event(4, "/model reviewed-model"))).rejects.toBe(cause);
    h.request.mockImplementation(async (_scope, r) => ({ name: "spaces/dm/messages/reply", thread: r.data?.thread }));
    await h.deliver(event(4, "/model reviewed-model"), "again");
    expect(h.applyModelChange).toHaveBeenCalledOnce();
    expect(h.request.mock.calls.filter(([scope]) => scope === "chat")).toHaveLength(1);
  });

  it.each([429, 503, undefined])("retries transient reply status %s through the write queue, not the command", async status => {
    const h = setup();
    const cause = Object.assign(new Error("transient Google write failure"), status ? { response: { status } } : {});
    let writes = 0;
    h.request.mockImplementation(async (scope, r) => {
      if (scope === "pubsub") return {};
      if (!writes++) throw cause;
      return { name: "spaces/dm/messages/reply", thread: r.data.thread };
    });
    await h.deliver(event(3, "/agent codex"));
    expect(h.applyAgentChange).toHaveBeenCalledOnce();
    expect(h.request.mock.calls.map(([scope]) => scope)).toEqual(["chat", "chat", "pubsub"]);
  });

  it("a retained transient reply survives reopening SQLite without re-executing the agent switch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gchat-pending-reply-")); dirs.push(dir);
    const db = path.join(dir, "seam.db");
    const h = setup(db);
    const cause = new Error("connection reset before reply delivery");
    vi.spyOn(h.adapter as any, "sendText").mockRejectedValueOnce(cause);
    await expect(h.deliver(event(3, "/agent codex"))).rejects.toBe(cause);
    h.store.close(); stores.delete(h.store);
    const restarted = setup(db);
    await restarted.deliver(event(3, "/agent codex"), "retry-reply");
    expect(restarted.applyAgentChange).not.toHaveBeenCalled();
    expect(restarted.request.mock.calls.map(([scope]) => scope)).toEqual(["chat", "pubsub"]);
    expect(restarted.request.mock.calls[0]![1].data.text).toBe("Agent switched to codex");
  });

  it("persists an unthreaded private reply across restart without changing or repeating the invocation's switch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gchat-root-reply-")); dirs.push(dir);
    const db = path.join(dir, "seam.db");
    const h = setup(db);
    const raw = event(3, "/agent codex");
    const command = { ...raw, message: { ...raw.message, name: "spaces/dm/messages/invocation.invocation", threadReply: false } };
    const messageId = `gchat_${createHash("sha256").update(command.message.name).digest("base64url")}`;
    const cause = new Error("connection reset before private root reply delivery");
    vi.spyOn(h.adapter as any, "sendText").mockRejectedValueOnce(cause);
    await expect(h.deliver(command)).rejects.toBe(cause);
    expect(h.applyAgentChange.mock.calls[0]![0]).toEqual({ platform: "google-chat", id: "dm.invocation", parentId: "dm" });
    expect(h.store.getInbound(messageId)).toMatchObject({ sessionRecordId: "google-chat:dm.invocation",
      commandResult: { replies: [{ channel: { platform: "google-chat", id: "dm" }, text: "Agent switched to codex", index: 0 }] } });
    h.store.close(); stores.delete(h.store);
    const restarted = setup(db);
    await restarted.deliver(command, "retry-root-reply");
    expect(restarted.applyAgentChange).not.toHaveBeenCalled();
    expect(restarted.request.mock.calls.map(([scope]) => scope)).toEqual(["chat", "pubsub"]);
    expect(restarted.request.mock.calls[0]![1].data).toMatchObject({ text: "Agent switched to codex",
      privateMessageViewer: { name: "users/42" } });
    expect(restarted.request.mock.calls[0]![1].data).not.toHaveProperty("thread");
    await restarted.deliver(command, "ack-redelivery");
    expect(restarted.request.mock.calls.map(([scope]) => scope)).toEqual(["chat", "pubsub", "pubsub"]);
  });

  it("never turns a command receipt into a recovered agent prompt or supersedes it with a normal message", () => {
    const h = setup();
    const base = { platform: "google-chat", channelRef: "dm.invocation", sessionRecordId: "google-chat:dm.invocation",
      authorId: "42", text: "/agent codex", createdUtc: "2026-10-10T00:00:00Z", preemptive: false };
    h.store.admitInbound({ ...base, messageId: "command", commandResult: { replies: [] } } as any);
    h.store.claimInbound("command", 0, base.createdUtc);
    expect(h.store.listInboundNonterminal()).toEqual([]);
    expect(h.store.recoverAllInbound(base.createdUtc)).toEqual([]);
    h.store.admitInbound({ ...base, messageId: "ordinary", text: "real prompt", preemptive: true });
    expect(h.store.getInbound("command")?.state).toBe("running");
    expect(h.store.listInboundNonterminal().map(row => row.messageId)).toEqual(["ordinary"]);
  });
});
