/** A config proposal that starts a new conversation (#1527). */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

const THREAD = "111111111111111111";
let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** An idle Codex thread on a model of its own, and a person who clicks Apply. */
async function idleThread({ inheritsFolder = false } = {}) {
  const h = await savedSessionHost({ ...executables, threadRef: THREAD, models: ["new", "other"], otherAgent: true,
    metaEffort: true, promptGate: true });
  cleanups.push(() => h.close());
  // The fixture agent finishes a turn only once its gate is open.
  await h.releasePrompt();
  h.store.upsert({ ...h.store.get(h.record.id)!, configJson: JSON.stringify({ model: "new" }),
    // A folder of the thread's own outranks a preset's.
    ...(inheritsFolder ? { repoPath: null } : {}) });
  const presets = path.join(h.root, "presets.json");
  writeFileSync(presets, JSON.stringify({ channels: {}, threads: { [THREAD]: { location: "fixture" } } }));

  const otherFolder = path.join(h.root, "other-folder");
  mkdirSync(otherFolder);

  const posted: string[] = [];
  let card: any;
  const post = async (channel: unknown, content: unknown) => {
    posted.push(typeof content === "string" ? content : JSON.stringify(content));
    return { channel, id: `posted-${posted.length}` };
  };
  const router = h.makeRouter();
  const orch = h.makeOrchestrator(router, {
    sendMessage: post, sendPanel: post,
    editMessage: async (ref: unknown, content: unknown) => { await post(ref, content); },
    sendElicitationCard: async (channel: unknown, value: unknown) => { card = value; return { channel, id: "proposal-card" }; },
    editElicitationCard: async () => {},
  }, { CHANNEL_PRESETS_FILE: presets, SEAM_CONFIG_MUTATION_TIER_C_ENABLED: true }) as any;
  // Production gives the router and the orchestrator one preset map.
  orch.config.threadPresets = (router as any).threadPresets;
  orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
    connectedIds: () => new Set(["fixture"]), slotHealthFor: () => [], markSessionBridge: () => {} });
  await orch.loadPlugins();
  cleanups.push(() => orch.actionCards.detach());
  cleanups.push(() => router.disposeAll());

  const record = () => h.store.get(h.record.id)!;
  const say = async (messageId: string) => {
    await orch.submitUserMessage({ messageId, channel: { platform: "discord", id: THREAD }, authorId: "fixture-user",
      authorName: "Fixture", authorIsBot: false, text: messageId });
    await vi.waitFor(() => expect(h.store.turnAttempts.get(`inbound-${messageId}`)?.state).toBe("completed"),
      { timeout: 15_000 });
  };
  await say("first-message");

  /** Apply the proposal, then send another message. Returns the card's warning and what the agents were sent. */
  const approveThenSay = async (change: Record<string, unknown>) => {
    const seen = (await h.requests()).length;
    expect(await orch.proposeConfig(record(), change)).toMatchObject({ ok: true });
    // A card that restarts nothing has no description.
    const warned = card.panel.description?.includes("This starts a new conversation.") ?? false;
    await orch.actionCards.handleProposal({ customId: card.buttons[0].customId, messageId: "proposal-card",
      channel: { platform: "discord", id: THREAD }, userId: "fixture-user", userName: "Fixture", kind: "button",
      replyEphemeral: async () => {}, followUpEphemeral: async () => {}, deferUpdate: async () => {} });
    await say("next-message");
    const sent = (await h.requests()).slice(seen).filter(row => /^session\/(new|load|prompt)$/.test(row.method));
    return { warned, loaded: sent.filter(row => row.method === "session/load").map(row => row.params.sessionId),
      opened: sent.filter(row => row.method === "session/new").length,
      prompted: sent.filter(row => row.method === "session/prompt").map(row => row.params.sessionId),
      spawn: h.commands.findLast(row => row.method === "spawn")!.params };
  };
  /** A model set as `/seam model` or `configure_thread` set it, and an effort: both pin the thread. */
  const pin = async () => {
    expect(await orch.getRuntimeTransition().configure(record(), record(), { model: "other" })).toMatchObject({ ok: true });
    expect(orch.getConfigApplyPlan().applyThreadOverlay({ threadId: THREAD, changes: { effort: "high" },
      actor: { id: null, name: "fixture" } })).toMatchObject({ ok: true });
    await say("pinned-message");
  };
  const pins = () => JSON.parse(readFileSync(presets, "utf8")).threads[THREAD];
  return { h, posted, record, approveThenSay, otherFolder, pin, pins };
}

