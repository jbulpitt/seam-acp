import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";
import { buildChannelPresetMaps } from "../packages/core/src/config.js";
import { testSessionRouter } from "./helpers/session-fixture.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });
const logger = pino({ level: "silent" });
function record(thread: string, parent: string, agentId = "codex"): SessionRecord {
  return { id: `discord:${thread}`, platform: "discord", channelRef: thread, parentRef: parent,
    agentId, acpSessionId: `acp-${thread}`, repoPath: "/fixture", configJson: "{}",
    createdUtc: "2026-12-03T00:00:00Z", updatedUtc: "2026-12-03T00:00:00Z" };
}
async function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-choice-review-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(path.join(dir, "fixture.db"));
  cleanups.push(() => store.close());
  const reviewer = record("101", "100");
  const author = record("201", "200", "claude");
  const stranger = record("301", "300");
  for (const r of [reviewer, author, stranger]) store.upsert(r);
  const config = { DATA_DIR: dir, REPOS_ROOT: "/fixture", DISCORD_ALLOWED_USER_IDS: new Set(["1"]),
    SEAM_PARTICIPANT_USER_IDS: new Set(), SEAM_CONFIG_ADMIN_USER_IDS: new Set(),
    threadPresets: new Map([["101", { projectChannels: ["200"], choiceSelectionChannels: ["200"], location: "review-host" }]]),
    channelPresets: new Map() };
  const adapter = {
    sendChoiceCard: vi.fn(async (channel) => ({ channel, id: "900", jumpUrl: "https://discord.com/channels/fixture/201/900" })),
    editChoiceCard: vi.fn(async (_ref: any, _card: any) => {}),
    getThreadLiveState: vi.fn(async () => ({ locked: false, archived: false })),
    getMessageLink: vi.fn(async (channel, messageId) => ({ jumpUrl: `https://discord.com/channels/fixture/${channel.id}/${messageId}` })),
  };
  const orch = new Orchestrator({ logger: logger as any, store, config: config as any,
    router: testSessionRouter({ listProfiles: () => [] }) as any, adapter: adapter as any, renderer: {} as any });
  cleanups.push(() => orch.loadPlugins());
  (orch as any).currentAuthorIds.set(author.channelRef, "1");
  const deps = { logger, resolveSession: (token) => token === "reviewer" ? reviewer : token === "stranger" ? stranger : undefined,
    enqueueDispatch: async () => {},
    listChoices: (caller, channel) => (orch as any).listChoices(caller, channel),
    getChoice: (caller, choiceId) => (orch as any).getChoice(caller, choiceId),
    selectChoice: (caller, input) => (orch as any).selectChoice(caller, input),
  };
  const server = new SeamMcpServer(deps as any); await server.start(); cleanups.push(() => server.stop());
  const call = async (name: string, args: object = {}, token = "reviewer") => {
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST",
      headers: { "content-type": "application/json", "x-seam-session": token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const body = await res.json() as any;
    return body.result ?? body.error;
  };
  const publish = async (extra = {}) => {
    const r = await orch.createChoice(author, { title: "Synthetic draft review", body: "Fixture text only; no external send.",
      options: [{ label: "Send as drafted", kind: "prompt", payload: "Fixture action: return status DRAFT_ACCEPTED. Do not send anything." },
        { label: "Revise", kind: "prompt", payload: "Fixture action: return status REVISION_REQUESTED." }], ...extra });
    if (!r.ok) throw Error(r.error); return r.choiceId;
  };
  const pending = () => readdirSync(path.join(dir, "dispatch", "pending")).filter(f => f.endsWith(".json"))
    .map(f => JSON.parse(readFileSync(path.join(dir, "dispatch", "pending", f), "utf8")) as DispatchSpec);
  return { store, orch, config, adapter, reviewer, author, call, publish, pending, dir, deps };
}

