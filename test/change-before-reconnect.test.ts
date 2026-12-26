/** A change saved after a restart, before the host of a running turn is back (#1518). */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { MessageFlags } from "discord.js";
import { CONFIG_SET_FIELD_NAMES, type ConfigSetRequest } from "../packages/core/src/core/config-apply-plan.js";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";

const THREAD = "111111111111111111";
let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** A typed message's turn runs on a real sessiond slot, then the controller restarts. */
async function restartedBeforeItsBridge() {
  const h = await savedSessionHost({ ...executables, threadRef: THREAD, promptGate: true,
    finalText: "HELD-REPLY", models: ["new"], otherAgent: true });
  cleanups.push(() => h.close());
  cleanups.push(() => h.releasePrompt());
  // Both controllers run in this process; the first must count as exited.
  simulateRetiredOwnerProcess();
  const presets = path.join(h.root, "presets.json");
  writeFileSync(presets, JSON.stringify({ channels: {}, threads: { [THREAD]: { location: "fixture" } } }));

  const posted: string[] = [];
  const post = async (channel: unknown, content: unknown) => {
    posted.push(typeof content === "string" ? content : JSON.stringify(content));
    return { channel, id: `posted-${posted.length}` };
  };
  let connected = true;
  const ready = new Set<(location: string) => void>();
  const hub = { isBridgeReady: () => connected, muxFor: () => connected ? h.mux : undefined,
    connectedIds: () => new Set(connected ? ["fixture"] : []), slotHealthFor: () => [], markSessionBridge: () => {},
    onBridgeReady: (listener: (location: string) => void) => { ready.add(listener); return () => ready.delete(listener); } };

  /** One controller lifetime. */
  async function boot() {
    const router = h.makeRouter();
    const orch = h.makeOrchestrator(router, {
      sendMessage: post, sendPanel: post,
      editMessage: async (ref: unknown, content: unknown) => { await post(ref, content); },
      findMessageByNonce: async () => ({ status: "absent" }),
    }, { CHANNEL_PRESETS_FILE: presets, SEAM_TURN_RESUME_ENABLED: true,
      SEAM_CONFIG_MUTATION_TIER_C_ENABLED: true }) as any;
    orch.config.threadPresets.set(THREAD, { location: "fixture" });
    orch.setBridgeHub(hub);
    await orch.loadPlugins();
    return { router, orch };
  }

  const message = (messageId: string, text: string) => ({ messageId,
    channel: { platform: "discord", id: THREAD }, authorId: "fixture-user", authorName: "Fixture",
    authorIsBot: false, text });
  const requests = () => h.requests().catch(() => [] as any[]);
  const prompted = async () => (await requests()).filter(row => row.method === "session/prompt");

  const first = await boot();
  void first.orch.submitUserMessage(message("1518-running", "ORIGINAL-WORK")).catch(() => {});
  await vi.waitFor(async () => expect(await prompted()).toHaveLength(1), { timeout: 15_000 });
  const attemptId = "inbound-1518-running";
  const slot = first.router.getRuntime(h.record.id)!.getSlot()!;

  // As `index.ts` does on SIGTERM. The next controller starts before the bridge has dialled it.
  first.orch.suspendForRestart();
  await first.router.disposeAll();
  expect(h.store.turnAttempts.get(attemptId)).toMatchObject({ state: "suspended", remoteRecovery: { slot } });
  connected = false;
  h.reconnectController(true);
  h.disconnectBridge();
  const next = await boot();
  await next.orch.recoverInterruptedTurns();
  cleanups.push(() => next.router.disposeAll());

  const connect = () => {
    h.reconnectController();
    connected = true;
    for (const listener of [...ready]) listener("fixture");
  };
  const alive = async () => (await h.slots.listSlots()).health.some(row => row.slot === slot && row.alive);
  const record = () => h.store.get(h.record.id)!;
  return { h, ...next, attemptId, slot, posted, message, prompted, connect, alive, record };
}

type Restarted = Awaited<ReturnType<typeof restartedBeforeItsBridge>>;
const actor = { id: "fixture-user", name: "Fixture" };
const channel = { platform: "discord", id: THREAD };

