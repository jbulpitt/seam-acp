/** Approving a config proposal that restarts the session, while a reply is running (#1514). */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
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

/** A typed message's turn runs on a real sessiond slot. */
async function running() {
  const h = await savedSessionHost({ ...executables, threadRef: THREAD, promptGate: true,
    finalText: "HELD-REPLY", agentId: "copilot", models: ["new"], otherAgent: true });
  cleanups.push(() => h.close());
  cleanups.push(() => h.releasePrompt());
  // Both controllers of a restart run in this process; the first must count as exited.
  simulateRetiredOwnerProcess();
  const presets = path.join(h.root, "presets.json");
  writeFileSync(presets, JSON.stringify({ channels: {}, threads: { [THREAD]: { location: "fixture" } } }));

  const otherFolder = path.join(h.root, "other-folder");
  mkdirSync(otherFolder);

  const posted: string[] = [];
  let card: any;
  let footer = "";
  const post = async (channel: unknown, content: unknown) => {
    posted.push(typeof content === "string" ? content : JSON.stringify(content));
    return { channel, id: `posted-${posted.length}` };
  };

  /** One controller lifetime. */
  async function boot() {
    const router = h.makeRouter();
    const orch = h.makeOrchestrator(router, {
      sendMessage: post, sendPanel: post,
      editMessage: async (ref: unknown, content: unknown) => { await post(ref, content); },
      findMessageByNonce: async () => ({ status: "absent" }),
      sendElicitationCard: async (channel: unknown, value: unknown) => { card = value; return { channel, id: "proposal-card" }; },
      editElicitationCard: async (_ref: unknown, value: any) => { footer = value.panel.footer; },
    }, { CHANNEL_PRESETS_FILE: presets, SEAM_TURN_RESUME_ENABLED: true,
      SEAM_CONFIG_MUTATION_TIER_C_ENABLED: true }) as any;
    // Production gives the router and the orchestrator one preset map.
    orch.config.threadPresets = (router as any).threadPresets;
    orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
      connectedIds: () => new Set(["fixture"]), slotHealthFor: () => [], markSessionBridge: () => {},
      get: () => ({ host: { workspaceRoot: h.root } }),
      listWorkspaces: async () => [{ name: "other-folder", path: otherFolder }],
      hostExec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) });
    await orch.loadPlugins();
    cleanups.push(() => orch.actionCards.detach());
    return { router, orch };
  }

  const message = (messageId: string, text: string) => ({ messageId,
    channel: { platform: "discord", id: THREAD }, authorId: "fixture-user", authorName: "Fixture",
    authorIsBot: false, text });
  const prompted = async () => (await h.requests().catch(() => [] as any[]))
    .filter(row => row.method === "session/prompt");
  const record = () => h.store.get(h.record.id)!;

  let controller = await boot();
  void controller.orch.submitUserMessage(message("1514-running", "ORIGINAL-WORK")).catch(() => {});
  await vi.waitFor(async () => expect(await prompted()).toHaveLength(1), { timeout: 15_000 });
  const attemptId = "inbound-1514-running";
  const slot = controller.router.getRuntime(h.record.id)!.getSlot()!;

  /** As `index.ts` does on SIGTERM, then the next controller re-attaches the turn. */
  const restart = async ({ reattach = true } = {}) => {
    controller.orch.suspendForRestart();
    await controller.router.disposeAll();
    h.reconnectController(true);
    controller = await boot();
    cleanups.push(() => controller.router.disposeAll());
    if (!reattach) return;
    await controller.orch.recoverInterruptedTurns();
    await vi.waitFor(() => expect(controller.router.getRuntime(h.record.id)?.busy).toBe(true), { timeout: 15_000 });
  };

  /** The agent proposes, and a person clicks Apply. */
  const approve = async (change: Record<string, unknown>) => {
    expect(await controller.orch.proposeConfig(record(), change)).toMatchObject({ ok: true, restartsSession: true });
    await controller.orch.actionCards.handleProposal({ customId: card.buttons[0].customId, messageId: "proposal-card",
      channel: { platform: "discord", id: THREAD }, userId: "fixture-user", userName: "Fixture", kind: "button",
      replyEphemeral: async () => {}, followUpEphemeral: async () => {}, deferUpdate: async () => {} });
    expect(h.store.actionCards.proposals()[0]!.status).toBe("applied");
  };

  const alive = async () => (await h.slots.listSlots()).health.some(row => row.slot === slot && row.alive);
  const kills = () => h.commands.filter(row => row.type === "kill" && row.slot === slot).length;
  /** A change made by another route, as `configure_thread` makes it. */
  const configure = (change: Record<string, unknown>) =>
    controller.orch.getRuntimeTransition().configure(record(), record(), change);
  const finish = async () => {
    await h.releasePrompt();
    await vi.waitFor(() => expect(h.store.turnAttempts.get(attemptId)?.state).toBe("completed"), { timeout: 15_000 });
    await vi.waitFor(() => expect(controller.router.getRuntime(h.record.id)?.busy).not.toBe(true));
  };
  return { h, attemptId, slot, posted, message, configure, finish, otherFolder,
    get footer() { return footer; }, prompted, record, restart, approve, alive, kills,
    get orch() { return controller.orch; }, get router() { return controller.router; } };
}

