/** A saved permission mode reaches the Claude agent without a new session (#1530). */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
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
async function claudeThread({ held = false } = {}) {
  const h = await savedSessionHost({ ...executables, threadRef: THREAD, agentId: "claude",
    ...(held ? { promptGate: true } : { promptChunks: [{ text: "done", messageId: "reply" }] }) });
  cleanups.push(() => h.close());
  cleanups.push(() => h.releasePrompt());
  simulateRetiredOwnerProcess();
  const presets = path.join(h.root, "presets.json");
  writeFileSync(presets, JSON.stringify({ channels: {}, threads: { [THREAD]: { location: "fixture" } } }));
  let card: any;
  const post = async (to: unknown) => ({ channel: to, id: "posted" });
  let router!: ReturnType<typeof h.makeRouter>;
  let orch: any;
  /** One controller lifetime. */
  const boot = async () => {
    const own = router = h.makeRouter();
    const controller = orch = h.makeOrchestrator(own, {
      sendMessage: post, sendPanel: post, editMessage: async () => {},
      findMessageByNonce: async () => ({ status: "absent" }),
      sendElicitationCard: async (to: unknown, value: unknown) => { card = value; return { channel: to, id: "card" }; },
      editElicitationCard: async () => {},
    }, { CHANNEL_PRESETS_FILE: presets, SEAM_CONFIG_MUTATION_TIER_C_ENABLED: true, SEAM_TURN_RESUME_ENABLED: true }) as any;
    controller.config.threadPresets = (own as any).threadPresets;
    controller.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
      connectedIds: () => new Set(["fixture"]), slotHealthFor: () => [], markSessionBridge: () => {},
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
  const startHeld = async () => {
    void orch.submitUserMessage(message("work")).catch(() => {});
    await vi.waitFor(async () => expect(await sent()).toContain("prompt"), { timeout: 15_000 });
  };
  /** As `index.ts` does on SIGTERM, then the next controller re-attaches the reply. */
  const restartController = async () => {
    orch.suspendForRestart();
    await router.disposeAll();
    h.reconnectController(true);
    await boot();
    await orch.recoverInterruptedTurns();
    await vi.waitFor(() => expect(router.getRuntime(h.record.id)?.busy).toBe(true), { timeout: 15_000 });
  };
  const release = async () => { await h.releasePrompt(); await completed("m1"); };
  const record = () => h.store.get(h.record.id)!;
  const approve = async (mode: string | null) => {
    expect(await orch.proposeConfig(record(), { session: { mode } })).toMatchObject({ ok: true });
    await orch.actionCards.handleProposal({ customId: card.buttons[0].customId, messageId: "card", channel,
      userId: "fixture-user", userName: "Fixture", kind: "button", replyEphemeral: async () => {},
      followUpEphemeral: async () => {}, deferUpdate: async () => {} });
  };
  /** What the agent processes were sent, in order: session starts, modes and prompts. */
  const sent = async (): Promise<string[]> => (await h.requests().catch(() => [] as any[])).flatMap((row: any) =>
    row.method === "session/set_mode" ? [`mode ${row.params.modeId}`]
      : ["session/new", "session/load", "session/prompt"].includes(row.method) ? [row.method.slice(8)] : []);
  const stopAgent = () => router.invalidate(h.record.id);
  const seamMode = (mode: string) => orch.getRuntimeTransition().setMode(record(), mode);
  return { say, approve, sent, stopAgent, seamMode, startHeld, restartController, release };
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
  const sent = await thread.sent();
  // The same process: nothing is loaded again, and the next message runs in the approved mode.
  expect(sent.filter(row => row === "load" || row === "new")).toEqual(["load"]);
  expect(sent.slice(0, -1).filter(row => row.startsWith("mode ")).at(-1)).toBe("mode plan");
}, 60_000);
