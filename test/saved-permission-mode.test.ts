/** A saved permission mode reaches the Claude agent without a new session (#1530). */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { ConfigMutationInput } from "../packages/core/src/core/config-mutation.js";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";

const THREAD = "111111111111111111";
const channel = { platform: "discord", id: THREAD };
let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

/** `held`: the first reply runs until `release`. */
async function claudeThread({ held = false, fresh = false, agentId = "claude" }: {
  held?: boolean; fresh?: boolean; agentId?: "claude" | "codex";
} = {}) {
  const h = await savedSessionHost({ ...executables, threadRef: THREAD, agentId, strictModes: true, otherAgent: true,
    ...(held ? { promptGate: true } : { promptChunks: [{ text: "done", messageId: "reply" }] }) });
  cleanups.push(() => h.close());
  cleanups.push(() => h.releasePrompt());
  simulateRetiredOwnerProcess();
  const presets = path.join(h.root, "presets.json");
  writeFileSync(presets, JSON.stringify({ channels: {}, threads: { [THREAD]: { location: "fixture" } } }));
  if (fresh) h.store.upsert({ ...h.record, acpSessionId: "" }, { source: "test", cause: "new conversation" });
  let card: any;
  let edited: any;
  const posted: string[] = [];
  const post = async (to: unknown, text?: string) => {
    if (typeof text === "string") posted.push(text);
    return { channel: to, id: "posted" };
  };
  let router!: ReturnType<typeof h.makeRouter>;
  let orch: any;
  /** One controller lifetime. */
  const boot = async () => {
    const own = router = h.makeRouter();
    const controller = orch = h.makeOrchestrator(own, {
      sendMessage: post, sendPanel: post, editMessage: async () => {},
      findMessageByNonce: async () => ({ status: "absent" }),
      sendElicitationCard: async (to: unknown, value: unknown) => { card = value; return { channel: to, id: "card" }; },
      editElicitationCard: async (_to: unknown, value: unknown) => { edited = value; },
    }, { CHANNEL_PRESETS_FILE: presets, SEAM_CONFIG_MUTATION_TIER_C_ENABLED: true, SEAM_TURN_RESUME_ENABLED: true }) as any;
    controller.config.threadPresets = (own as any).threadPresets;
    controller.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
      connectedIds: () => new Set(["fixture", "other"]), slotHealthFor: () => [], markSessionBridge: () => {},
      get: () => ({ host: { workspaceRoot: h.root } }) });
    await controller.loadPlugins();
    cleanups.push(async () => { controller.actionCards.detach(); await own.disposeAll(); });
  };
  await boot();

  let turns = 0;
  const message = (text: string) => ({ messageId: `m${++turns}`, channel, authorId: "fixture-user",
    authorName: "Fixture", authorIsBot: false, text });
  const completed = (messageId: string) => vi.waitFor(() =>
    expect(h.store.turnAttempts.get(`inbound-${messageId}`)?.state).toBe("completed"), { timeout: 20_000 });
  const say = async (text = "work") => {
    const next = message(text);
    await orch.submitUserMessage(next);
    await completed(next.messageId);
  };
  /** Start the held reply. */
  const startHeld = async (text = "work") => {
    void orch.submitUserMessage(message(text)).catch(() => {});
    await vi.waitFor(async () => expect(await sent()).toContain("prompt"), { timeout: 15_000 });
  };
  /** As `index.ts` does on SIGTERM, then the next controller re-attaches the reply. */
  const restartController = async (busy = true) => {
    orch.suspendForRestart();
    await router.disposeAll();
    h.reconnectController(true);
    await boot();
    await orch.recoverInterruptedTurns();
    if (busy) await vi.waitFor(() => expect(router.getRuntime(h.record.id)?.busy).toBe(true), { timeout: 15_000 });
  };
  const release = async () => { await h.releasePrompt(); await completed("m1"); };
  const record = () => h.store.get(h.record.id)!;
  const config = () => h.store.readConfig(record());
  const saveLegacyMode = (mode: string, permissionPolicy: "ask" | "deny" = "ask") => {
    h.store.upsert({ ...record(), configJson: JSON.stringify({ ...config(), mode, permissionPolicy, modeCarried: undefined }) });
  };
  const loadInAuto = () => writeFileSync(path.join(h.root, "requests.jsonl.mode"), "auto");
  const confirm = async (input: ConfigMutationInput) => {
    expect(await orch.proposeConfig(record(), input)).toMatchObject({ ok: true });
    const shown = card.panel;
    const confirmations: string[] = [];
    await orch.actionCards.handleProposal({ customId: card.buttons[0].customId, messageId: "card", channel,
      userId: "fixture-user", userName: "Fixture", kind: "button", replyEphemeral: async () => {},
      followUpEphemeral: async (text: string) => { confirmations.push(text); }, deferUpdate: async () => {} });
    return { shown, footer: edited?.panel.footer, confirmations };
  };
  const approve = (mode: string | null, agent?: string) => confirm({ session: { mode, ...(agent ? { agent } : {}) } });
  /** What the agent processes were sent, in order: session starts, modes and prompts. */
  const sent = async (): Promise<string[]> => (await h.requests().catch(() => [] as any[])).flatMap((row: any) =>
    row.method === "session/set_mode" ? [`mode ${row.params.modeId}`]
      : ["session/new", "session/load", "session/prompt"].includes(row.method) ? [row.method.slice(8)] : []);
  const stopAgent = () => router.invalidate(h.record.id);
  const seamMode = (mode: string) => orch.getRuntimeTransition().setMode(record(), mode);
  const switchAgent = async (agent: string) => {
    expect(await orch.getRuntimeTransition().configure(record(), record(), { agent })).toMatchObject({ ok: true });
  };
  const reset = () => orch.resetChannel(channel);
  const rejectMode = (mode: string) => writeFileSync(path.join(h.root, "requests.jsonl.mode.reject"), mode);
  return { say, approve, confirm, rejectMode, sent, stopAgent, seamMode, startHeld, restartController, release, switchAgent, reset,
    config, saveLegacyMode, loadInAuto, posted };
}

