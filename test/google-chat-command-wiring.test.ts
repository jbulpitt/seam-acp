import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { seedLegacyChatRecords } from "./helpers/google-chat-legacy-fixture.js";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import { PubSubPullTransport } from "../packages/core/src/platforms/google-chat/transport.js";
import type { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";

const channel = { platform: "google-chat", id: "dm.thread", parentId: "dm" };
const privateRoot = "spaces/dm/threads/pB-Jq3TxSfk";
const privateRootError = "Can't create a private message as a threaded reply to another private message.";
const logger = pino({ level: "silent" });
const stores: SessionStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); vi.restoreAllMocks(); });
const event = (id: number, text: string) => ({ type: "MESSAGE", space: { name: "spaces/dm" },
  user: { name: "users/42", displayName: "Tester" },
  message: { name: `spaces/dm/messages/command-${id}`, argumentText: text, text, slashCommand: { commandId: id },
    thread: { name: "spaces/dm/threads/thread" }, threadReply: true } });
const rootEvent = (id: number, text: string, threadReply?: boolean) => {
  const raw = event(id, text);
  return { ...raw, message: { ...raw.message, name: "spaces/dm/messages/pB-Jq3TxSfk.pB-Jq3TxSfk",
    thread: { name: privateRoot }, threadReply } };
};

function setup(rejectPrivateRoot = false) {
  const store = new SessionStore(":memory:"); stores.push(store);
  seedLegacyChatRecords(store, ["dm.thread", "dm.pB-Jq3TxSfk"]);
  const messages: any[] = [];
  const request = vi.fn(async (scope: string, r: any): Promise<any> => {
    if (scope === "pubsub") return {};
    if (rejectPrivateRoot && r.data?.thread?.name === privateRoot && r.data?.privateMessageViewer) {
      throw Object.assign(new Error(privateRootError), { response: { status: 400 } });
    }
    messages.push(r.data);
    return { name: "spaces/dm/messages/app", thread: r.data?.thread ?? { name: "spaces/dm/threads/new" } };
  });
  const adapter = new GoogleChatAdapter({ api: { request }, subscription: "projects/test/subscriptions/events",
    allowedUserIds: new Set(["users/42", "users/43"]), defaultCwd: "/projects", logger, writeIntervalMs: 0 });
  const normal = vi.fn((message: any) => message.onAdmitted());
  adapter.onMessage(normal);
  const record = { id: "google-chat:dm.thread", platform: "google-chat", channelRef: "dm.thread", parentRef: "dm",
    agentId: "claude", acpSessionId: "saved-session", configJson: "{}" };
  const ensureSessionRecord = vi.fn(() => record);
  const describeConfig = vi.fn(() => ({ agent: { value: "claude" }, model: { value: "claude-reviewed" },
    cwd: { value: "/projects/old" }, effort: { value: "low" }, location: { value: "remote" } }));
  const applyRepoChange = vi.fn(async () => ({ ok: true, message: "Repo set. Session reset.", sessionReset: true, resetPending: false }));
  const configure = vi.fn(async () => ({ ok: true, applied: { effort: "high" }, sessionReset: false, runtimeReloaded: false, warnings: [] }));
  const applyAgentChange = vi.fn(async (_ch, _record, _arg, _actor, respond) => {
    await respond("Switched agent, native outcome"); return { ok: true, message: "native" };
  });
  const applyModelChange = vi.fn(async (_ch, _record, _arg, _actor, respond) => {
    await respond("Switched model, native outcome"); return { ok: true, message: "native" };
  });
  const cancelChannel = vi.fn(async () => ({ parked: null, cancelled: { cancelled: true, starting: false },
    outcome: "idle", queue: { state: "idle", queued: 0 } }));
  const maintainSpace = vi.fn<Orchestrator["maintainSpace"]>(async () => ({ status: "done", reply: "killed" }));
  (adapter as any).setCommandDeps?.({ store, router: { ensureSessionRecord, describeConfig, bindRecordLocation: () => "local", listProfiles: () => [{ id: "claude", displayName: "Claude" }] },
    mutation: { readThreadPresetEntry: () => undefined, applyThreadOverlay: () => ({ ok: true }) },
    runtimeTransition: { applyAgentChange, applyModelChange, configure }, cancelChannel, maintainSpace,
    configPlan: { applyRepoChange, listRepos: async () => ["/projects/old", "/projects/new"] },
    modelCatalog: { effortChoices: () => ["low", "high"], models: () => [{ id: "claude-reviewed", displayName: "Claude reviewed" }], model: (_binding: unknown, id: string) => ({ id }) } });
  const transport = new PubSubPullTransport({ api: { request }, subscription: "projects/test/subscriptions/events", logger,
    receive: (...args: any[]) => (adapter.receiveEvent as any)(...args) });
  const deliver = (raw: unknown, id = "command") => transport.process({ ackId: `ack-${id}`, message: { messageId: `pubsub-${id}`,
    data: Buffer.from(JSON.stringify(raw)).toString("base64") } });
  return { adapter, request, store, messages, normal, record, ensureSessionRecord, describeConfig, applyAgentChange,
    applyModelChange, cancelChannel, maintainSpace, deliver, applyRepoChange, configure };
}

