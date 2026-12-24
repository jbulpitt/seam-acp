import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import type { ComponentEvent, ElicitationCardPost } from "../packages/core/src/platforms/chat-adapter.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import { PubSubPullTransport } from "../packages/core/src/platforms/google-chat/transport.js";
import { SECRET_TTL_MS } from "../packages/core/src/core/thread-secrets.js";
import { PluginHost } from "../packages/core/src/plugins/host.js";
import { NativeElicitation } from "../packages/core/src/plugins/native-elicitation/service.js";
import { CODE_TTL_MS, FORM_TTL_MS, NATIVE_ELICITATION_DISPATCH_PREFIX } from "../packages/core/src/plugins/native-elicitation/requests.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { userQueueFixture } from "./helpers/user-message-queue.js";
import { testSessionRouter } from "./helpers/session-fixture.js";

const logger = pino({ level: "silent" });
const channel = { platform: "discord", id: "thread", parentId: "project" };
const owner = { sessionId: "session-a", acpSessionId: "acp-a", channel, userId: "42", location: "dev" };
const form = {
  reason: "Details for your report",
  fields: [{ name: "summary", label: "Summary", style: "paragraph" }, { name: "date", label: "Date", required: false }],
};
const answer = "A private synthetic answer\nsecond line";
const temporary: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of temporary.splice(0).reverse()) await cleanup(); });

function fixture() {
  let now = Date.now(), current = true;
  const store = new SessionStore(":memory:");
  temporary.push(() => store.close());
  const requests = store.openNativeElicitationRequests();
  const cards = {
    sendElicitationCard: vi.fn(async (_channel: typeof channel, _card: ElicitationCardPost) => ({ channel, id: "card" })),
    editElicitationCard: vi.fn(async () => {}),
  };
  const writeAnswer = vi.fn(async (_location: string, _dir: string, _bytes: Buffer, _expiresAt: number) => ({ path: "/host/native/answers.json" }));
  const warn = vi.fn();
  const service = new NativeElicitation({
    requests, cards, writeAnswer, isCurrent: () => current, now: () => now, warn,
    loginPlatforms: new Set(["google-chat"]),
    admit: async (spec, consume) => { store.admitTriggeredDispatch(spec, consume); },
  });
  return { store, requests, cards, writeAnswer, warn, service, now: () => now, advance: (delta: number) => { now += delta; }, replaceSession: () => { current = false; } };
}

function click(id: string, action: string, options: Partial<ComponentEvent> = {}): ComponentEvent {
  return {
    interactionId: "interaction", customId: `native-elicitation:${action}:${id}`,
    userId: owner.userId, userName: "Test user", channel, messageId: "card",
    kind: action === "submit" ? "modal" : "button", replyEphemeral: vi.fn(async () => {}),
    showModal: vi.fn(async () => {}),
    ...options,
  } as ComponentEvent;
}