it("sets a card's mode on the running agent, once, and lets the agent leave it", async () => {
  const thread = await claudeThread();
  await thread.say();
  await thread.approve("plan");
  expect(await thread.sent()).toEqual(["load", "prompt", "mode plan"]);
  await thread.say();
  await thread.say("LEAVE-PLAN");
  await thread.say();
  expect(await thread.sent()).toEqual(["load", "prompt", "mode plan", "prompt", "prompt", "prompt"]);
}, 60_000);

it("returns a resumed agent to Manual when the mode was cleared while it was not running", async () => {
  const thread = await claudeThread();
  await thread.approve("plan");
  await thread.say();
  await thread.stopAgent();
  await thread.approve(null);
  await thread.say();
  expect(await thread.sent()).toEqual(["load", "mode plan", "prompt", "load", "mode default", "prompt"]);
}, 60_000);

it("does not leave the running agent in a mode cleared before any message", async () => {
  const thread = await claudeThread();
  await thread.say();
  await thread.approve("plan");
  await thread.approve(null);
  await thread.say();
  expect(await thread.sent()).toEqual(["load", "prompt", "mode plan", "mode default", "prompt"]);
}, 60_000);

it("sends a mode picked again with `/seam mode` after the agent left it", async () => {
  const thread = await claudeThread();
  await thread.approve("plan");
  await thread.say("LEAVE-PLAN");
  await thread.stopAgent();
  await thread.seamMode("plan");
  await thread.say();
  expect(await thread.sent()).toEqual(["load", "mode plan", "prompt", "load", "mode plan", "prompt"]);
}, 60_000);

it("sets the mode during a reply, as `/seam mode` does, and keeps it across a controller restart", async () => {
  const thread = await claudeThread({ held: true });
  await thread.startHeld();
  await thread.approve("plan");
  expect(await thread.sent()).toEqual(["load", "prompt", "mode plan"]);
  await thread.restartController();
  await thread.release();
  await thread.say();
  expect(await thread.sent()).toEqual(["load", "prompt", "mode plan", "prompt"]);
}, 60_000);

