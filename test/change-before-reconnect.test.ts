/** Changes saved while a running turn's host is disconnected (#1518, #1537). */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { MessageFlags } from "discord.js";
import { pino } from "pino";
import { buildChannelPresetMaps } from "../packages/core/src/config.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { CONFIG_SET_FIELD_NAMES, type ConfigSetRequest } from "../packages/core/src/core/config-apply-plan.js";
import { makeCustomId, snapshotFromDescribe } from "../packages/core/src/platforms/discord/config-editor.js";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { queuedBatchActions } from "../packages/core/src/core/parked-prompts/controls.js";

const THREAD = "111111111111111111";
let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** A real sessiond slot loses its bridge, with or without a controller restart. */
async function withDisconnectedHost(work: "message" | "handoff" = "message",
  controller: "restart" | "live" | "connected" = "restart", heldOpening = false, agentFixture?: string) {
  const h = await savedSessionHost({ ...executables, threadRef: THREAD, promptGate: true,
    finalText: "HELD-REPLY", models: ["new"], otherAgent: true, agentFixture });
  cleanups.push(() => h.close());
  cleanups.push(() => h.releasePrompt());
  const other = await savedSessionHost({ ...executables, promptGate: true, finalText: "MOVED-REPLY", otherAgent: true });
  cleanups.push(() => other.close());
  // The fixture agent finishes a turn only once its gate is open.
  await other.releasePrompt();
  // Both controllers run in this process; the first must count as exited.
  if (controller === "restart") simulateRetiredOwnerProcess();
  const presets = path.join(h.root, "presets.json");
  writeFileSync(presets, JSON.stringify({
    channels: {}, threads: { [THREAD]: { location: "fixture" } },
    bridges: { fixture: { tokenHash: "0".repeat(64) }, other: { tokenHash: "1".repeat(64) } },
  }));

  const posted: string[] = [];
  let card: any;
  let cards = 0;
  let footer = "";
  let editorPanel: any;
  const post = async (channel: unknown, content: unknown) => {
    posted.push(typeof content === "string" ? content : JSON.stringify(content));
    return { channel, id: `posted-${posted.length}` };
  };
  let connected = true;
  const ready = new Set<(location: string) => void>();
  const up = (location: string) => location === "other" || connected;
  const hub = { isBridgeReady: up, muxFor: (location: string) => location === "other" ? other.mux : h.mux,
    connectedIds: () => new Set(["other", ...(connected ? ["fixture"] : [])]),
    installedAgentsByHost: () => new Map([...hub.connectedIds()].map(location => [location, new Set(["codex", "claude"])])),
    slotHealthFor: () => [], markSessionBridge: () => {},
    get: (location: string) => ({ host: { workspaceRoot: location === "other" ? other.root : h.root } }),
    listWorkspaces: async () => [], hostExec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    onBridgeReady: (listener: (location: string) => void) => { ready.add(listener); return () => ready.delete(listener); } };

  /** One controller lifetime. */
  async function boot() {
    const router = h.makeRouter();
    for (const wiring of [(router as any).seamMcp, (router as any).executionBridge]) {
      wiring.muxForLocation = (location: string) => location === "other" ? other.mux : h.mux;
    }
    const orch = h.makeOrchestrator(router, {
      sendMessage: post, sendPanel: async (channel: unknown, panel: { title?: string }) => {
        if (panel.title?.includes("Thread config")) editorPanel = panel;
        return post(channel, panel);
      },
      editPanel: async (_message: unknown, panel: { title?: string }) => {
        if (panel.title?.includes("Thread config")) editorPanel = panel;
      },
      sendChoicePicker: async (_channel: unknown, picker: { choices: Array<{ value: string }> }) => {
        expect(picker.choices).toContainEqual(expect.objectContaining({ value: "codex@other" }));
        return { value: "codex@other", userId: "fixture-user" };
      },
      editMessage: async (ref: unknown, content: unknown) => { await post(ref, content); },
      findMessageByNonce: async () => ({ status: "absent" }),
      sendElicitationCard: async (channel: unknown, value: unknown) => { card = value; return { channel, id: `proposal-card-${++cards}` }; },
      editElicitationCard: async (_ref: unknown, value: any) => { footer = value.panel.footer; },
    }, { CHANNEL_PRESETS_FILE: presets, SEAM_TURN_RESUME_ENABLED: true,
      bridgePresets: buildChannelPresetMaps(presets).bridgePresets,
      SEAM_CONFIG_MUTATION_TIER_C_ENABLED: true,
      // Production's default. A shorter one fires for a lost turn after its test has closed the store.
      TURN_TIMEOUT_SECONDS: 900 }) as any;
    // Production gives the router and the orchestrator one preset map.
    orch.config.threadPresets = (router as any).threadPresets;
    orch.setBridgeHub(hub);
    await orch.loadPlugins();
    const watcher = createRuntimeDispatchWatcher({ attempts: h.store.turnAttempts, dataDir: h.root,
      logger: pino({ level: "silent" }) as any, resumeEnabled: true, pollMs: 100, runtime: orch as any });
    orch.setDispatchWatcher(watcher);
    cleanups.push(() => watcher.stop());
    cleanups.push(() => orch.actionCards.detach());
    watcher.start();
    return { router, orch, watcher };
  }

  const message = (messageId: string, text: string) => ({ messageId,
    channel: { platform: "discord", id: THREAD }, authorId: "fixture-user", authorName: "Fixture",
    authorIsBot: false, text });
  const requests = () => h.requests().catch(() => [] as any[]);
  const prompted = async () => (await requests()).filter(row => row.method === "session/prompt");

  const first = await boot();
  const handoff = (id: string, prompt: string) => enqueueDispatchSpec(h.root, { id, target: THREAD, prompt,
    session: "live", kind: "handoff", reportBack: false, stream: true, createdUtc: new Date().toISOString() },
    h.store.turnAttempts);
  if (work === "handoff") await handoff("1518-handoff", "ORIGINAL-WORK");
  else void first.orch.submitUserMessage(message("1518-running", "ORIGINAL-WORK")).catch(() => {});
  await vi.waitFor(async () => expect(await prompted()).toHaveLength(1), { timeout: 30_000 });
  const attemptId = work === "handoff" ? "1518-handoff" : "inbound-1518-running";
  await vi.waitFor(() => expect(h.store.turnAttempts.get(attemptId)?.remoteRecovery).toBeTruthy());
  const slot = first.router.getRuntime(h.record.id)!.getSlot()!;

  let next = first;
  if (controller === "restart") {
    // As `index.ts` does on SIGTERM. The next controller starts before the bridge has dialled it.
    if (heldOpening) await vi.waitFor(() => expect(h.store.turnAttempts.get(attemptId)?.submissions?.at(-1)?.observedUpdateTypes)
      .toContain("agent_message_chunk"), { timeout: 5_000 });
    first.watcher.stop();
    first.orch.suspendForRestart();
    await first.router.disposeAll();
    // Model a controller that read the opening update without saving its text.
    if (heldOpening) h.store.turnAttempts.dropStreamText(attemptId);
    // A real restart ends the process, so nothing it registered hears what follows.
    (h.store.turnAttempts as any).settledListeners.clear();
    expect(h.store.turnAttempts.get(attemptId)).toMatchObject({ state: "suspended", remoteRecovery: { slot } });
    h.reconnectController(true);
  }
  const drop = () => { connected = false; h.disconnectBridge(); };
  if (controller !== "connected") drop();
  if (controller === "restart") {
    next = await boot();
    await next.orch.recoverInterruptedTurns();
  }
  cleanups.push(() => next.router.disposeAll());

  const connect = () => {
    h.reconnectController();
    connected = true;
    for (const listener of [...ready]) listener("fixture");
  };
  const alive = async () => (await h.slots.listSlots()).health.some(row => row.slot === slot && row.alive);
  const record = () => h.store.get(h.record.id)!;
  const completed = (id: string) => vi.waitFor(() => expect(h.store.turnAttempts.get(id)?.state).toBe("completed"),
    { timeout: 30_000 });
  /** What the healthy host's agent was asked. */
  const onOther = async () => (await other.requests().catch(() => [] as any[]))
    .filter(row => row.method === "session/prompt")
    .map(row => row.params.prompt.map((part: any) => part.text).join("") as string);
  /** The agent proposes, and a person clicks Apply. */
  const approve = async (change: Record<string, unknown>) => {
    expect(await next.orch.proposeConfig(record(), change)).toMatchObject({ ok: true });
    await next.orch.actionCards.handleProposal({ customId: card.buttons[0].customId, messageId: `proposal-card-${cards}`,
      channel: { platform: "discord", id: THREAD }, userId: "fixture-user", userName: "Fixture", kind: "button",
      replyEphemeral: async () => {}, followUpEphemeral: async () => {}, deferUpdate: async () => {} });
  };
  return { approve, get footer() { return footer; }, get editorPanel() { return editorPanel; },
    h, other, ...next, attemptId, slot, posted, message, prompted, connect, drop, alive, record, handoff, completed, onOther };
}