describe("native elicitation lifecycle", () => {
  it("opens a Discord modal for the requester and transfers the answer only to the owning runtime", async () => {
    const f = fixture();
    const { requestId } = await f.service.request(owner, form);
    expect(JSON.stringify(f.cards.sendElicitationCard.mock.calls)).not.toContain(form.reason);
    const other = click(requestId, "open", { userId: "99" });
    await f.service.interact(other);
    expect(other.showModal).not.toHaveBeenCalled();
    const open = click(requestId, "open");
    await f.service.interact(open);
    expect(open.showModal).toHaveBeenCalledWith(expect.objectContaining({
      title: form.reason, customId: `native-elicitation:submit:${requestId}`,
      inputs: [expect.objectContaining({ id: "summary", style: "paragraph", required: true }),
        expect.objectContaining({ id: "date", required: false })],
    }));
    const submit = click(requestId, "submit", { messageId: "", fields: { summary: answer } });
    await f.service.interact(submit);
    await f.service.interact(submit);
    expect(f.writeAnswer).toHaveBeenCalledOnce();
    const [location, dir, bytes] = f.writeAnswer.mock.calls[0]!;
    expect(location).toBe(owner.location);
    expect(dir).toMatch(/^native-/);
    expect(JSON.parse(bytes.toString())).toEqual({ summary: answer });
    const spec = f.store.turnAttempts.get(NATIVE_ELICITATION_DISPATCH_PREFIX + requestId)!.spec;
    expect(spec).toMatchObject({ target: channel.id, session: "live", responderUserId: owner.userId });
    expect(JSON.stringify([spec, f.requests.get(requestId), f.cards.editElicitationCard.mock.calls])).not.toContain(answer);
    expect(f.service.instructions(spec, owner).join(" ")).toContain("/host/native/answers.json");
    expect(f.service.instructions(spec, { ...owner, acpSessionId: "acp-next" }).join(" ")).not.toContain("/host/native/answers.json");
    expect(f.service.instructions(spec, { ...owner, location: "other-host" }).join(" ")).not.toContain("/host/native/answers.json");
  });

  it("uses the existing credential-field policy and rejects missing required answers", async () => {
    const f = fixture();
    await expect(f.service.request(owner, { reason: "Confirm sign-in", fields: [{ name: "key", label: "Password" }] }))
      .rejects.toThrow(/credential store/);
    expect(f.cards.sendElicitationCard).not.toHaveBeenCalled();
    const { requestId } = await f.service.request(owner, form);
    const submit = click(requestId, "submit", { fields: { date: "Optional answer" } });
    await f.service.interact(submit);
    expect(submit.replyEphemeral).toHaveBeenCalledWith(expect.stringContaining("required fields"));
    expect(f.writeAnswer).not.toHaveBeenCalled();
    expect(f.requests.get(requestId)?.status).toBe("open");
  });

  it("closes a cancelled card without a follow-up turn", async () => {
    const f = fixture();
    const { requestId } = await f.service.request(owner, form);
    await expect(f.service.cancel(owner, requestId)).resolves.toMatchObject({ status: "cancelled" });
    await f.service.sweep();
    expect(f.requests.get(requestId)?.status).toBe("cancelled");
    expect(f.cards.editElicitationCard).toHaveBeenCalledOnce();
    expect(f.store.turnAttempts.get(NATIVE_ELICITATION_DISPATCH_PREFIX + requestId)).toBeNull();
  });

  it("carries the cause of a failed card post to the agent and the log", async () => {
    const f = fixture();
    f.cards.sendElicitationCard.mockRejectedValueOnce(new Error("Request failed with status code 403"));
    await expect(f.service.request(owner, form)).rejects.toThrow("status code 403");
    expect(f.warn).toHaveBeenCalledWith(expect.stringContaining("post"), "Request failed with status code 403");
  });

  it("logs why a form did not open or a card did not update", async () => {
    const f = fixture();
    const { requestId } = await f.service.request(owner, form);
    await f.service.interact(click(requestId, "open", { showModal: vi.fn(async () => { throw new Error("modal refused"); }) }));
    expect(f.warn).toHaveBeenLastCalledWith(expect.stringContaining("open"), "modal refused");
    f.cards.editElicitationCard.mockRejectedValue(new Error("edit refused"));
    await f.service.interact(click(requestId, "submit", { fields: { summary: answer } }));
    expect(f.warn).toHaveBeenLastCalledWith(expect.stringContaining("card update"), "edit refused");
    await f.service.sweep();
    expect(f.warn).toHaveBeenLastCalledWith(expect.stringContaining("card update"), "edit refused");
    vi.spyOn(f.requests, "due").mockImplementationOnce(() => { throw new Error("database is locked"); });
    await f.service.sweep();
    expect(f.warn).toHaveBeenLastCalledWith(expect.stringContaining("sweep"), "database is locked");
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain(JSON.stringify(answer).slice(1, -1));
  });

  it.each([[false, "Open the request and try again."], [true, "Press Submit again."]])(
    "says how to retry a failed delivery (inline form: %s)", async (inline, retry) => {
      const f = fixture();
      const { requestId } = await f.service.request(owner, form);
      if (inline) f.requests.attach(requestId, "privateForm", { channel, id: "private" });
      f.writeAnswer.mockRejectedValueOnce(new Error("bridge \"dev\" is not connected"));
      const submit = click(requestId, "submit", { fields: { summary: answer } });
      await f.service.interact(submit);
      expect(submit.replyEphemeral).toHaveBeenCalledWith(expect.stringContaining(`is not connected). ${retry}`));
    });

  it.each(["declined", "expired"] as const)("closes %s requests and admits one continuation", async status => {
    const f = fixture();
    const { requestId } = await f.service.request(owner, form);
    if (status === "declined") await f.service.interact(click(requestId, "decline"));
    if (status === "expired") {
      f.advance(FORM_TTL_MS);
      await f.service.sweep();
    }
    await f.service.interact(click(requestId, "submit", { fields: { summary: answer } }));
    expect(f.requests.get(requestId)?.status).toBe(status);
    expect(f.cards.editElicitationCard).toHaveBeenCalledOnce();
    expect(f.writeAnswer).not.toHaveBeenCalled();
    const spec = f.store.turnAttempts.get(NATIVE_ELICITATION_DISPATCH_PREFIX + requestId)!.spec;
    expect(f.service.instructions(spec, owner).join(" ")).toContain(status);
  });

  it("keeps a failed transfer open, accepts a retry, and rejects a replaced session", async () => {
    const f = fixture();
    let release!: () => void;
    const transferring = new Promise<void>(resolve => { release = resolve; });
    const { requestId } = await f.service.request(owner, form);
    f.writeAnswer.mockRejectedValueOnce(new Error(answer));
    const submit = click(requestId, "submit", { fields: { summary: answer } });
    await f.service.interact(submit);
    expect(submit.replyEphemeral).toHaveBeenCalledWith(expect.stringContaining("Could not deliver the response ([redacted])"));
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain(JSON.stringify(answer).slice(1, -1));
    expect(f.requests.get(requestId)?.status).toBe("open");
    f.writeAnswer.mockImplementationOnce(async () => {
      await transferring;
      return { path: "/host/native/answers.json" };
    });
    const handling = f.service.interact(submit);
    f.replaceSession();
    release();
    await handling;
    expect(f.requests.get(requestId)?.status).toBe("cancelled");
    expect(f.store.turnAttempts.get(NATIVE_ELICITATION_DISPATCH_PREFIX + requestId)).toBeNull();
  });
});