describe("delegated selection of existing choice cards", () => {
  it("finds and inspects another project's frozen card, dispatches once as the authenticated agent and projects delivery", async () => {
    const h = await fixture(); const choiceId = await h.publish();
    const list = await h.call("list_choices", { channel: "200" });
    expect(list.isError).not.toBe(true);
    expect(list.structuredContent.cards).toEqual([expect.objectContaining({ id: choiceId, title: "Synthetic draft review", canSelect: true })]);
    const view = await h.call("get_choice", { choiceId });
    expect(view.structuredContent.card).toMatchObject({ body: "Fixture text only; no external send.",
      options: [expect.objectContaining({ index: 0, label: "Send as drafted" }), expect.objectContaining({ index: 1, label: "Revise" })],
      jumpUrl: "https://discord.com/channels/fixture/201/900" });
    const selected = await h.call("select_choice", { choiceId, optionIndex: 0, userId: "1", agentId: "forged" });
    expect(selected.isError).not.toBe(true);
    const specs = h.pending(); expect(specs).toHaveLength(1);
    const spec = specs[0]!;
    expect(spec).toMatchObject({ kind: "choice", target: "201", correlationId: choiceId, session: "live" });
    expect(spec.prompt).toContain("selected by agent");
    expect(spec.prompt).toContain("codex@review-host"); expect(spec.prompt).toContain("discord:101");
    expect(spec.prompt).not.toContain("forged"); expect(spec.prompt).not.toContain("clicked by owner");
    expect(spec.prompt).toContain("Fixture action: return status DRAFT_ACCEPTED. Do not send anything.");
    expect(h.store.getChoiceCard(choiceId)).toMatchObject({ status: "exhausted", clickCount: 1,
      lastClickerId: "agent:discord:101", lastClickerName: expect.stringContaining("Agent codex@review-host") });
    expect(h.adapter.editChoiceCard.mock.calls.at(-1)?.[1]).toMatchObject({ hideButtons: true,
      panel: { fields: expect.arrayContaining([expect.objectContaining({ name: "Selected", value: expect.stringContaining("Agent codex@review-host") })]) } });
    const queued = await h.call("get_choice", { choiceId });
    expect(queued.structuredContent.card.delivery).toMatchObject({ dispatchId: spec.id, state: "pending" });
    h.store.turnAttempts.registerOwner("fixture-boot");
    const attempt = h.store.turnAttempts.claim(spec, "fixture-identity", "fixture-boot");
    await (h.orch as any).refreshDispatchChoice(spec);
    expect(h.adapter.editChoiceCard.mock.calls.at(-1)?.[1].panel.footer).toBe("Started");
    h.store.turnAttempts.complete(attempt, { id: spec.id, target: spec.target, status: "completed", text: "DRAFT_ACCEPTED", finishedUtc: new Date().toISOString() });
    await (h.orch as any).refreshDispatchChoice(spec);
    expect(h.adapter.editChoiceCard.mock.calls.at(-1)?.[1].panel.footer).toBe("Completed");
    expect((await h.call("get_choice", { choiceId })).structuredContent.card.delivery).toMatchObject({ state: "completed" });
    expect((await h.call("select_choice", { choiceId, optionIndex: 1 })).isError).toBe(true);
    expect(h.pending()).toHaveLength(1);
  });

  it("attributes an isolated reviewer to its recorded execution rather than its host thread's configuration", async () => {
    const h = await fixture(); const choiceId = await h.publish();
    const spec: DispatchSpec = { id: "isolated-reviewer", target: "101", session: "isolated", kind: "forward", prompt: "Synthetic review", createdUtc: new Date().toISOString() };
    h.store.turnAttempts.registerOwner("fixture-boot");
    h.store.turnAttempts.claim(spec, executionIdentity({ agent: "claude", location: "actual-host", session: "isolated" }), "fixture-boot");
    h.reviewer.id = "dispatch:isolated-reviewer";
    expect((await h.call("select_choice", { choiceId, optionIndex: 0 })).isError).not.toBe(true);
    expect(h.store.getChoiceCard(choiceId)).toMatchObject({ lastClickerId: "agent:dispatch:isolated-reviewer",
      lastClickerName: expect.stringContaining("Agent claude@actual-host") });
    expect(h.pending()[0]!.prompt).toContain("selected by agent claude@actual-host");
  });

  it("read scope alone cannot select, and the owner can grant and revoke selection on an already-published card", async () => {
    const h = await fixture(); const choiceId = await h.publish();
    h.config.threadPresets.get("101")!.choiceSelectionChannels = [];
    expect((await h.call("get_choice", { choiceId })).structuredContent.card.canSelect).toBe(false);
    const refused = await h.call("select_choice", { choiceId, optionIndex: 0 });
    expect(refused.isError).toBe(true); expect(refused.content[0].text).toContain("delegated");
    expect(h.store.getChoiceCard(choiceId)?.clickCount).toBe(0);
    h.config.threadPresets.get("101")!.choiceSelectionChannels = ["200"];
    expect((await h.call("select_choice", { choiceId, optionIndex: 1 })).isError).not.toBe(true);
    const next = await h.publish(); h.config.threadPresets.get("101")!.choiceSelectionChannels = [];
    expect((await h.call("select_choice", { choiceId: next, optionIndex: 0 })).isError).toBe(true);
    expect(h.pending()).toHaveLength(1);
  });

  it("reuses project availability checks before applying a selection", async () => {
    const h = await fixture(); const choiceId = await h.publish();
    (h.deps as any).checkProjectChannel = vi.fn(async () => { throw Error("Project channel 200 is not enabled for Seam."); });
    const result = await h.call("select_choice", { choiceId, optionIndex: 0 });
    expect(JSON.stringify(result)).toContain("Project channel 200 is not enabled for Seam.");
    expect(h.store.getChoiceCard(choiceId)?.clickCount).toBe(0);
  });

  it("a card reference outside shared project scope is unavailable even if a selection channel was configured", async () => {
    const h = await fixture(); const choiceId = await h.publish();
    expect((await h.call("get_choice", { choiceId }, "stranger")).isError).toBe(true);
    h.config.threadPresets.get("101")!.projectChannels = [];
    expect((await h.call("list_choices", { channel: "200" })).isError).toBe(true);
    expect((await h.call("select_choice", { choiceId, optionIndex: 0 })).isError).toBe(true);
    expect(h.store.getChoiceCard(choiceId)?.clickCount).toBe(0);
  });

  it.each([false, true])("preserves the human pre-claim reply route (multi-select=%s)", async multi => {
    const h = await fixture(); const choiceId = await h.publish(multi ? { select: { min: 1, max: 2 } } : {});
    h.adapter.getThreadLiveState.mockResolvedValue({ locked: false, archived: true });
    const reply = vi.fn(async (_text: string) => {}), followUp = vi.fn(async (_text: string) => {});
    await (h.orch as any).handleChoiceCardInteraction({ userId: "1", userName: "Human owner",
      channel: { platform: "discord", id: "201" },
      customId: multi ? `choice:${choiceId}:c` : makeChoiceCustomId(choiceId, 0), kind: multi ? "button" : "button",
      messageId: "900", replyEphemeral: reply, followUpEphemeral: followUp });
    expect(reply).toHaveBeenCalledOnce(); expect(followUp).not.toHaveBeenCalled();
    expect(h.store.getChoiceCard(choiceId)?.clickCount).toBe(0);
  });

  it("retains a legacy multi-select card's default live destination", async () => {
    const h = await fixture(); const choiceId = await h.publish({ select: { min: 1, max: 2 } });
    const card = h.store.getChoiceCard(choiceId)!;
    h.store.insertChoiceCard({ ...card, id: "legacy-default", defaultTarget: null as any });
    const result = await h.call("select_choice", { choiceId: "legacy-default", optionIndices: [0, 1] });
    expect(result.isError).not.toBe(true); expect(h.pending()).toHaveLength(1);
    expect(h.pending()[0]!.target).toBe("201");
  });

  it("a human racing the agent shares the single durable claim and one option dispatch", async () => {
    const h = await fixture(); const choiceId = await h.publish(); const replies: string[] = [];
    const human = (h.orch as any).handleChoiceCardInteraction({ userId: "1", userName: "Human owner",
      channel: { platform: "discord", id: "201" }, customId: makeChoiceCustomId(choiceId, 1), kind: "button",
      messageId: "900", replyEphemeral: async t => { replies.push(t); }, followUpEphemeral: async t => { replies.push(t); } });
    const agent = h.call("select_choice", { choiceId, optionIndex: 0 });
    await Promise.all([human, agent]);
    expect(h.store.getChoiceCard(choiceId)?.clickCount).toBe(1); expect(h.pending()).toHaveLength(1);
    const card = h.store.getChoiceCard(choiceId)!;
    expect(["1", "agent:discord:101"]).toContain(card.lastClickerId);
    expect(h.pending()[0]!.prompt).toContain(card.lastClickerId === "1" ? "clicked by Human owner" : "selected by agent");
  });

  it("preserves human-only cards targeted to a named user and ordinary human selection", async () => {
    const h = await fixture(); const choiceId = await h.publish({ targetUserId: "1" });
    const refused = await h.call("select_choice", { choiceId, optionIndex: 0 });
    expect(refused.isError).toBe(true); expect(h.store.getChoiceCard(choiceId)?.clickCount).toBe(0);
    await (h.orch as any).handleChoiceCardInteraction({ userId: "1", userName: "Human owner",
      channel: { platform: "discord", id: "201" }, customId: makeChoiceCustomId(choiceId, 0), kind: "button",
      messageId: "900", replyEphemeral: async () => {}, followUpEphemeral: async () => {} });
    expect(h.store.getChoiceCard(choiceId)).toMatchObject({ lastClickerId: "1", lastClickerName: "Human owner", clickCount: 1 });
    expect(h.pending()[0]!.prompt).toContain("clicked by Human owner (id 1).");
  });

  it("invalid option and unavailable destination do not consume; cancellation remains authoritative", async () => {
    const h = await fixture(); const choiceId = await h.publish();
    expect((await h.call("select_choice", { choiceId, optionIndex: 99 })).isError).toBe(true);
    expect((await h.call("select_choice", { choiceId, optionIndex: 0.5 })).isError).toBe(true);
    h.adapter.getThreadLiveState.mockResolvedValue({ locked: false, archived: true });
    expect((await h.call("select_choice", { choiceId, optionIndex: 0 })).isError).toBe(true);
    expect(h.store.getChoiceCard(choiceId)?.clickCount).toBe(0);
    await h.orch.cancelChoice(h.author, choiceId);
    expect((await h.call("select_choice", { choiceId, optionIndex: 0 })).isError).toBe(true);
  });

  it("uses the existing combined-pick path for multi-select cards", async () => {
    const h = await fixture(); const choiceId = await h.publish({ select: { min: 2, max: 2 } });
    expect((await h.call("select_choice", { choiceId, optionIndices: [0] })).isError).toBe(true);
    expect((await h.call("select_choice", { choiceId, optionIndices: [0, 1] })).isError).not.toBe(true);
    expect(h.store.getChoiceCard(choiceId)?.lastOptionIndices).toEqual([0, 1]);
    expect(h.pending()).toHaveLength(1); expect(h.pending()[0]!.prompt).toContain("REVISION_REQUESTED");
    expect(h.pending()[0]!.prompt).toContain("selected by agent");
  });

  it.each(["reauth-accept:fixture", "parked-turn:resume:fixture", "parked-turn:cancel:fixture"])("leaves controller recovery action %s on its existing human handler", async payload => {
    const h = await fixture(); const choiceId = await h.publish({ options: [{ label: "Recovery", kind: "prompt", payload }] });
    expect((await h.call("get_choice", { choiceId })).structuredContent.card.canSelect).toBe(false);
    const result = await h.call("select_choice", { choiceId, optionIndex: 0 });
    expect(result.isError).toBe(true); expect(result.content[0].text).toContain("human");
    expect(h.store.getChoiceCard(choiceId)?.clickCount).toBe(0);
  });

  it("custom options use the provided response, frozen prompt payloads cannot be replaced", async () => {
    const h = await fixture(); const choiceId = await h.publish({ options: [{ label: "Describe revision", kind: "custom" }] });
    expect((await h.call("select_choice", { choiceId, optionIndex: 0 })).isError).toBe(true);
    expect((await h.call("select_choice", { choiceId, optionIndex: 0, customText: "Synthetic revision only." })).isError).not.toBe(true);
    expect(h.pending()[0]!.prompt).toContain("Synthetic revision only.");
    const frozen = await h.publish();
    expect((await h.call("select_choice", { choiceId: frozen, optionIndex: 1, customText: "REPLACE FROZEN PAYLOAD" })).isError).not.toBe(true);
    const selected = h.pending().find(spec => spec.correlationId === frozen)!;
    expect(selected.prompt).toContain("REVISION_REQUESTED"); expect(selected.prompt).not.toContain("REPLACE FROZEN PAYLOAD");
  });

  it("loads and revokes owner delegation through the real presets file parser", async () => {
    const h = await fixture(); const file = path.join(h.dir, "presets.json");
    writeFileSync(file, JSON.stringify({ threads: { "101": { projectChannels: ["200"], choiceSelectionChannels: ["200"] } } }));
    h.config.threadPresets = buildChannelPresetMaps(file).threadPresets as typeof h.config.threadPresets;
    const choiceId = await h.publish();
    expect((await h.call("get_choice", { choiceId })).structuredContent.card.canSelect).toBe(true);
    writeFileSync(file, JSON.stringify({ threads: { "101": { projectChannels: ["200"] } } }));
    h.config.threadPresets = buildChannelPresetMaps(file).threadPresets as typeof h.config.threadPresets;
    expect((await h.call("select_choice", { choiceId, optionIndex: 0 })).isError).toBe(true);
    expect(h.store.getChoiceCard(choiceId)?.clickCount).toBe(0);
  });

  it("durable attribution and single-use survive reopening the store", async () => {
    const h = await fixture(); const choiceId = await h.publish();
    expect((await h.call("select_choice", { choiceId, optionIndex: 0 })).isError).not.toBe(true);
    const reopened = new SessionStore(path.join(h.dir, "fixture.db")); cleanups.push(() => reopened.close());
    expect(reopened.getChoiceCard(choiceId)).toMatchObject({ lastClickerId: "agent:discord:101", status: "exhausted" });
    expect(reopened.claimChoiceClick({ choiceId, userId: "other-agent", userName: "Other", optionIndex: 1 }).ok).toBe(false);
    expect(reopened.getChoiceClickDelivery(choiceId, "agent:discord:101")).toBe(h.pending()[0]!.id);
  });
});