type Disconnected = Awaited<ReturnType<typeof withDisconnectedHost>>;
const actor = { id: "fixture-user", name: "Fixture" };
const channel = { platform: "discord", id: THREAD };

/** The ways a person or an agent saves these two changes. */
const paths = {
  "configure_thread": (t: Disconnected, change: Change) =>
    t.orch.getRuntimeTransition().configure(t.record(), t.record(), change),
  "the slash command": (t: Disconnected, change: Change) => t.orch.getRuntimeTransition()[change.agent
    ? "applyAgentChange" : "applyModelChange"](channel, t.record(), change.agent ?? change.model, actor, async () => {}),
  "config set": async (t: Disconnected, change: Change) => {
    const request = { json: null, rebuild: false,
      values: { ...Object.fromEntries(CONFIG_SET_FIELD_NAMES.map(key => [key, null])), ...change },
      supplied: CONFIG_SET_FIELD_NAMES.filter(key => change[key as keyof Change] != null) } as ConfigSetRequest;
    // The ports the command itself uses, so a field they drop shows here.
    const ports = t.orch.configUi.ui.ports;
    const prepared = await ports.prepareSet(channel, request);
    if (!prepared.ok) throw new Error(prepared.message);
    return ports.applySet(channel, request, prepared.prepared, actor,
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
    const t = await withDisconnectedHost();
    if (back) {
      t.connect();
      await vi.waitFor(() => expect(t.router.getRuntime(t.h.record.id)?.busy).toBe(true), { timeout: 15_000 });
    }
    const saved = await paths[via](t, change);
    expect(saved).toMatchObject({ ok: true });
    // Away, the person is told which host and how to move on.
    const waits = "Saved. `fixture` is offline. The change starts after its current reply finishes. To carry on now, move this thread to another host.";
    if (back) expect(JSON.stringify([saved, t.posted])).not.toContain("is offline");
    else expect(JSON.stringify([saved, t.posted])).toContain(waits);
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
  const t = await withDisconnectedHost();
  expect(await paths.configure_thread(t, { agent: "claude" })).toMatchObject({ ok: true, resetPending: true });
  const replies: string[] = [];
  const reply = async (message: { content: string }) => { replies.push(message.content); };
  vi.spyOn(t.orch, "recordFromInteraction").mockImplementation(() => t.record());
  await t.orch[name]({ deferred: true, replied: false, ephemeral: true, flags: MessageFlags.Ephemeral,
    editReply: reply, followUp: reply });
  if (name === "cmdAbort") expect(replies.join()).toContain("A waiting change applies once the old agent finishes.");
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

/** The ways a thread is moved to another host, keeping the agent it has. */
const moves = {
  "configure_thread": (t: Disconnected, agent = "codex") =>
    t.orch.getRuntimeTransition().configure(t.record(), t.record(), { agent: `${agent}@other` }),
  "the slash command": (t: Disconnected, agent = "codex") => t.orch.getRuntimeTransition()
    .applyAgentChange(channel, t.record(), `${agent}@other`, actor, async () => {}),
  "config set": (t: Disconnected, agent = "codex") => paths["config set"](t, { agent: `${agent}@other` }),
  "a proposal card": async (t: Disconnected) => {
    await t.approve({ threadPreset: { location: "other" } });
    return { ok: true };
  },
  "the settings card": (t: Disconnected) => {
    const d = t.router.describeConfig(t.record());
    return t.orch.getConfigApplyPlan().saveEditor({ id: "1518-settings", threadId: THREAD, userId: actor.id,
      createdAt: Date.now(), updatedAt: Date.now(), warnings: [], overlay: { location: "other" },
      snapshot: snapshotFromDescribe(d, { location: d.location.value, agent: d.agent.value, model: d.model.value,
        effort: d.effort.value, cwd: d.cwd.value, permission: d.permission.value, detached: d.detached.value,
        fastMode: false, statusCardStyle: "full", simpleCardGif: false, role: null, disableThreadPrefix: false }),
    }, actor, () => true);
  },
};
const agentSwitchElsewhere = (t: Disconnected) =>
  t.orch.getRuntimeTransition().configure(t.record(), t.record(), { agent: "claude@other" });
const movedNotice = "Moved to `other`. The reply still running on `fixture` won't be posted.";

it.each([...Object.keys(moves) as Array<keyof typeof moves>, "an agent switch to the other host" as const])(
  "moving off a host that never returns through %s applies at once", async via => {
    const t = await withDisconnectedHost();
    expect(await (via === "an agent switch to the other host" ? agentSwitchElsewhere : moves[via])(t))
      .toMatchObject({ ok: true });
    await vi.waitFor(() => expect(t.posted).toContain(movedNotice), { timeout: 10_000 });
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("cancelled");

    await t.orch.submitUserMessage(t.message("1518-next", "NEXT-WORK"));
    await t.completed("inbound-1518-next");
    expect((await t.onOther()).join()).toContain("NEXT-WORK");
    expect(t.posted.join("\n")).not.toContain("is offline");

    // The old host coming back posts nothing from the turn left there.
    t.connect();
    await t.h.releasePrompt();
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(t.posted.join("\n")).not.toContain("HELD-REPLY");
    expect(t.posted.filter(text => text === movedNotice)).toHaveLength(1);
  }, 60_000);

it("a proposal card on the same host says the host is offline, and waits", async () => {
  const t = await withDisconnectedHost();
  await t.approve({ session: { model: "new" } });
  const waits = "Saved. `fixture` is offline. The change starts after its current reply finishes. To carry on now, move this thread to another host.";
  expect(t.footer).toBe(`✅ ${waits}`);
  expect(t.posted).not.toContain(`✅ ${waits}`);
  expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("suspended");
}, 60_000);

it.each([
  { work: "handoff" as const, queue: false, via: "configure_thread" as const },
  { work: "message" as const, queue: true, via: "configure_thread" as const },
  { work: "handoff" as const, queue: true, via: "configure_thread" as const },
  { work: "handoff" as const, queue: false, via: "a proposal card" as const },
])("work waiting behind a lost $work runs after a move by $via (queue mode: $queue)", async ({ work, queue, via }) => {
  const t = await withDisconnectedHost(work);
  if (queue) t.orch.setMessagesWhileBusy(channel, "queue");
  const waiting = t.orch.submitUserMessage(t.message("1518-waiting", "WAITING-WORK"));
  // Long enough to have run, if nothing held it.
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(await t.onOther()).toEqual([]);

  expect(await moves[via](t)).toMatchObject({ ok: true });
  await waiting;
  await vi.waitFor(async () => expect((await t.onOther()).join()).toContain("WAITING-WORK"), { timeout: 30_000 });

  // And work sent afterwards.
  await t.handoff("1518-later-handoff", "LATER-HANDOFF");
  await t.completed("1518-later-handoff");
  const now = new Date().toISOString();
  t.h.store.upsertScheduled({ id: "1518-schedule", platform: "discord", channelRef: THREAD, parentRef: null,
    name: "Later", promptText: "SCHEDULED-WORK", cron: "* * * * *", timezone: "UTC", model: null, cwd: null,
    targetChannel: THREAD, outputType: "card", sessionMode: "live", catchupSeconds: 0, enabled: true,
    legacyAttachmentCount: 0, createdBy: "fixture", createdUtc: now, updatedUtc: now, lastRunUtc: null,
    lastStatus: null, nextRunUtc: null, pinnedSessionId: null });
  await t.orch.runScheduledPrompt("1518-schedule");
  await vi.waitFor(async () => expect((await t.onOther()).join()).toContain("SCHEDULED-WORK"), { timeout: 30_000 });
  expect((await t.onOther()).join()).toContain("LATER-HANDOFF");
  // Nothing went to the lost host.
  expect(await t.prompted()).toHaveLength(1);
}, 90_000);

// A card change that waits must not swallow the move made after it.
const sameHostCards = [
  { card: "a model", change: { session: { model: "new" } }, agent: "codex", runs: { agentId: "codex", model: "new" } },
  { card: "an agent", change: { session: { agent: "claude" } }, agent: "claude", runs: { agentId: "claude" } },
];
it.each(sameHostCards.flatMap(row => (["handoff", "message"] as const).flatMap(work =>
  (Object.keys(moves) as Array<keyof typeof moves>).map(via => ({ ...row, work, via })))))(
  "$card card, then a move by $via, with a $work running", async ({ change, agent, runs, work, via }) => {
    const t = await withDisconnectedHost(work);
    await t.approve(change);
    expect(t.footer).toContain("`fixture` is offline");
    expect(t.router.hasPendingRuntimeTransition(t.h.record.id)).toBe(true);

    expect(await moves[via](t, agent)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(t.posted).toContain(movedNotice), { timeout: 10_000 });

    await t.orch.submitUserMessage(t.message("1518-next", "NEXT-WORK"));
    await t.completed("inbound-1518-next");
    const asked = await t.other.requests();
    const prompt = asked.filter(row => row.method === "session/prompt").at(-1)!;
    expect(prompt.params.prompt.map((part: any) => part.text).join("")).toContain("NEXT-WORK");
    expect(prompt.params.sessionId).not.toBe(SAVED_SESSION);
    expect(asked.filter(row => row.method === "session/load")).toEqual([]);
    expect(t.other.commands.findLast(row => row.method === "spawn")!.params).toMatchObject(runs);

    t.connect();
    await t.h.releasePrompt();
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(t.posted.join("\n")).not.toContain("HELD-REPLY");
  }, 90_000);

// Any restart that finds the reply still running queues an empty step. A later move must take its place.
it.each(["the slash command", "config set", "the settings card"] as const)(
  "a restart left waiting does not swallow a move by %s", async via => {
    const t = await withDisconnectedHost("handoff");
    await t.router.invalidate(t.h.record.id, { clearAcpSession: false });
    expect(t.router.hasPendingRuntimeTransition(t.h.record.id)).toBe(true);

    expect(await moves[via](t)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(t.posted).toContain(movedNotice), { timeout: 10_000 });
    await t.orch.submitUserMessage(t.message("1518-next", "NEXT-WORK"));
    await t.completed("inbound-1518-next");
    const prompt = (await t.other.requests()).filter(row => row.method === "session/prompt").at(-1)!;
    expect(prompt.params.sessionId).not.toBe(SAVED_SESSION);
  }, 90_000);

it.each((["message", "handoff"] as const).flatMap(work =>
  (Object.keys(moves) as Array<keyof typeof moves>).map(via => ({ work, via }))))(
  "moving by $via with a $work still attached to the controller releases the queue", async ({ work, via }) => {
    const t = await withDisconnectedHost(work, "live");
    t.orch.setMessagesWhileBusy(channel, "queue");
    await t.orch.submitUserMessage(t.message("1537-waiting", "WAITING-WORK"));
    expect(t.h.store.getParkedByChannel("discord", THREAD)).toMatchObject({ kind: "user_queue" });
    expect(t.h.store.turnAttempts.get(t.attemptId)).toMatchObject({ state: "active", remoteRecovery: { slot: t.slot } });
    expect(t.router.getRuntime(t.h.record.id)?.busy).toBe(true);
    expect(await t.onOther()).toEqual([]);

    const moved = await moves[via](t);
    expect(moved).toMatchObject({ ok: true });
    if (via === "configure_thread") expect(moved).toMatchObject({ sessionReset: true, resetReason: "location-switch" });
    if (via === "config set") expect(moved).toMatchObject({ pending: false });
    if (via === "the settings card") expect(moved).toMatchObject({ selectionPending: false });
    expect(JSON.stringify(moved)).not.toContain("applies when the current reply finishes");
    expect(t.footer).not.toContain("starts after the current reply");
    expect(t.router.hasPendingRuntimeTransition(t.h.record.id)).toBe(false);
    expect(t.record().acpSessionId).not.toBe(SAVED_SESSION);
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("cancelled");
    await vi.waitFor(() => expect(t.posted).toContain(movedNotice), { timeout: 10_000 });
    await vi.waitFor(() => expect(t.posted.join("\n")).toContain("MOVED-REPLY"), { timeout: 30_000 });
    await vi.waitFor(() => expect(t.orch.isChannelBusy(channel)).toBe(false), { timeout: 10_000 });
    expect(await t.onOther()).toEqual([expect.stringContaining("WAITING-WORK")]);
    expect(await t.prompted()).toHaveLength(1);

    // Finish the old turn while disconnected so the bridge has a reply to replay.
    await t.h.releasePrompt();
    await vi.waitFor(async () => expect((await t.h.slots.listSlots()).health
      .find(row => row.slot === t.slot)?.recovery?.phase).toBe("succeeded"), { timeout: 10_000 });
    t.connect();
    await t.orch.submitUserMessage(t.message("1537-next", "NEXT-WORK"));
    await t.completed("inbound-1537-next");
    expect((await t.onOther()).at(-1)).toContain("NEXT-WORK");
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("cancelled");
    expect(t.posted.join("\n")).not.toContain("HELD-REPLY");
  }, 90_000);

it.each(["live", "restart"] as const)("reconnecting after a move reaps the still-running agent (%s controller)", async controller => {
  const t = await withDisconnectedHost("message", controller);
  const [{ pid }] = await t.prompted();
  expect(await moves.configure_thread(t)).toMatchObject({ ok: true });
  expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("cancelled");
  expect(await t.alive()).toBe(true);
  expect(() => process.kill(pid, 0)).not.toThrow();

  const beforeReconnect = t.h.commands.length;
  t.connect();
  // A live controller sends its held kill as the mux reconnects. The cold
  // controller still uses the sweep registered on bridge readiness.
  if (controller === "restart") {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      t.orch.sweepUnownedSlots("fixture");
      await vi.advanceTimersByTimeAsync(90_000);
    } finally {
      vi.useRealTimers();
    }
  } else {
    expect(t.h.commands[beforeReconnect]).toEqual({ type: "kill", slot: t.slot });
  }
  await vi.waitFor(async () => {
    expect(await t.alive()).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  }, { timeout: 10_000 });
  expect(t.h.commands).toContainEqual({ type: "kill", slot: t.slot });
  expect(t.posted.join("\n")).not.toContain("HELD-REPLY");
}, 60_000);

it.each((["message", "handoff"] as const).flatMap(work =>
  [false, true].map(change => ({ work, change }))))(
  "a brief drop preserves a running $work (same-host change: $change)", async ({ work, change }) => {
    const t = await withDisconnectedHost(work, "live");
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("active");
    if (change) {
      expect(await paths.configure_thread(t, { model: "new" })).toMatchObject({
        ok: true, resetPending: true, warnings: expect.arrayContaining([expect.stringContaining("`fixture` is offline")]),
      });
    } else {
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("active");
    expect(t.record().acpSessionId).toBe(SAVED_SESSION);

    t.connect();
    expect(t.router.getRuntime(t.h.record.id)?.getSlot()).toBe(t.slot);
    await t.h.releasePrompt();
    await t.completed(t.attemptId);
    await vi.waitFor(() => expect(t.posted.join("\n")).toContain("HELD-REPLY"), { timeout: 10_000 });
    expect(await t.prompted()).toHaveLength(1);
    expect(t.h.commands.filter(row => row.type === "kill" && row.slot === t.slot)).toEqual([]);

    if (change) {
      await t.orch.submitUserMessage(t.message("1537-same-host", "NEXT-WORK"));
      await t.completed("inbound-1537-same-host");
      expect(t.h.commands.findLast(row => row.method === "spawn")?.params).toMatchObject({ model: "new" });
    }
    expect(await t.onOther()).toEqual([]);
  }, 90_000);


async function pickMoveOnSettings(t: Disconnected) {
  const ui = t.orch.configUi.ui;
  const editorChannel = { ...channel, parentId: "222222222222222222" };
  const draft = await ui.openConfigEditorCard(editorChannel, actor.id);
  const click = (action: string) => ui.handleConfigEditorComponent({
    customId: makeCustomId(draft.id, action), messageId: draft.messageId, channel: editorChannel,
    userId: actor.id, userName: actor.name, kind: "button", replyEphemeral: async () => {},
    followUpEphemeral: async () => {}, deferUpdate: async () => {},
  });
  await click("agent");
  expect(t.editorPanel.actions.flat().find((button: { label: string }) => button.label === "Save").disabled).toBe(false);
  await click("save");
}

it.each(Object.keys(moves) as Array<keyof typeof moves>)(
  "repeating a move by %s after the source disconnects applies it", async via => {
    const t = await withDisconnectedHost("message", "connected");
    t.orch.setMessagesWhileBusy(channel, "queue");
    await t.orch.submitUserMessage(t.message("1537-repeat-waiting", "WAITING-WORK"));
    if (via === "the settings card") await pickMoveOnSettings(t);
    else expect(await moves[via](t)).toMatchObject({ ok: true });
    expect(t.router.describeConfig(t.record()).location.value).toBe("other");
    expect(t.router.hasPendingRuntimeTransition(t.h.record.id)).toBe(true);

    t.drop();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("active");
    expect(await t.onOther()).toEqual([]);

    if (via === "the settings card") {
      await pickMoveOnSettings(t);
    } else {
      const repeated = await moves[via](t);
      expect(repeated).toMatchObject({ ok: true });
      if (via === "configure_thread") expect(repeated).toMatchObject({ sessionReset: true, resetReason: "location-switch" });
      if (via === "the slash command") expect(repeated).toMatchObject({ message: expect.stringContaining("Agent switched") });
      if (via === "config set") expect(repeated).toMatchObject({ restartRequested: true, pending: false });
    }
    expect(t.router.hasPendingRuntimeTransition(t.h.record.id)).toBe(false);
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("cancelled");
    await vi.waitFor(() => expect(t.posted).toContain(movedNotice), { timeout: 10_000 });
    await vi.waitFor(async () => expect(await t.onOther()).toEqual([expect.stringContaining("WAITING-WORK")]),
      { timeout: 30_000 });
  }, 60_000);

it.each([
  { name: "configure_thread with a model", via: "configure_thread", change: { agent: "codex@other", model: "new" },
    runs: { agentId: "codex", model: "new" } },
  { name: "configure_thread with a different agent", via: "configure_thread", change: { agent: "claude@other" },
    runs: { agentId: "claude" } },
  { name: "/seam agent with a different agent", via: "the slash command", change: { agent: "claude@other" },
    runs: { agentId: "claude" } },
] as const)("repeating a move by $name applies both changes", async ({ via, change, runs }) => {
  const t = await withDisconnectedHost("message", "connected");
  t.orch.setMessagesWhileBusy(channel, "queue");
  await t.orch.submitUserMessage(t.message("1537-repeat-with-change", "WAITING-WORK"));
  expect(await moves.configure_thread(t)).toMatchObject({ ok: true, resetPending: true });
  t.drop();
  expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("active");

  const repeated = await paths[via](t, change);
  expect(repeated).toMatchObject(via === "configure_thread"
    ? { ok: true, sessionReset: true, resetReason: "location-switch" }
    : { ok: true, message: expect.stringContaining("Agent switched") });
  expect(t.router.hasPendingRuntimeTransition(t.h.record.id)).toBe(false);
  expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("cancelled");
  await vi.waitFor(async () => expect(await t.onOther()).toEqual([expect.stringContaining("WAITING-WORK")]),
    { timeout: 30_000 });
  expect(t.other.commands.findLast(row => row.method === "spawn")?.params).toMatchObject(runs);
  expect(await t.prompted()).toHaveLength(1);
}, 60_000);

it("a short drop after saving a move keeps the old reply until it finishes", async () => {
  const t = await withDisconnectedHost("message", "connected");
  expect(await moves.configure_thread(t)).toMatchObject({ ok: true, resetPending: true });
  t.drop();
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("active");
  expect(t.router.hasPendingRuntimeTransition(t.h.record.id)).toBe(true);
  t.connect();
  await t.h.releasePrompt();
  await t.completed(t.attemptId);
  await vi.waitFor(() => expect(t.posted.join("\n")).toContain("HELD-REPLY"), { timeout: 10_000 });
  expect(t.h.commands.filter(row => row.type === "kill" && row.slot === t.slot)).toEqual([]);
  await t.orch.submitUserMessage(t.message("1537-after-brief-drop", "NEXT-WORK"));
  await t.completed("inbound-1537-after-brief-drop");
  expect(await t.onOther()).toEqual([expect.stringContaining("NEXT-WORK")]);
}, 60_000);

it.each(["offline move", "connected move then reset"] as const)(
  "settles a held opening correctly on %s", async operation => {
    const t = await withDisconnectedHost("message", "restart", true);
    t.connect();
    await vi.waitFor(() => expect(t.orch.remoteAdoptionFinishers.has(t.attemptId)).toBe(true), { timeout: 10_000 });
    const pending = t.orch.channelQueues.get(THREAD);
    expect(pending).toBeDefined();
    const heard = vi.spyOn(t.orch, "hearStreamText");
    t.h.deliverPromptText(t.slot, "HELD-OPENING");
    await vi.waitFor(() => expect(heard).toHaveBeenCalledWith(t.attemptId,
      expect.objectContaining({ text: "HELD-OPENING" })), { timeout: 5_000 });
    expect(t.posted.join("\n")).not.toContain("HELD-OPENING");

    if (operation === "offline move") {
      t.drop();
      expect(await moves.configure_thread(t)).toMatchObject({ ok: true, sessionReset: true });
    } else {
      expect(await moves.configure_thread(t)).toMatchObject({ ok: true, resetPending: true });
      const reply = async () => {};
      vi.spyOn(t.orch, "recordFromInteraction").mockImplementation(() => t.record());
      await t.orch.cmdReset({ deferred: true, replied: false, ephemeral: true,
        flags: MessageFlags.Ephemeral, editReply: reply, followUp: reply });
    }
    await pending;
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("cancelled");
    const held = t.posted.filter(line => line.includes("HELD-OPENING"));
    expect(held).toHaveLength(operation === "offline move" ? 0 : 1);
  }, 60_000);


it("agent status and the settings card say how to repeat a waiting move and what it gives up", async () => {
  const t = await withDisconnectedHost("message", "connected");
  expect(await moves.configure_thread(t)).toMatchObject({ ok: true, resetPending: true });
  t.drop();
  const editReply = vi.fn(async (_reply: unknown) => {});
  vi.spyOn(t.orch, "tryScopedConfigField").mockResolvedValue(false);
  vi.spyOn(t.orch, "channelRefFromInteraction").mockReturnValue(channel);
  await t.orch.cmdAgent({ deferred: true, replied: false, ephemeral: true, editReply,
    options: { getString: () => null }, user: { id: actor.id } });
  const hint = "`fixture` is offline, so the move to `other` is waiting for the reply still running there. To move now and give up that reply, choose `codex@other` again.";
  expect(editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining(hint) }));
  await t.orch.configUi.ui.openConfigEditorCard({ ...channel, parentId: "222222222222222222" }, actor.id);
  expect(t.editorPanel.footer).toContain(hint);
  expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("active");
}, 60_000);


it.each(["Interrupt", "Cancel", "queue mode off"] as const)(
  "runs the next reply on a new slot in the same session after stopping an adopted turn with %s", async action => {
    const slowExit = fileURLToPath(new URL("./fixtures/slow-exit-acp-agent.mjs", import.meta.url));
    const t = await withDisconnectedHost("message", "restart", false, slowExit);
    t.connect();
    await vi.waitFor(() => expect(t.orch.remoteAdoptionFinishers.has(t.attemptId)).toBe(true), { timeout: 10_000 });
    expect(t.router.getRuntime(t.h.record.id)?.getSlot()).toBe(t.slot);
    // Let the cancel reach the child while the stop is still checking slot health.
    const slots = t.h.slots;
    const writeInput = slots.writeInput.bind(slots);
    let cancelWritten!: () => void;
    const written = new Promise<void>(resolve => { cancelWritten = resolve; });
    cleanups.push(cancelWritten);
    vi.spyOn(slots, "writeInput").mockImplementation(async (slot, data) => {
      const sent = await writeInput(slot, data);
      if (slot === t.slot && data.includes('"session/cancel"')) cancelWritten();
      return sent;
    });
    const listSlots = slots.listSlots.bind(slots);
    vi.spyOn(slots, "listSlots").mockImplementation(async params => {
      if (t.h.store.turnAttempts.get(t.attemptId)?.state === "cancelled") await written;
      return listSlots(params);
    });

    const next = t.message("after-adopted-stop", "REPLACEMENT-WORK");
    let reply: Promise<unknown>;
    if (action === "Interrupt") {
      t.orch.setMessagesWhileBusy(channel, "queue");
      await t.orch.submitUserMessage(next);
      const batch = t.h.store.getParkedByChannel("discord", THREAD)!;
      const button = queuedBatchActions(batch)[0]![0]!;
      expect(t.posted.join("\n")).toContain(button.customId);
      reply = t.orch.handleQueuedBatchComponent({ customId: button.customId, messageId: batch.noticeMessageId,
        interactionId: "interrupt-adopted", channel, userId: actor.id, userName: actor.name,
        replyEphemeral: async () => {} });
    } else {
      t.orch.setMessagesWhileBusy(channel, "interrupt");
      if (action === "Cancel") await t.orch.cancelChannel(channel);
      reply = t.orch.submitUserMessage(next);
    }
    void reply.catch(() => {});
    await vi.waitFor(() => expect(t.h.commands.some(cmd => cmd.type === "kill" && cmd.slot === t.slot)).toBe(true));
    const arms = () => t.h.commands.filter(cmd => cmd.action === "armRung1Recovery");
    await vi.waitFor(() => expect(arms()).toHaveLength(2), { timeout: 10_000 });
    expect(arms()[1].payload.slot).not.toBe(t.slot);
    await t.h.releasePrompt();
    await reply;
    await vi.waitFor(() => expect(t.posted.filter(post => post.includes("HELD-REPLY"))).toHaveLength(1), { timeout: 5_000 });
    const prompts = await t.prompted();
    expect(prompts.map(row => row.params.sessionId)).toEqual([SAVED_SESSION, SAVED_SESSION]);
    expect(prompts[1].pid).not.toBe(prompts[0].pid);
    expect(JSON.stringify(prompts[1].params.prompt)).toContain("REPLACEMENT-WORK");
    expect(t.h.store.turnAttempts.get(t.attemptId)?.state).toBe("cancelled");
  }, 30_000);