describe("native Google Chat elicitation through the plugin and Pub/Sub", () => {
  it("posts a private inline form, admits an answer once, and closes both cards", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "native-elicitation-"));
    temporary.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new SessionStore(path.join(dir, "seam.db"));
    temporary.push(() => store.close());
    const googleChannel = { platform: "google-chat", id: "dm.thread", parentId: "dm" };
    const chatThread = { name: "spaces/dm/threads/thread" };
    const now = new Date().toISOString();
    const record = {
      id: "google-chat:dm.thread", channelRef: googleChannel.id, platform: "google-chat", parentRef: "dm",
      acpSessionId: "acp", agentId: "codex", repoPath: dir, configJson: "{}", createdUtc: now, updatedUtc: now,
    };
    store.upsert(record);
    let next = 0;
    const request = vi.fn(async (_scope: string, args: { method: string; data?: Record<string, unknown> }): Promise<any> => ({
      name: `spaces/dm/messages/${++next}`, thread: args.data?.thread ?? chatThread,
    }));
    const adapter = new GoogleChatAdapter({
      api: { request }, subscription: "projects/test/subscriptions/events", allowedUserIds: new Set(["users/42", "users/99"]),
      defaultCwd: dir, logger, writeIntervalMs: 0,
    });
    const router = testSessionRouter({ describeConfig: () => ({ location: { value: "dev" } }) as never });
    const plugins = new PluginHost(logger);
    const orch = new Orchestrator({
      logger, modelCatalog: fixtureModelCatalog([]), store, router, adapter, renderer: discordRenderer, plugins,
      config: { DATA_DIR: dir, REPOS_ROOT: dir, DISCORD_ALLOWED_USER_IDS: new Set(),
        REPO_EMOJIS: new Map(), channelPresets: new Map(), threadPresets: new Map(),
        SEAM_NATIVE_ELICITATION_LOGIN_PLATFORMS: new Set(["google-chat"]) } as never,
    });
    temporary.push(() => { orch.suspendForRestart(); });
    const writeSecret = vi.fn(async () => ({ path: "/remote/answers.json" }));
    Object.assign(orch, { bridgeHub: { sessionBridgeId: () => "dev", isBridgeReady: () => true, writeSecret } });
    (orch as any).currentAuthorIds.set(record.channelRef, "42");
    const binding = { threadId: record.channelRef, sessionId: record.id, acpSessionId: "acp", platform: "google-chat" };
    expect(plugins.mcp.get("request_native_input", binding)).toBeUndefined();
    await orch.installNativeElicitation();
    orch.install();
    const transport = new PubSubPullTransport({
      api: { request }, subscription: "projects/test/subscriptions/events", logger,
      receive: (...args: any[]) => (adapter.receiveEvent as any)(...args),
    });
    let clickNumber = 0;
    async function deliver(customId: string, message: string, user = "42", values?: Record<string, unknown>) {
      const event = {
        type: "CARD_CLICKED",
        user: { name: `users/${user}`, displayName: "Test user" },
        message: { name: message, thread: chatThread },
        action: { actionMethodName: "seam_component", parameters: [{ key: "customId", value: customId },
          ...(values ? [{ key: "operation", value: "form" }] : [])] },
        ...(values ? { common: { formInputs: values } } : {}),
      };
      const id = String(++clickNumber);
      await transport.process({ ackId: `ack-${id}`, message: { messageId: id, data: Buffer.from(JSON.stringify(event)).toString("base64") } });
    }
    const result = await plugins.mcp.dispatch("request_native_input", { ...binding, args: form });
    const requestId = (result.structuredContent as { requestId: string }).requestId;
    const openId = `native-elicitation:open:${requestId}`;
    const submitId = `native-elicitation:submit:${requestId}`;
    const get = () => store.openNativeElicitationRequests().get(requestId)!;
    const publicMessage = get().message!.id;
    await deliver(openId, publicMessage, "99");
    expect(get().privateForm).toBeUndefined();
    await deliver(openId, publicMessage);
    const privateMessage = get().privateForm!.id;
    const body = request.mock.calls.map(call => call[1].data).find(data =>
      data?.privateMessageViewer && JSON.stringify(data).includes("MULTIPLE_LINE"));
    expect(body).toMatchObject({ privateMessageViewer: { name: "users/42" }, thread: chatThread });
    expect(JSON.stringify(body)).toContain(submitId);
    const fields = { summary: { stringInputs: { value: [answer] } } };
    await deliver(submitId, publicMessage, "42", fields);
    expect(writeSecret).not.toHaveBeenCalled();
    await deliver(submitId, privateMessage, "42", fields);
    await deliver(submitId, privateMessage, "42", fields);
    expect(writeSecret).toHaveBeenCalledOnce();
    expect(get().status).toBe("answered");
    expect(request.mock.calls.filter(call => call[1].method === "PATCH")).toHaveLength(2);
    const pending = path.join(dir, "dispatch", "pending");
    expect(readdirSync(pending)).toEqual([`${NATIVE_ELICITATION_DISPATCH_PREFIX}${requestId}.json`]);
    expect(readFileSync(path.join(pending, readdirSync(pending)[0]!), "utf8")).not.toContain(answer);
    expect(JSON.stringify([get(), request.mock.calls])).not.toContain(answer);
  });
});