const namedSpace = { name: "spaces/maintenance-fixture", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" };
const namedTopic = { name: `${namedSpace.name}/threads/topic` };
function maintenanceCommand(command: "reset" | "rebuild") {
  const raw = event(command === "reset" ? 12 : 11, `/${command}`);
  return { ...raw, space: namedSpace, message: { ...raw.message, name: `${namedSpace.name}/messages/${command}`, thread: namedTopic } };
}

function resetClick(h: ReturnType<typeof setup>) {
  const [button] = h.messages[0].cardsV2[0].card.sections[0].widgets.find((widget: any) => widget.buttonList).buttonList.buttons;
  expect(button.text).toBe("Confirm reset");
  return { type: "CARD_CLICKED", space: namedSpace, user: { name: "users/42" },
    message: { name: `${namedSpace.name}/messages/confirm-card`, thread: namedTopic },
    action: { actionMethodName: button.onClick.action.function, parameters: button.onClick.action.parameters } };
}

describe("Google Chat Space maintenance commands", () => {
  it.each(["reset", "rebuild"] as const)("gives a one-line /%s refusal in a DM", async command => {
    const h = setup(), raw = event(command === "reset" ? 12 : 11, `/${command}`);
    await h.deliver({ ...raw, space: { name: "spaces/dm", spaceType: "DIRECT_MESSAGE" } });
    expect(h.messages).toEqual([expect.objectContaining({ text: `/${command} only works in Spaces.` })]);
    expect(h.maintainSpace).not.toHaveBeenCalled();
    expect(h.normal).not.toHaveBeenCalled();
  });

  it("uses the root Space from a topic and returns the original history failure", async () => {
    const h = setup();
    const [record] = seedLegacyChatRecords(h.store, ["maintenance-fixture", "maintenance-fixture.topic"]);
    h.maintainSpace.mockResolvedValueOnce({ status: "failed", reply: "killed", error: "Google Chat history access was denied." });
    await h.deliver(maintenanceCommand("rebuild"));
    expect(h.maintainSpace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(record!), "rebuild", true,
      expect.objectContaining({ cardStyle: "simple" }));
    expect(h.messages).toEqual([expect.objectContaining({
      text: "Couldn't rebuild. Google Chat history access was denied.",
      privateMessageViewer: { name: "users/42" }, thread: namedTopic,
    })]);
    expect(h.normal).not.toHaveBeenCalled();
  });

  it("asks once and applies one reset even if the command and click are delivered again", async () => {
    const h = setup();
    const [record] = seedLegacyChatRecords(h.store, ["maintenance-fixture"]);
    const command = maintenanceCommand("reset");
    await h.deliver(command);
    await h.deliver(command, "command-redelivery");
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toMatchObject({ privateMessageViewer: { name: "users/42" }, thread: namedTopic });
    expect(h.maintainSpace).not.toHaveBeenCalled();
    const click = resetClick(h);
    await h.deliver({ ...click, user: { name: "users/43" } }, "wrong-user");
    expect(h.maintainSpace).not.toHaveBeenCalled();
    await h.deliver(click, "confirmed");
    await h.deliver(click, "confirmed");
    await h.deliver(click, "second-click");
    expect(h.maintainSpace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(record!), "reset", true,
      { cardStyle: "simple", expectedAcpSessionId: record!.acpSessionId, maintenanceCommandId: expect.any(String) });
    const edits = h.request.mock.calls.filter(([, request]) => request.method === "PATCH");
    expect(edits).toHaveLength(2);
    expect(JSON.stringify(edits[0]![1].data.cardsV2)).toContain("Resetting…");
    expect(JSON.stringify(edits[1]![1].data.cardsV2)).toContain("Seam is starting fresh. Your messages are still here. To have Seam read them again, use /rebuild.");
    expect(edits.map(([, request]) => JSON.stringify(request.data.cardsV2)).join("")).not.toContain("Confirm reset");
    expect(h.normal).not.toHaveBeenCalled();
  });

  it("refuses confirmation after the Space's conversation changed", async () => {
    const h = setup();
    const [record] = seedLegacyChatRecords(h.store, ["maintenance-fixture"]);
    await h.deliver(maintenanceCommand("reset"));
    h.store.upsert({ ...record!, acpSessionId: "new-conversation" }, { source: "fixture", cause: "conversation changed" });
    await h.deliver(resetClick(h), "stale");
    expect(h.maintainSpace).not.toHaveBeenCalled();
    expect(JSON.stringify(h.messages.at(-1)?.cardsV2)).toContain("The conversation changed. Run /reset again.");
  });

  it("admits a message from the same Space during rebuild and acknowledges rebuild after its result", async () => {
    const h = setup();
    seedLegacyChatRecords(h.store, ["maintenance-fixture"]);
    let finish!: () => void;
    const inProgress = new Promise<void>(resolve => { finish = resolve; });
    h.maintainSpace.mockImplementationOnce(async () => {
      await inProgress;
      return { status: "done", reply: "cancelled" };
    });
    const running = h.deliver(maintenanceCommand("rebuild"), "rebuild");
    const later = h.deliver({ type: "MESSAGE", space: namedSpace, user: { name: "users/42" },
      message: { name: `${namedSpace.name}/messages/waiting`, text: "SYNTHETIC MESSAGE", thread: namedTopic, threadReply: true } }, "waiting");
    try {
      await vi.waitFor(() => expect(h.normal).toHaveBeenCalledOnce());
      await later;
      expect(h.request.mock.calls.filter(([, request]) => request.data?.ackIds).map(([, request]) => request.data.ackIds)).toEqual([["ack-waiting"]]);
      expect(h.messages).toEqual([]);
    } finally {
      finish();
      await Promise.all([running, later]);
    }
    expect(h.messages[0].text).toBe("Rebuild finished.");
    expect(h.normal).toHaveBeenCalledOnce();
    expect(h.request.mock.calls.at(-1)![1].data.ackIds).toEqual(["ack-rebuild"]);
  });
});

describe("merged Google Chat commands wired before ordinary turn admission", () => {
  it.each([5, 6])("makes command %s private and unthreaded at the top level, without admitting a turn", async id => {
    const h = setup(true);
    await h.deliver(rootEvent(id, id === 5 ? "/repo new" : "/effort high"));
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toMatchObject({ privateMessageViewer: { name: "users/42" } });
    expect(h.messages[0]).not.toHaveProperty("thread");
    const selected = id === 5 ? h.applyRepoChange : h.configure;
    expect(selected).toHaveBeenCalledOnce();
    expect(h.ensureSessionRecord).not.toHaveBeenCalled();
    expect(h.normal).not.toHaveBeenCalled();
  });

  it.each([5, 6])("makes bare command %s private in its invoking DM thread", async id => {
    const h = setup();
    const raw = event(id, id === 5 ? "/repo" : "/effort");
    await h.deliver({ ...raw, message: { ...raw.message, argumentText: null } });
    expect(h.messages[0]).toMatchObject({ thread: { name: "spaces/dm/threads/thread" }, privateMessageViewer: { name: "users/42" } });
    expect(JSON.stringify(h.messages[0].cardsV2)).toContain(id === 5 ? "/projects/old" : "low");
    expect(JSON.stringify(h.messages[0].cardsV2)).toContain(id === 5 ? "/projects/new" : "high");
    expect(h.applyRepoChange).not.toHaveBeenCalled();
    expect(h.configure).not.toHaveBeenCalled();
    expect(h.normal).not.toHaveBeenCalled();
  });

  it.each([[5, "THREADED_MESSAGES"], [6, "THREADED_MESSAGES"], [5, "UNTHREADED_MESSAGES"], [6, "UNTHREADED_MESSAGES"]])
    ("maps command %s in a %s Space through channelFor without an @mention", async (id, state) => {
      const h = setup();
      const raw = event(Number(id), id === 5 ? "/repo new" : "/effort high");
      if (state === "UNTHREADED_MESSAGES") seedLegacyChatRecords(h.store, ["dm"]);
      await h.deliver({ ...raw, space: { ...raw.space, spaceType: "SPACE", spaceThreadingState: state } });
      const expected = state === "UNTHREADED_MESSAGES" ? "dm" : "dm.thread";
      expect(h.ensureSessionRecord).not.toHaveBeenCalled();
      expect(h.store.getByChannel("google-chat", expected)).toBeDefined();
      expect((id === 5 ? h.applyRepoChange : h.configure)).toHaveBeenCalledOnce();
      expect(h.messages[0]).toMatchObject({ privateMessageViewer: { name: "users/42" } });
      if (state === "UNTHREADED_MESSAGES") expect(h.messages[0]).not.toHaveProperty("thread");
      else expect(h.messages[0].thread.name).toBe("spaces/dm/threads/thread");
      expect(h.normal).not.toHaveBeenCalled();
    });

  it.each([[3, "agent", "claude"], [4, "model", "claude-reviewed"]])
    ("opens a picker for bare command %s with null argumentText, preserving the saved session", async (id, command, current) => {
      const h = setup();
      const before = structuredClone(h.record);
      const raw = event(Number(id), `/${command}`);
      await h.deliver({ ...raw, message: { ...raw.message, argumentText: null } });
      expect(h.applyAgentChange).not.toHaveBeenCalled();
      expect(h.applyModelChange).not.toHaveBeenCalled();
      expect(h.normal).not.toHaveBeenCalled();
      expect(h.record).toEqual(before);
      expect(h.messages[0]).toHaveProperty("cardsV2");
      expect(JSON.stringify(h.messages[0].cardsV2)).toContain(current);
      expect(h.request.mock.calls.at(-1)).toEqual(["pubsub", expect.objectContaining({
        data: { ackIds: ["ack-command"] },
      })]);
    });

  it.each([[2, "/cancel"], [3, "/agent codex"], [4, "/model native-model"]])
    ("delivers a visible private top-level reply for command %s without moving its action's session", async (id, text) => {
      const h = setup(true);
      const error = vi.spyOn(logger, "error");
      const raw = rootEvent(Number(id), String(text));
      await h.deliver(raw);
      expect(h.messages).toHaveLength(1);
      expect(h.request.mock.calls[0]).toEqual(["chat", expect.objectContaining({
        data: expect.objectContaining({ privateMessageViewer: { name: "users/42" } }),
      })]);
      expect(h.request.mock.calls[0]![1].data).not.toHaveProperty("thread");
      expect(h.request.mock.calls[0]![1].params).not.toHaveProperty("messageReplyOption");
      const action = id === 2 ? h.cancelChannel : id === 3 ? h.applyAgentChange : h.applyModelChange;
      expect(action.mock.calls[0]![0]).toEqual({ platform: "google-chat", id: "dm.pB-Jq3TxSfk", parentId: "dm" });
      expect(error).not.toHaveBeenCalled();
      expect(h.normal).not.toHaveBeenCalled();
      expect(h.request.mock.calls.at(-1)![0]).toBe("pubsub");
    });

  it.each([[3, "agent", "claude", undefined], [4, "model", "claude-reviewed", false]])
    ("delivers bare command %s picker from a top-level private invocation", async (id, command, current, threadReply) => {
      const h = setup(true);
      const before = structuredClone(h.record);
      const raw = rootEvent(Number(id), `/${command}`, threadReply as boolean | undefined);
      await h.deliver({ ...raw, message: { ...raw.message, argumentText: null } });
      expect(h.messages).toEqual([expect.objectContaining({
        cardsV2: expect.any(Array), privateMessageViewer: { name: "users/42" },
      })]);
      expect(h.messages[0]).not.toHaveProperty("thread");
      expect(JSON.stringify(h.messages[0].cardsV2)).toContain(current);
      expect(h.applyAgentChange).not.toHaveBeenCalled();
      expect(h.applyModelChange).not.toHaveBeenCalled();
      expect(h.record).toEqual(before);
      expect(h.normal).not.toHaveBeenCalled();
      expect(h.request.mock.calls.at(-1)![0]).toBe("pubsub");
    });

  it("ACKs a reply's permanent NOT_FOUND after execution, logging the real cause instead of retrying the effect", async () => {
    const h = setup();
    const cause = Object.assign(new Error("NOT_FOUND: requested command thread was not found"),
      { response: { status: 404 } });
    const error = vi.spyOn(logger, "error");
    h.request.mockImplementation(async (_scope, r) => {
      if (r.params?.messageReplyOption === "REPLY_MESSAGE_OR_FAIL") throw cause;
      return { name: "spaces/dm/messages/doT0sHl7beg.doT0sHl7beg", thread: { name: "spaces/dm/threads/doT0sHl7beg" } };
    });
    await h.deliver(event(2, "/cancel"));
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: cause }),
      "Google Chat command reply rejected after execution; acknowledging event");
    expect(h.request.mock.calls.map(([scope]) => scope)).toEqual(["chat", "pubsub"]);
    expect(h.normal).not.toHaveBeenCalled();
  });

  it("keeps every split command reply private and in the invocation thread before ACK", async () => {
    const h = setup();
    h.applyModelChange.mockImplementation(async (_ch, _record, _arg, _actor, respond) => {
      const message = "Native model response. ".repeat(2000);
      await respond(message); return { ok: true, message };
    });
    await h.deliver(event(4, "/model native-model"));
    const writes = h.request.mock.calls.filter(([scope]) => scope === "chat");
    expect(writes.length).toBeGreaterThan(1);
    for (const [, req] of writes) expect(req).toMatchObject({
      params: { messageReplyOption: "REPLY_MESSAGE_OR_FAIL" },
      data: { thread: { name: "spaces/dm/threads/thread" }, privateMessageViewer: { name: "users/42" } },
    });
    expect(h.request.mock.calls.at(-1)![0]).toBe("pubsub");
  });

  it.each([
    [[{}], "Cancelled the waiting message."],
    [[{}, {}], "Cancelled the waiting messages."],
  ])("/cancel on waiting messages alone says what it cancelled", async (parts, text) => {
    const h = setup();
    h.cancelChannel.mockResolvedValueOnce({ outcome: "idle", cancelled: { cancelled: false, starting: false },
      parked: { parts, revision: 1 }, queue: { state: "idle", queued: 0 } } as any);
    await h.deliver(event(2, "/cancel"));
    expect(h.request.mock.calls[0]![1].data.text).toBe(text);
  });

  it.each([
    ["idle", "Reply stopped. Also cancelled the waiting message."],
    ["cancelled", "Reply stopped. Also cancelled the waiting message."],
    ["killed", "Reply stopped. Also cancelled the waiting message."],
    ["unacknowledged", "Couldn't confirm the reply stopped. Also cancelled the waiting message."],
  ])("/cancel on a running reply (%s) also says the waiting message was cancelled", async (outcome, text) => {
    const h = setup();
    h.cancelChannel.mockResolvedValueOnce({ outcome, cancelled: { cancelled: true, starting: false },
      parked: { parts: [{}], revision: 1 }, queue: { state: "idle", queued: 0 } } as any);
    await h.deliver(event(2, "/cancel"));
    expect(h.request.mock.calls[0]![1].data.text).toBe(text);
  });

  it("cancels the calling thread directly, without turning /cancel into a newer prompt", async () => {
    const h = setup();
    await h.deliver(event(2, "/cancel"));
    expect(h.cancelChannel).toHaveBeenCalledExactlyOnceWith(channel, { force: true });
    expect(h.normal).not.toHaveBeenCalled();
    expect(h.request.mock.calls[0]![1].data.text).toBe("Reply stopped.");
    expect(h.request.mock.calls.at(-1)![0]).toBe("pubsub");
  });

  it.each([[3, "/agent codex@remote", "codex@remote"], [4, "/model native-unlisted-id", "native-unlisted-id"]])
    ("passes command %s through the merged action map and RuntimeTransition unchanged", async (id, text, args) => {
      const h = setup();
      await h.deliver(event(Number(id), String(text)));
      const selected = id === 3 ? h.applyAgentChange : h.applyModelChange;
      expect(selected).toHaveBeenCalledExactlyOnceWith(channel, expect.objectContaining({ id: "google-chat:dm.thread" }),
        args, { id: "42", name: "Tester" }, expect.any(Function));
      expect(h.ensureSessionRecord).not.toHaveBeenCalled();
      expect(h.normal).not.toHaveBeenCalled();
      expect(h.request.mock.calls[0]![1].data.thread.name).toBe("spaces/dm/threads/thread");
      expect(h.request.mock.calls.at(-1)![0]).toBe("pubsub");
    });

  it("routes APP_COMMAND through the same canonical channel action", async () => {
    const h = setup();
    await h.deliver({ type: "APP_COMMAND", space: { name: "spaces/dm" }, thread: { name: "spaces/dm/threads/thread" },
      user: { name: "users/42", displayName: "Tester" },
      appCommandMetadata: { appCommandId: 2, appCommandType: "SLASH_COMMAND" } });
    expect(h.cancelChannel).toHaveBeenCalledExactlyOnceWith(channel, { force: true });
    expect(h.normal).not.toHaveBeenCalled();
  });

  it("keeps a quick command's private reply in its public context thread", async () => {
    const h = setup();
    await h.deliver({ type: "APP_COMMAND", space: { name: "spaces/dm" }, user: { name: "users/42" },
      message: { name: "spaces/dm/messages/public.public", text: "public context", threadReply: false,
        thread: { name: privateRoot } },
      appCommandMetadata: { appCommandId: 2, appCommandType: "QUICK_COMMAND" } });
    expect(h.cancelChannel).toHaveBeenCalledExactlyOnceWith({ platform: "google-chat", id: "dm.pB-Jq3TxSfk", parentId: "dm" }, { force: true });
    expect(h.messages).toEqual([expect.objectContaining({
      thread: { name: privateRoot }, privateMessageViewer: { name: "users/42" },
    })]);
    expect(h.request.mock.calls.at(-1)![0]).toBe("pubsub");
  });

  it("does not ACK while a command is still committing its real core operation", async () => {
    const h = setup();
    let commit!: () => void;
    h.applyModelChange.mockImplementation(async (_ch, _record, _arg, _actor, respond) => {
      await new Promise<void>(resolve => { commit = resolve; });
      await respond("Committed"); return { ok: true, message: "Committed" };
    });
    const processing = h.deliver(event(4, "/model native-model"));
    await vi.waitFor(() => expect(h.applyModelChange).toHaveBeenCalledOnce());
    expect(h.request).not.toHaveBeenCalled();
    commit(); await processing;
    expect(h.request.mock.calls.map(call => call[0])).toEqual(["chat", "pubsub"]);
  });

  it("reports a real cancel error, never a false cancellation success", async () => {
    const h = setup();
    h.cancelChannel.mockResolvedValueOnce({ parked: null, cancelled: { cancelled: false, starting: false },
      error: new Error("ECONNRESET while signalling the native runtime") } as any);
    await h.deliver(event(2, "/cancel"));
    expect(h.request.mock.calls[0]![1].data.text).toContain("ECONNRESET while signalling the native runtime");
    expect(h.request.mock.calls[0]![1].data.text).not.toBe("Reply stopped.");
  });

  it("preserves a thrown transition error for Pub/Sub redelivery without admitting a prompt", async () => {
    const h = setup();
    const cause = new Error("native session config write failed");
    h.applyModelChange.mockRejectedValueOnce(cause);
    await expect(h.deliver(event(4, "/model native-model"))).rejects.toBe(cause);
    expect(h.request).not.toHaveBeenCalled();
    expect(h.normal).not.toHaveBeenCalled();
  });

  it("leaves ordinary DM messages on the existing durable admission path", async () => {
    const h = setup();
    const raw: any = event(4, "hello"); delete raw.message.slashCommand;
    await h.deliver(raw);
    expect(h.normal).toHaveBeenCalledOnce();
    expect(h.applyModelChange).not.toHaveBeenCalled();
    expect(h.cancelChannel).not.toHaveBeenCalled();
  });
});