it("keeps a Claude reply that left plan out of plan across controller restart", async () => {
  const t = await claudeThread({ held: true });
  await t.approve("plan");
  await t.startHeld("LEAVE-PLAN");
  await t.restartController();
  await t.release();
  await t.say();
  expect(await t.sent()).toEqual(["load", "mode plan", "prompt", "prompt"]);
}, 60_000);

it("leaves a retained Claude mode unknown after an idle controller restart", async () => {
  const t = await claudeThread();
  await t.approve("plan");
  await t.say("LEAVE-PLAN");
  await t.restartController(false);
  await t.say();
  expect(await t.sent()).toEqual(["load", "mode plan", "prompt", "prompt"]);
}, 60_000);

it("uses Manual when a conversation that left plan reloads in Auto", async () => {
  const t = await claudeThread();
  await t.approve("plan");
  await t.say("LEAVE-PLAN");
  await t.stopAgent();
  t.loadInAuto();
  await t.say();
  await t.say();
  expect(await t.sent()).toEqual(["load", "mode plan", "prompt", "load", "mode default", "prompt", "prompt"]);
}, 60_000);

it("still restores delivered bypassPermissions after reload in Auto", async () => {
  const t = await claudeThread();
  await t.approve("bypassPermissions");
  await t.say();
  await t.stopAgent();
  t.loadInAuto();
  await t.say();
  expect(await t.sent()).toEqual(["load", "mode bypassPermissions", "prompt", "load", "mode bypassPermissions", "prompt"]);
}, 60_000);

it("restores legacy bypassPermissions on an Auto reload after a controller restart", async () => {
  const t = await claudeThread();
  await t.seamMode("bypassPermissions");
  await t.say();
  t.saveLegacyMode("bypassPermissions");
  expect(t.config().modeCarried).toBeUndefined();

  await t.restartController(false);
  await t.say();
  expect(await t.sent()).toEqual(["load", "mode bypassPermissions", "prompt", "prompt"]);

  await t.stopAgent();
  t.loadInAuto();
  await t.say();
  expect(await t.sent()).toEqual([
    "load", "mode bypassPermissions", "prompt", "prompt", "load", "mode bypassPermissions", "prompt",
  ]);
}, 60_000);

it.each(["plan", "bypassPermissions"])("records legacy %s on load without sending it", async mode => {
  const t = await claudeThread();
  t.saveLegacyMode(mode);
  await t.say();
  expect(await t.sent()).toEqual(["load", "prompt"]);
  expect(t.config().modeCarried).toMatchObject({ modeId: mode });
}, 60_000);

it.each(["plan", "bypassPermissions"])("records legacy %s without sending it into a reattached reply", async mode => {
  const t = await claudeThread({ held: true });
  await t.startHeld();
  t.saveLegacyMode(mode);
  await t.restartController();
  await t.release();
  await t.say();
  expect(await t.sent()).toEqual(["load", "prompt", "prompt"]);
  expect(t.config().modeCarried).toMatchObject({ modeId: mode });
}, 60_000);

it("sends the saved mode to a new conversation", async () => {
  const t = await claudeThread({ fresh: true });
  t.saveLegacyMode("plan");
  await t.say();
  expect(await t.sent()).toEqual(["new", "mode plan", "prompt"]);
}, 60_000);

it.each([["acceptEdits", "ask"], ["bypassPermissions", "deny"]] as const)(
  "warns that %s takes effect during a reply and can bypass %s", async (mode, policy) => {
    const t = await claudeThread();
    t.saveLegacyMode("plan", policy);
    await t.say();
    const { shown, footer, confirmations } = await t.approve(mode);
    expect.soft(shown.description).toBe("The mode applies immediately, including to a reply in progress.");
    expect.soft(shown.fields.find((field: any) => field.name === "⚠ Notes")?.value)
      .toContain(`${mode} lets the agent act without asking, even though this thread's permission policy is ${policy}.`);
    expect(footer).toContain(`Applied mode ${mode}.`);
    expect(confirmations).toEqual([expect.stringContaining(`Applied mode ${mode}.`)]);
  }, 60_000);

it("names the approved mode in the confirmation", async () => {
  const t = await claudeThread();
  await t.say();
  const { footer, confirmations } = await t.approve("plan");
  expect(footer).toContain("Applied mode plan.");
  expect(confirmations).toEqual([expect.stringContaining("Applied mode plan.")]);
}, 60_000);