/** The ways a person or an agent saves these two changes. */
const paths = {
  "configure_thread": (t: Restarted, change: Change) =>
    t.orch.getRuntimeTransition().configure(t.record(), t.record(), change),
  "the slash command": (t: Restarted, change: Change) => t.orch.getRuntimeTransition()[change.agent
    ? "applyAgentChange" : "applyModelChange"](channel, t.record(), change.agent ?? change.model, actor, async () => {}),
  "config set": async (t: Restarted, change: Change) => {
    const request = { json: null, rebuild: false,
      values: { ...Object.fromEntries(CONFIG_SET_FIELD_NAMES.map(key => [key, null])), ...change },
      supplied: CONFIG_SET_FIELD_NAMES.filter(key => change[key as keyof Change] != null) } as ConfigSetRequest;
    const plan = t.orch.getConfigApplyPlan();
    const prepared = await plan.prepareConfigSet(t.record(), channel, request);
    if (!prepared.ok) throw new Error(prepared.message);
    return plan.applyPreparedConfigSet(t.record(), channel, request, prepared.prepared, actor,
      { retireRuntime: true, applyName: false });
  },
};
type Change = { model?: string; agent?: string };
const changes: Array<{ name: string; change: Change; runs: Record<string, string> }> = [
  { name: "a Codex model", change: { model: "new" }, runs: { agentId: "codex", model: "new" } },
  { name: "an agent switch", change: { agent: "claude" }, runs: { agentId: "claude" } },
];
const cases = changes.flatMap(row => [
  ...Object.keys(paths).map(via => ({ ...row, via: via as keyof typeof paths, back: false })),
  { ...row, via: "configure_thread" as const, back: true },
]);

it.each(cases)("$name through $via leaves the running reply to finish (host back first: $back)",
  async ({ change, runs, via, back }) => {
    const t = await restartedBeforeItsBridge();
    if (back) {
      t.connect();
      await vi.waitFor(() => expect(t.router.getRuntime(t.h.record.id)?.busy).toBe(true), { timeout: 15_000 });
    }
    expect(await paths[via](t, change)).toMatchObject({ ok: true });
    // Still waiting on the running turn, on its own conversation.
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("suspended");
    expect(t.record().acpSessionId).toBe(SAVED_SESSION);
    expect(t.router.hasPendingRuntimeTransition(t.h.record.id)).toBe(true);

    if (!back) t.connect();
    await t.h.releasePrompt();
    await vi.waitFor(() => expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("completed"),
      { timeout: 15_000 });
    await vi.waitFor(() => expect(t.posted.join("\n")).toContain("HELD-REPLY"), { timeout: 5_000 });

    // The change applies to the next message: a fresh conversation, on what was saved.
    await t.orch.submitUserMessage(t.message("1518-next", "NEXT-WORK"));
    await vi.waitFor(() => expect(t.h.store.turnAttempts.get("inbound-1518-next")?.state).toBe("completed"),
      { timeout: 15_000 });
    const next = (await t.prompted()).at(-1)!;
    expect(next.params.prompt.map((part: any) => part.text).join("")).toContain("NEXT-WORK");
    expect(next.params.sessionId).not.toBe(SAVED_SESSION);
    expect(t.h.commands.findLast(row => row.method === "spawn")!.params).toMatchObject(runs);
  }, 60_000);

// A host may never come back, so the person's own stop must still end the wait.
it.each(["cmdAbort", "cmdReset"] as const)("%s ends the wait when the host has not come back", async name => {
  const t = await restartedBeforeItsBridge();
  expect(await paths.configure_thread(t, { agent: "claude" })).toMatchObject({ ok: true, resetPending: true });
  const replies: string[] = [];
  const reply = async (message: { content: string }) => { replies.push(message.content); };
  vi.spyOn(t.orch, "recordFromInteraction").mockImplementation(() => t.record());
  await t.orch[name]({ deferred: true, replied: false, ephemeral: true, flags: MessageFlags.Ephemeral,
    editReply: reply, followUp: reply });
  console.log(name, JSON.stringify(replies), t.h.store.turnAttempts.get(t.attemptId)?.state);
  expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("cancelled");

  t.connect();
  await t.h.releasePrompt();
  // An abort cannot reach an absent host, so let the agent it left behind finish.
  await vi.waitFor(async () => expect((await t.h.slots.listSlots()).health
    .find(row => row.slot === t.slot && row.alive)?.recovery?.phase).toBe("succeeded"), { timeout: 10_000 });
  await t.orch.submitUserMessage(t.message("1518-next", "NEXT-WORK"));
  await vi.waitFor(() => expect(t.h.store.turnAttempts.get("inbound-1518-next")?.state).toBe("completed"),
    { timeout: 15_000 });
  expect(t.h.commands.findLast(row => row.method === "spawn")!.params).toMatchObject({ agentId: "claude" });
}, 60_000);