const password = "synthetic-pass-9f3k";
const code = "009317";
const login = {
  reason: "Sign in to the demo site",
  fields: [{ name: "username", label: "Username" }, { name: "password", label: "Password", kind: "password" },
    { name: "otp", label: "One-time code", kind: "code" }],
};

describe("login fields", () => {
  const google = { ...owner, channel: { platform: "google-chat", id: "dm.thread", parentId: "dm" } };
  const one = (label: string, kind?: string) =>
    ({ reason: "Details", fields: [{ name: "value", label, ...(kind ? { kind } : {}) }] });

  it.each([["Password", undefined], ["Value", "password"], ["Value", "code"], ["One-time code", undefined],
    ["Authenticator setup key", undefined], ["Passcode", undefined]])(
    "are asked for on Google Chat and refused on Discord: %s %s", async (label, kind) => {
      const f = fixture();
      await expect(f.service.request(owner, one(label, kind))).rejects.toThrow(/credential store/);
      expect(f.cards.sendElicitationCard).not.toHaveBeenCalled();
      await expect(f.service.request(google, one(label, kind))).resolves.toMatchObject({ status: "open" });
    });

  it.each(["API key", "Access token", "Private key"])("never include tokens or keys: %s", async label => {
    const f = fixture();
    for (const who of [owner, google]) {
      await expect(f.service.request(who, one(label, "password"))).rejects.toThrow(/tokens and keys/);
    }
    expect(f.cards.sendElicitationCard).not.toHaveBeenCalled();
  });

  it("leaves a username alone on Discord, as before", async () => {
    await expect(fixture().service.request(owner, one("Username"))).resolves.toMatchObject({ status: "open" });
  });

  it("keeps a code's leading zeros and deletes its file sooner", async () => {
    const f = fixture();
    for (const [form_, fields, ttl] of [
      [login, { username: "someone", password, otp: code }, CODE_TTL_MS],
      [form, { summary: "s" }, SECRET_TTL_MS],
    ] as const) {
      const { requestId } = await f.service.request(google, form_);
      f.requests.attach(requestId, "privateForm", { channel: google.channel, id: "private" });
      await f.service.interact(click(requestId, "submit", { channel: google.channel, messageId: "private", fields }));
      const [, , bytes, expiresAt] = f.writeAnswer.mock.calls.at(-1)!;
      expect(JSON.parse(bytes.toString())).toEqual(fields);
      expect(expiresAt - f.now()).toBe(ttl);
      const spec = f.store.turnAttempts.get(NATIVE_ELICITATION_DISPATCH_PREFIX + requestId)!.spec;
      const told = f.service.instructions(spec, google).join(" ");
      expect(told).toContain("Never print its values");
      expect(told.includes("one-time code")).toBe(ttl === CODE_TTL_MS);
    }
  });
});