it.each([true, false])("reports a mode the agent refuses and still runs the message (live: %s)", async live => {
  const t = await claudeThread();
  if (live) await t.say();
  const { footer, confirmations } = await t.approve("Plan");
  expect(footer).not.toContain("Applied");
  expect(confirmations.join(" ")).not.toContain("Applied");
  await t.say();
  expect(t.posted.join("\n")).toContain("fixture does not offer Plan");
  expect(await t.sent()).toEqual(live ? ["load", "prompt", "mode Plan", "prompt"] : ["load", "mode Plan", "prompt"]);
}, 60_000);

it("allows a card to request plan again after the agent leaves plan", async () => {
  const t = await claudeThread();
  await t.approve("plan");
  await t.say("LEAVE-PLAN");
  await t.approve("plan");
  await t.say();
  expect(await t.sent()).toEqual(["load", "mode plan", "prompt", "mode plan", "prompt"]);
}, 60_000);

it("drops Claude's mode on a switch to Codex and stays clear after reset, restart and switching back", async () => {
  const t = await claudeThread();
  await t.approve("bypassPermissions");
  await t.say();
  const start = (await t.sent()).length;
  await t.switchAgent("codex");
  expect.soft(t.config().mode).toBeUndefined();
  expect.soft(t.config().modeCarried).toBeUndefined();
  await t.say();
  await t.reset();
  await t.say();
  await t.stopAgent();
  await t.say();
  await t.switchAgent("claude");
  await t.say();
  expect.soft((await t.sent()).slice(start).filter(row => row.startsWith("mode "))).toEqual([]);
  expect.soft(t.posted.filter(line => line.includes("Could not apply mode bypassPermissions"))).toEqual([]);
}, 60_000);

it("ignores a legacy Codex record carrying Claude bypassPermissions across reset and restart", async () => {
  const t = await claudeThread({ agentId: "codex" });
  t.saveLegacyMode("bypassPermissions");
  await t.say();
  expect(await t.sent()).toEqual(["load", "prompt"]);
  await t.reset();
  await t.say();
  await t.stopAgent();
  await t.say();
  expect.soft(await t.sent()).toEqual(["load", "prompt", "new", "prompt", "load", "prompt"]);
  expect.soft(t.posted.filter(line => line.includes("Could not apply mode bypassPermissions"))).toEqual([]);
}, 60_000);

it("sends a mode picked with a switch only to the new agent", async () => {
  const t = await claudeThread({ agentId: "codex" });
  await t.say();
  await t.approve("plan", "claude");
  await t.say();
  expect(t.config().mode).toBe("plan");
  expect(await t.sent()).toEqual(["load", "prompt", "new", "mode plan", "prompt"]);
}, 60_000);

it("keeps a saved mode when moving the same agent to another host", async () => {
  const t = await claudeThread();
  await t.approve("bypassPermissions");
  await t.say();
  await t.switchAgent("claude@other");
  await t.say();
  expect(t.config().mode).toBe("bypassPermissions");
  expect(await t.sent()).toEqual(["load", "mode bypassPermissions", "prompt", "new", "mode bypassPermissions", "prompt"]);
}, 60_000);

it.each(["session", "threadPreset"] as const)("drops the old mode when a %s card switches agents", async tier => {
  const t = await claudeThread();
  await t.approve("bypassPermissions");
  await t.say();
  await t.confirm({ [tier]: { agent: "codex" } });
  expect(t.config().mode).toBeUndefined();
  expect(t.config().modeCarried).toBeUndefined();
  await t.say();
  expect(await t.sent()).toEqual(["load", "mode bypassPermissions", "prompt", "new", "prompt"]);
}, 60_000);

it("reports when Claude refuses an advertised mode and continues the reply", async () => {
  const t = await claudeThread();
  t.rejectMode("bypassPermissions");
  await t.approve("bypassPermissions");
  await t.say();
  await t.say();
  expect(await t.sent()).toEqual(["load", "mode bypassPermissions", "prompt", "prompt"]);
  expect(t.posted.filter(line => line.includes("fixture refused bypassPermissions"))).toHaveLength(1);
}, 60_000);