it.each([
  { name: "a session model", change: { session: { model: "new" } }, restarted: false },
  { name: "a thread preset model", change: { threadPreset: { model: "new" } }, restarted: false },
  { name: "a session model", change: { session: { model: "new" } }, restarted: true },
])("approving $name lets the running reply finish (re-attached: $restarted)", async ({ change, restarted }) => {
  const t = await running();
  if (restarted) await t.restart();
  await t.approve(change);
  expect({ kills: t.kills(), alive: await t.alive(), busy: t.router.getRuntime(t.h.record.id)?.busy })
    .toEqual({ kills: 0, alive: true, busy: true });
  // The card says it, and nothing else does.
  expect(t.footer).toBe("✅ Saved. The change starts after the current reply.");
  expect(t.posted.join("\n")).not.toMatch(/Saved\.|Applied\./);

  await t.h.releasePrompt();
  await vi.waitFor(() => expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("completed"),
    { timeout: 15_000 });
  await vi.waitFor(() => expect(t.posted.join("\n")).toContain("HELD-REPLY"), { timeout: 5_000 });

  // The next message gets a new process on what was approved.
  await t.orch.submitUserMessage(t.message("1514-next", "NEXT-WORK"));
  await vi.waitFor(() => expect(t.h.store.turnAttempts.get("inbound-1514-next")?.state).toBe("completed"),
    { timeout: 15_000 });
  const prompts = await t.prompted();
  const text = (row: any) => row.params.prompt.map((part: any) => part.text).join("");
  const next = prompts.find(row => text(row).includes("NEXT-WORK"))!;
  expect(next.pid).not.toBe(prompts.find(row => text(row).includes("ORIGINAL-WORK"))!.pid);
  const spawn = t.h.commands.findLast(row => row.method === "spawn")!.params;
  expect(spawn.slot).not.toBe(t.slot);
  expect(spawn).toMatchObject({ model: "new" });
  expect(next.params.sessionId).toBe(SAVED_SESSION);
}, 60_000);

it("approving with nothing running restarts at once, as before", async () => {
  const t = await running();
  await t.h.releasePrompt();
  await vi.waitFor(() => expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("completed"),
    { timeout: 15_000 });
  await vi.waitFor(() => expect(t.router.getRuntime(t.h.record.id)?.busy).toBe(false));
  await t.approve({ session: { model: "new" } });
  expect(t.router.getRuntime(t.h.record.id)).toBeUndefined();
  expect(t.footer).toMatch(/^Applied\. Effective now/);
  expect(t.posted.join("\n")).toContain("✅ Applied. Effective now");
}, 60_000);

it.each([
  { name: "agent", during: true }, { name: "agent", during: false },
  { name: "folder", during: true }, { name: "folder", during: false },
])("a later $name change behind an approved proposal starts fresh (during the reply: $during)", async ({ name, during }) => {
  const t = await running();
  await t.approve({ session: { model: "new" } });
  if (!during) await t.finish();

  const outcome = await t.configure(name === "agent" ? { agent: "claude" } : { cwd: t.otherFolder });
  expect((outcome as any).error).toBeUndefined();
  expect(outcome).toMatchObject(during ? { ok: true, resetPending: true } : { ok: true, sessionReset: true });
  if (during) {
    expect({ kills: t.kills(), alive: await t.alive() }).toEqual({ kills: 0, alive: true });
    await t.finish();
  }

  await t.orch.submitUserMessage(t.message("1514-next", "NEXT-WORK"));
  await vi.waitFor(() => expect(t.h.store.turnAttempts.get("inbound-1514-next")?.state).toBe("completed"),
    { timeout: 15_000 });
  const next = (await t.prompted()).find(row => row.params.prompt.some((part: any) => part.text?.includes("NEXT-WORK")))!;
  expect(next.params.sessionId).toBe("replacement-conversation");
  expect((await t.h.requests()).filter(row => row.pid === next.pid && row.method === "session/load")).toEqual([]);
  expect(t.h.commands.findLast(row => row.method === "spawn")!.params)
    .toMatchObject(name === "agent" ? { agentId: "claude" } : { cwd: t.otherFolder });
}, 60_000);

it("approved before the running turn is re-attached, the message says it waits", async () => {
  const t = await running();
  await t.restart({ reattach: false });
  await t.approve({ session: { model: "new" } });
  expect(t.posted).toContain("✅ Saved. The change starts after the current reply.");
  expect(t.posted.join("\n")).not.toContain("Applied.");
  expect({ kills: t.kills(), alive: await t.alive() }).toEqual({ kills: 0, alive: true });
}, 60_000);