const fresh = { warned: true, loaded: [], opened: 1, prompted: ["replacement-conversation"] };
const said = "The next message starts a fresh conversation.";

it.each([
  { name: "a new agent and model", change: { session: { agent: "claude", model: "other" } },
    runs: { agentId: "claude", model: "other" } },
  { name: "a new agent alone", change: { session: { agent: "claude" } }, runs: { agentId: "claude", model: "default" } },
  { name: "a new agent as a thread preset", change: { threadPreset: { agent: "claude" } },
    runs: { agentId: "claude" } },
  { name: "a Codex model", change: { session: { model: "other" } }, runs: { agentId: "codex", model: "other" } },
  { name: "a Codex model as a thread preset", change: { threadPreset: { model: "other" } },
    runs: { agentId: "codex", model: "other" } },
])("$name starts a fresh conversation", async ({ change, runs }) => {
  const t = await idleThread();
  const sent = await t.approveThenSay(change);
  expect(sent).toMatchObject(fresh);
  expect(sent.spawn).toMatchObject(runs);
  expect(t.record().acpSessionId).toBe("replacement-conversation");
  expect(t.posted.join("\n")).toContain(said);
}, 60_000);

it.each(["session", "threadPreset"])("a new folder (%s) starts a fresh conversation", async tier => {
  const t = await idleThread({ inheritsFolder: tier === "threadPreset" });
  const sent = await t.approveThenSay({ [tier]: { cwd: t.otherFolder } });
  expect(sent).toMatchObject(fresh);
  expect(sent.spawn).toMatchObject({ cwd: t.otherFolder });
}, 60_000);

it("a change that keeps the conversation still loads it", async () => {
  const t = await idleThread();
  const sent = await t.approveThenSay({ session: { role: "proof", effort: "high" } });
  expect(sent).toMatchObject({ warned: false, loaded: [SAVED_SESSION], opened: 0, prompted: [SAVED_SESSION] });
  expect(t.posted.join("\n")).not.toContain(said);
}, 60_000);

it.each(["session", "threadPreset"])("a pinned model and effort stay behind on an agent change (%s)", async tier => {
  const t = await idleThread();
  await t.pin();
  const sent = await t.approveThenSay({ [tier]: { agent: "claude" } });
  expect(sent).toMatchObject(fresh);
  expect(sent.spawn).toMatchObject({ agentId: "claude", model: "default" });
  expect(sent.spawn.effort).not.toBe("high");
  expect(t.pins()).not.toHaveProperty("model");
  expect(t.pins()).not.toHaveProperty("effort");
  expect(t.posted.join("\n")).not.toContain("model other (from thread preset), agent claude");
}, 60_000);

it.each(["session", "threadPreset"])("a model the card names wins over the pin (%s)", async tier => {
  const t = await idleThread();
  await t.pin();
  const sent = await t.approveThenSay({ [tier]: { agent: "claude", model: "new" } });
  expect(sent.spawn).toMatchObject({ agentId: "claude", model: "new" });
  expect(sent.spawn.effort).not.toBe("high");
}, 60_000);

it("a pinned model stays on a change that keeps the agent", async () => {
  const t = await idleThread();
  await t.pin();
  await t.approveThenSay({ session: { mode: "agent" } });
  expect(t.pins()).toMatchObject({ model: { value: "other" }, effort: { value: "high" } });
}, 60_000);