/** The real orchestrator, message intake and dispatch watcher, with the form plugin installed. */
async function live(platform: string, options: Parameters<typeof userQueueFixture>[2] = {}) {
  const h = await userQueueFixture(platform, false, { ...options,
    config: { SEAM_NATIVE_ELICITATION_LOGIN_PLATFORMS: new Set(["google-chat"]), ...options.config } });
  temporary.push(() => h.close(Boolean(options.directory)));
  let component!: (event: ComponentEvent) => Promise<void>;
  const register = h.output.onComponent;
  h.output.onComponent = (handler: any, acknowledgement: any) => { component = handler; register(handler, acknowledgement); };
  Object.assign(h.output, platform === "google-chat" ? {
    sendElicitationCard: (target: any, card: any) => h.input.sendElicitationCard(target, card),
    editElicitationCard: (ref: any, card: any) => h.input.editElicitationCard(ref, card),
  } : {
    sendElicitationCard: async (target: any) => ({ channel: target, id: "form-card" }),
    editElicitationCard: async () => {},
  });
  const writeSecret = vi.fn(async (..._args: unknown[]) => ({ path: "/host/native/answers.json" }));
  Object.assign(h.hub, { sessionBridgeId: () => undefined, writeSecret });
  await h.host.installNativeElicitation();
  h.installComponents();
  const plugins = (h.host as any).plugins as PluginHost;
  const replies: string[] = [];
  const requests = h.store.openNativeElicitationRequests();
  const who = platform === "google-chat" ? "users/42" : "42";

  /** Called by the agent while its turn runs. */
  async function ask(args: object) {
    const result = await plugins.mcp.dispatch("request_native_input", { threadId: h.channel.id, sessionId: h.record.id,
      acpSessionId: "same-acp", platform, args });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return (result.structuredContent as { requestId: string }).requestId;
  }
  async function press(requestId: string, action: "open" | "submit", fields?: Record<string, string>) {
    const request = requests.get(requestId)!;
    const customId = `native-elicitation:${action}:${requestId}`;
    if (platform === "google-chat") {
      await h.input.receiveEvent({ type: "CARD_CLICKED", space: { name: "spaces/home", spaceType: "SPACE" },
        user: { name: who, displayName: "Tester", type: "HUMAN" },
        message: { name: (action === "open" ? request.message : request.privateForm)!.id,
          thread: { name: "spaces/home/threads/topic-a" } },
        action: { actionMethodName: "seam_component", parameters: [{ key: "customId", value: customId },
          ...(fields ? [{ key: "operation", value: "form" }] : [])] },
        ...(fields ? { common: { formInputs: Object.fromEntries(Object.entries(fields)
          .map(([name, value]) => [name, { stringInputs: { value: [value] } }])) } } : {}),
      }, undefined, `${action}-${requestId}-${replies.length}-${Math.random()}`);
      return;
    }
    if (action === "open") return;
    const reply = async (text: string) => { replies.push(text); };
    await component({ interactionId: `${action}-${requestId}`, customId, userId: who, userName: "Tester", channel: h.channel,
      messageId: "", kind: "modal", fields, replyEphemeral: reply, showModal: async () => {} } as ComponentEvent);
  }
  const answers: Record<string, string> = platform === "google-chat"
    ? { username: "someone", password, otp: code } : { summary: answer };
  const asked = platform === "google-chat" ? login : form;
  const continuations = () => h.prompts.filter(text => text.includes("Private details received"));
  return { ...h, ask, press, asked, answers, writeSecret, replies, requests, continuations,
    spec: (requestId: string) => h.store.turnAttempts.get(NATIVE_ELICITATION_DISPATCH_PREFIX + requestId)!.spec };
}
type Live = Awaited<ReturnType<typeof live>>;
const wait = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 10 });
/** The agent asks during a typed turn, and the person opens the form. */
async function askedDuringTurn(h: Live) {
  await h.message("active", "ACTIVE"); await h.began.promise;
  const requestId = await h.ask(h.asked);
  await h.press(requestId, "open");
  return requestId;
}
/** Everything Seam wrote down or sent: database, spool, logs, posts, card edits and prompts. */
function everything(h: Live) {
  const db = (h.store as any).db;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
    .map((t: { name: string }) => db.prepare(`SELECT * FROM "${t.name}"`).all());
  const files = readdirSync(path.join(h.dir, "dispatch"), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
  return JSON.stringify([tables, files, h.logs, h.posted, h.api.request.mock.calls, h.prompts, h.replies]);
}

describe.each(["discord", "google-chat"])("%s form answer through the real dispatch path", platform => {
  it("goes next, ahead of waiting reports, as one turn of its own", async () => {
    const h = await live(platform);
    const requestId = await askedDuringTurn(h);
    const target = (h.host as any).queueChannelRef(h.channel.id, h.channel.platform);
    for (const [i, name] of ["REPORT_1", "REPORT_2"].entries()) {
      await enqueueDispatchSpec(h.dir, { id: name, target: h.channel.id, targetPlatform: platform, prompt: name,
        session: "live", kind: "report_back", createdUtc: `2026-01-01T00:00:0${i}.000Z` }, h.store.turnAttempts);
    }
    void h.watcher.tick();
    await wait(() => expect(h.watcher.inFlightIdsForTarget(target)).toHaveLength(2));
    // Production polls the spool once a second.
    const poll = setInterval(() => void h.watcher.tick(), 1000);
    temporary.push(() => clearInterval(poll));
    const submitted = Date.now();
    await h.press(requestId, "submit", h.answers);
    h.active.resolve();
    await wait(() => expect(h.continuations()).toHaveLength(1));
    const elapsed = Date.now() - submitted;
    console.info(`${platform}: submit to agent prompt, two reports waiting: ${elapsed} ms`);
    expect(elapsed).toBeLessThan(2500);
    await wait(() => expect(h.store.turnAttempts.get("REPORT_2")?.state).toBe("completed"));
    const order = h.prompts.map(text => text.includes("Private details received") ? "FORM"
      : /REPORT_\d/.test(text) ? "REPORTS" : "ACTIVE");
    expect(order).toEqual(["ACTIVE", "FORM", "REPORTS"]);
    expect(h.continuations()[0]).not.toContain("REPORT_");
    expect(h.continuations()[0]).toContain("/host/native/answers.json");
    expect(h.spec(requestId).restricted).toBeUndefined();
    const kept = everything(h);
    for (const value of Object.values(h.answers).filter(value => value !== "someone")) {
      expect(kept).not.toContain(JSON.stringify(value).slice(1, -1));
    }
  });

  it("reaches an idle thread within one poll", async () => {
    const h = await live(platform);
    const requestId = await askedDuringTurn(h);
    h.active.resolve();
    await wait(() => expect((h.host as any).hasWorkInProgress(h.channel)).toBe(false));
    const poll = setInterval(() => void h.watcher.tick(), 1000);
    temporary.push(() => clearInterval(poll));
    const submitted = Date.now();
    await h.press(requestId, "submit", h.answers);
    await wait(() => expect(h.continuations()).toHaveLength(1));
    console.info(`${platform}: submit to agent prompt, idle thread: ${Date.now() - submitted} ms`);
  });

  it("stays restricted when the turn that asked was restricted", async () => {
    const h = await live(platform, { config: { SEAM_PARTICIPANT_USER_IDS: new Set(["42", "users/42"]),
      SEAM_CONFIG_ADMIN_USER_IDS: new Set(["99"]) } });
    const requestId = await askedDuringTurn(h);
    await h.press(requestId, "submit", h.answers);
    expect(h.spec(requestId).restricted).toBe(true);
  });

  it("is delivered once when submitted before the host has reconnected after a restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "native-restart-"));
    temporary.push(() => rmSync(dir, { recursive: true, force: true }));
    const before = await live(platform, { directory: dir });
    const requestId = await askedDuringTurn(before);
    before.active.resolve();
    await wait(() => expect((before.host as any).hasWorkInProgress(before.channel)).toBe(false));
    await before.close(true);

    const after = await live(platform, { directory: dir });
    after.setReady(false);
    const submitting = after.press(requestId, "submit", after.answers);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(after.writeSecret).not.toHaveBeenCalled();
    after.setReady(true);
    await submitting;
    await after.watcher.tick();
    await wait(() => expect(after.continuations()).toHaveLength(1));
    await after.press(requestId, "submit", after.answers);
    await after.watcher.tick();
    expect(after.writeSecret).toHaveBeenCalledOnce();
    expect(after.continuations()).toHaveLength(1);
    expect(after.continuations()[0]).toContain("/host/native/answers.json");
  });

  it("says Seam restarted, not to ask for a file, when the host is away at shutdown", async () => {
    const h = await live(platform);
    const requestId = await askedDuringTurn(h);
    h.setReady(false);
    h.host.closeAdmission();
    await h.press(requestId, "submit", h.answers);
    expect(h.writeSecret).not.toHaveBeenCalled();
    const logged = JSON.stringify(h.logs);
    expect(logged).toContain("Seam restarted while waiting for the host to reconnect");
    expect(logged).not.toContain("ask for the file again");
    expect(h.requests.get(requestId)?.status).toBe("open");
  });

  it("is saved when submitted while restarting, and runs once after the restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "native-restart-"));
    temporary.push(() => rmSync(dir, { recursive: true, force: true }));
    const before = await live(platform, { directory: dir });
    const requestId = await askedDuringTurn(before);
    before.active.resolve();
    await wait(() => expect((before.host as any).hasWorkInProgress(before.channel)).toBe(false));
    before.watcher.stop();
    before.host.closeAdmission();
    await before.press(requestId, "submit", before.answers);
    expect(before.writeSecret).toHaveBeenCalledOnce();
    expect(before.requests.get(requestId)?.status).toBe("answered");
    expect(before.replies.join(" ")).not.toContain("Restarting");
    expect(before.continuations()).toHaveLength(0);
    await before.close(true);

    const after = await live(platform, { directory: dir });
    await after.watcher.tick();
    await wait(() => expect(after.continuations()).toHaveLength(1));
    await after.watcher.tick();
    expect(after.continuations()).toHaveLength(1);
  });
});
