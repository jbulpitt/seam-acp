// A restarted controller has nothing attached to the slots its predecessor left.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { MessageFlags } from "discord.js";
import { pino } from "pino";
import { CONFIG_SET_FIELD_NAMES, type ConfigSetRequest } from "../packages/core/src/core/config-apply-plan.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import type { SessionRouter } from "../packages/core/src/core/session-router.js";
import { attachCompactedSession } from "../packages/core/src/core/session-actions.js";
import { snapshotFromDescribe } from "../packages/core/src/platforms/discord/config-editor.js";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

const executables = await prepareSessionExecutables();
afterAll(() => executables.close());
const THREAD = "111111111111111111";
const REPLACEMENT = "seeded-conversation";

/** The claim a dispatcher holds on a running turn. */
function ownTurn(h: Awaited<ReturnType<typeof savedSessionHost>>, router: SessionRouter) {
  const now = router.describeConfig(h.store.get(h.record.id)!);
  h.store.turnAttempts.registerOwner("previous-controller");
  const attempt = h.store.turnAttempts.claim({ id: "owned-turn", target: THREAD, targetPlatform: "discord",
    prompt: "held synthetic reply", session: "live", kind: "parked" },
  executionIdentity({ agent: now.agent.value, location: now.location.value, model: now.model.value,
    effort: now.effort.value, cwd: now.cwd.value, config: h.store.get(h.record.id)!.configJson }),
  "previous-controller");
  h.store.turnAttempts.bind(attempt, SAVED_SESSION);
  h.store.turnAttempts.startPrompt(attempt);
  return { attempt, callbacks: {
    onRemoteRecovery: (binding: any) => {
      h.store.turnAttempts.recordRemoteRecovery(attempt, { ...binding, location: "fixture" });
    },
    onRemoteRecoveryReleased: (binding: any) => {
      h.store.turnAttempts.releaseRemoteRecovery(attempt, { ...binding, location: "fixture" });
    },
  } };
}

/** A thread whose agent is running, then a new controller with nothing attached to it.
 * `replacement` also leaves an agent running on the conversation about to replace it. */
async function restarted(options: { busy?: boolean; offline?: boolean; replacement?: boolean;
  metaEffort?: boolean; fastMode?: boolean; config?: (root: string, router: SessionRouter) => Record<string, unknown>;
  /** The running turn belongs to an attempt, so the next controller's recovery attaches it. */
  owned?: boolean; agentId?: "codex" | "copilot"; models?: string[] } = {}) {
  const h = await savedSessionHost({ ...executables, threadRef: THREAD, promptGate: true,
    metaEffort: options.metaEffort, agentId: options.agentId, models: options.models, fastMode: options.fastMode });
  const previous = h.makeRouter();
  const runtime = await previous.getOrStartRuntime(h.store.get(h.record.id)!);
  const slot = runtime.getSlot()!;
  let original: Promise<unknown> | undefined;
  const owner = options.owned ? ownTurn(h, previous) : undefined;
  if (options.busy) {
    original = runtime.prompt("held synthetic reply", [], owner?.callbacks);
    void original.catch(() => {});
    await vi.waitFor(async () => expect((await h.requests()).some(row => row.method === "session/prompt")).toBe(true));
  }
  let replacement = 0;
  if (options.replacement) {
    const move = (acpSessionId: string) => h.store.upsert({ ...h.store.get(h.record.id)!, acpSessionId },
      { source: "fixture", cause: "seed the replacement conversation" });
    const seeder = h.makeRouter();
    move(REPLACEMENT);
    replacement = (await seeder.getOrStartRuntime(h.store.get(h.record.id)!)).getSlot()!;
    await seeder.disposeAll();
    move(SAVED_SESSION);
    expect(replacement).not.toBe(slot);
  }
  await previous.disposeAll();
  if (owner) {
    expect(h.store.turnAttempts.suspend(owner.attempt.id, "previous-controller")).toBe(true);
    expect(h.store.turnAttempts.get(owner.attempt.id)?.remoteRecovery).toMatchObject({ slot });
  }
  h.reconnectController(true);
  const router = h.makeRouter();
  const orch = h.makeOrchestrator(router, {}, options.config?.(h.root, router)) as any;
  orch.config.threadPresets.set(THREAD, { location: "fixture" });
  orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
    connectedIds: () => new Set(options.offline ? [] : ["fixture"]) });
  const alive = async (of = slot) => (await h.slots.listSlots()).health.some(row => row.slot === of && row.alive);
  const kills = (of = slot) => h.commands.filter(row => row.type === "kill" && row.slot === of).length;
  const command = async (name: "cmdAbort" | "cmdReset") => {
    const replies: string[] = [];
    vi.spyOn(orch, "recordFromInteraction").mockImplementation(() => h.store.get(h.record.id));
    await orch[name]({ deferred: true, replied: false, ephemeral: true,
      editReply: async (reply: { content: string }) => { replies.push(reply.content); },
      followUp: async (reply: { content: string }) => { replies.push(reply.content); }, flags: MessageFlags.Ephemeral });
    return replies.join("\n");
  };
  const close = async () => {
    await h.releasePrompt();
    await router.disposeAll();
    await h.close();
    await original?.catch(() => {});
    vi.restoreAllMocks();
  };
  expect(await alive()).toBe(true);
  if (options.replacement) expect(await alive(replacement)).toBe(true);
  return { h, router, orch, slot, replacement, alive, kills, command, close };
}

it("a reset stops the thread's slot that nothing is attached to", async () => {
  const f = await restarted();
  try {
    await f.orch.resetChannel({ platform: "discord", id: THREAD });
    expect(await f.alive()).toBe(false);
    expect(f.h.store.get(f.h.record.id)?.acpSessionId).toBe("");
  } finally { await f.close(); }
}, 35_000);

it("a change that keeps the conversation stops an idle one too", async () => {
  const f = await restarted();
  try {
    await f.router.invalidate(f.h.record.id, { clearAcpSession: false });
    expect(await f.alive()).toBe(false);
    expect(f.h.store.get(f.h.record.id)?.acpSessionId).toBe(SAVED_SESSION);
  } finally { await f.close(); }
}, 35_000);

it("attaching a compacted conversation stops the slot on the one it replaces", async () => {
  const f = await restarted();
  try {
    const outcome = await attachCompactedSession({ store: f.h.store, router: f.router, logger: pino({ level: "silent" }) }, {
      record: f.h.store.get(f.h.record.id)!, sourceId: SAVED_SESSION, newId: "compacted-conversation",
      observedAtStart: SAVED_SESSION, intent: "attach",
    });
    expect(outcome.attached).toBe(true);
    expect(await f.alive()).toBe(false);
    expect(f.h.store.get(f.h.record.id)?.acpSessionId).toBe("compacted-conversation");
  } finally { await f.close(); }
}, 35_000);

/** The old conversation's agent is gone, the new one's is left alone, and the thread loads the new one. */
async function replaced(f: Awaited<ReturnType<typeof restarted>>) {
  expect(f.h.store.get(f.h.record.id)?.acpSessionId).toBe(REPLACEMENT);
  expect(f.kills(f.replacement)).toBe(0);
  expect(await f.alive(f.replacement)).toBe(true);
  expect(await f.alive()).toBe(false);
  const next = await f.router.getOrStartRuntime(f.h.store.get(f.h.record.id)!);
  expect(next.getSessionInfo()?.sessionId).toBe(REPLACEMENT);
  expect(next.getSlot()).not.toBe(f.slot);
}

it("adopting a migrated conversation stops the agent left on the old one", async () => {
  const presets = (root: string) => path.join(root, "presets.json");
  // The identity a migration saves needs an effort the model has.
  const f = await restarted({ replacement: true, metaEffort: true, config: root => {
    writeFileSync(presets(root), JSON.stringify({ channels: {}, threads: { [THREAD]: { location: "fixture" } } }));
    return { CHANNEL_PRESETS_FILE: presets(root) };
  } });
  try {
    await f.orch.getRuntimeTransition().adoptMigratedSession(f.h.store.get(f.h.record.id)!,
      { agent: "codex", model: "default", effort: "low", acpSessionId: REPLACEMENT }, { id: "user", name: "User" });
    await replaced(f);
  } finally { await f.close(); }
}, 35_000);

it("automatic compaction stops the agent left on the conversation it replaces", async () => {
  const f = await restarted({ replacement: true });
  try {
    // Reading the transcript, summarizing it and seeding the new conversation all call a model.
    vi.spyOn(f.orch, "sessionManagerFor").mockReturnValue({ getTranscript: async () => "synthetic" });
    vi.spyOn(f.orch, "compactionModelFor").mockReturnValue("default");
    vi.spyOn(f.orch, "buildDefaultCompactionSeed")
      .mockResolvedValue({ seed: "synthetic summary", keptTurns: 1, summarizedTurns: 0, pinnedCount: 0 });
    const seed = vi.spyOn(f.orch, "seedNewSession").mockResolvedValue(REPLACEMENT);
    await f.orch.runAgyAutoCompact(f.h.store.get(f.h.record.id)!, { platform: "discord", id: THREAD },
      { setState: () => {}, setAction: () => {} }, async () => {}, 1000);
    expect(seed).toHaveBeenCalledTimes(1);
    await replaced(f);
  } finally { await f.close(); }
}, 35_000);

it("a message arriving while the slot is stopping does not re-attach it", async () => {
  const f = await restarted();
  try {
    const stopping = f.router.invalidate(f.h.record.id, { clearAcpSession: false });
    const next = await f.router.getOrStartRuntime(f.h.store.get(f.h.record.id)!);
    await stopping;
    expect(next.getSlot()).not.toBe(f.slot);
    expect(await f.alive()).toBe(false);
  } finally { await f.close(); }
}, 35_000);

it("a message arriving while a running turn is being attached gets that turn's process", async () => {
  const f = await restarted({ busy: true });
  try {
    const changing = f.router.invalidate(f.h.record.id, { clearAcpSession: false });
    const next = await f.router.getOrStartRuntime(f.h.store.get(f.h.record.id)!);
    await changing;
    expect(next.getSlot()).toBe(f.slot);
    expect(next.busy).toBe(true);
    expect(f.kills()).toBe(0);
  } finally { await f.close(); }
}, 35_000);

it("a second caller does not apply a change over the turn the first one attached", async () => {
  const f = await restarted({ busy: true });
  try {
    const apply = vi.fn(async () => {});
    f.router.queueRuntimeTransition(f.h.record.id, apply, { reload: true });
    await Promise.all([1, 2].map(() => f.router.applyPendingRuntimeTransition(f.h.record.id)));
    expect(apply).not.toHaveBeenCalled();
    expect(f.kills()).toBe(0);
  } finally { await f.close(); }
}, 35_000);

it("a change replaced while the hosts are being asked does not run", async () => {
  const f = await restarted();
  try {
    const older = vi.fn(async () => {});
    const newer = vi.fn(async () => {});
    f.router.queueRuntimeTransition(f.h.record.id, older);
    const applying = f.router.applyPendingRuntimeTransition(f.h.record.id);
    f.router.queueRuntimeTransition(f.h.record.id, newer, { replacePending: true });
    await applying;
    expect(older).not.toHaveBeenCalled();
    expect(newer).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
}, 35_000);

it("leaves a running turn alone and replaces its process once the turn ends", async () => {
  const f = await restarted({ busy: true });
  try {
    await f.router.invalidate(f.h.record.id, { clearAcpSession: false });
    expect(f.kills()).toBe(0);
    expect(await f.alive()).toBe(true);
    const running = f.router.getRuntime(f.h.record.id)!;
    expect(running.busy).toBe(true);
    await f.h.releasePrompt();
    await vi.waitFor(() => expect(running.busy).toBe(false), { timeout: 10_000 });
    const next = await f.router.getOrStartRuntime(f.h.store.get(f.h.record.id)!);
    expect(next.getSlot()).not.toBe(f.slot);
    expect(await f.alive()).toBe(false);
  } finally { await f.close(); }
}, 35_000);

it("holds a saved change until the running turn ends", async () => {
  const f = await restarted({ busy: true });
  try {
    const apply = vi.fn(async () => {});
    await f.router.transitionWhenIdle(f.h.record.id, apply);
    expect(apply).not.toHaveBeenCalled();
    expect(f.router.hasPendingRuntimeTransition(f.h.record.id)).toBe(true);
    const running = f.router.getRuntime(f.h.record.id)!;
    await f.h.releasePrompt();
    await vi.waitFor(() => expect(running.busy).toBe(false), { timeout: 10_000 });
    await f.router.getOrStartRuntime(f.h.store.get(f.h.record.id)!);
    expect(apply).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
}, 35_000);

/** The turn is still running on its own process, which is replaced once it ends. */
async function keptThenReplaced(f: Awaited<ReturnType<typeof restarted>>) {
  expect(f.kills()).toBe(0);
  const running = f.router.getRuntime(f.h.record.id)!;
  expect(running.getSlot()).toBe(f.slot);
  expect(running.busy).toBe(true);
  await f.h.releasePrompt();
  await vi.waitFor(() => expect(running.busy).toBe(false), { timeout: 10_000 });
  const next = await f.router.getOrStartRuntime(f.h.store.get(f.h.record.id)!);
  expect(next.getSlot()).not.toBe(f.slot);
  expect(await f.alive()).toBe(false);
}

it("a second change made while the first attaches a running turn does not end it", async () => {
  const f = await restarted({ busy: true });
  try {
    await Promise.all([1, 2].map(() => f.router.invalidate(f.h.record.id, { clearAcpSession: false })));
    await keptThenReplaced(f);
  } finally { await f.close(); }
}, 35_000);

it("a message's saved change waits for another change to attach the running turn", async () => {
  const f = await restarted({ busy: true });
  try {
    // The second listing answers late, so the first caller resumes while the change still holds.
    const send = f.h.mux.sendCmd.bind(f.h.mux);
    let listings = 0;
    vi.spyOn(f.h.mux, "sendCmd").mockImplementation(async (action, payload) => {
      const late = action === "listSlots" && ++listings === 2;
      const reply = await send(action, payload);
      if (late) await new Promise(resolve => setTimeout(resolve, 200));
      return reply;
    });
    const apply = vi.fn(async () => { await f.router.invalidate(f.h.record.id, { clearAcpSession: false }); });
    f.router.queueRuntimeTransition(f.h.record.id, apply);
    const message = f.router.getOrStartRuntime(f.h.store.get(f.h.record.id)!);
    const change = f.router.invalidate(f.h.record.id, { clearAcpSession: false });
    expect((await message).getSlot()).toBe(f.slot);
    await change;
    expect(apply).not.toHaveBeenCalled();
    await keptThenReplaced(f);
    expect(apply).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
}, 35_000);

it("a message sent during a force-cancel does not attach to the agent being stopped", async () => {
  const f = await restarted();
  try {
    const lookup = f.orch.unattachedSlots.bind(f.orch);
    let message: ReturnType<typeof f.router.getOrStartRuntime> | undefined;
    vi.spyOn(f.orch, "unattachedSlots").mockImplementation(async (...args: unknown[]) => {
      message ??= f.router.getOrStartRuntime(f.h.store.get(f.h.record.id)!);
      return lookup(...args);
    });
    await f.command("cmdAbort");
    expect((await message!).getSlot()).not.toBe(f.slot);
    expect(await f.alive()).toBe(false);
  } finally { await f.close(); }
}, 35_000);

it("a reset stops it even mid-turn", async () => {
  const f = await restarted({ busy: true });
  try {
    await f.orch.resetChannel({ platform: "discord", id: THREAD });
    expect(await f.alive()).toBe(false);
  } finally { await f.close(); }
}, 35_000);

it("/seam abort stops it and says so", async () => {
  const f = await restarted({ busy: true });
  try {
    expect(await f.command("cmdAbort")).toContain("Stopped this thread's agent on `fixture`");
    expect(await f.alive()).toBe(false);
    expect(f.h.store.get(f.h.record.id)?.acpSessionId).toBe(SAVED_SESSION);
  } finally { await f.close(); }
}, 35_000);

it("says the host is unreachable instead of claiming the agent stopped", async () => {
  const f = await restarted({ offline: true });
  try {
    expect(await f.command("cmdAbort")).toContain("Couldn't reach `fixture`");
    expect(await f.command("cmdReset")).toContain("`fixture` isn't connected");
    expect(await f.alive()).toBe(true);
    expect(f.h.store.get(f.h.record.id)?.acpSessionId).toBe("");
  } finally { await f.close(); }
}, 35_000);

it.each([
  { name: "another thread's", threadId: "222222222222222222", acpSessionId: SAVED_SESSION },
  { name: "a different conversation's", threadId: THREAD, acpSessionId: "another-conversation" },
])("leaves $name slot running", async ({ threadId, acpSessionId }) => {
  const f = await restarted();
  try {
    const sendCmd = f.h.mux.sendCmd.bind(f.h.mux);
    vi.spyOn(f.h.mux, "sendCmd").mockImplementation(async (action, payload) => {
      const reply = await sendCmd(action, payload) as any;
      if (action === "listSlots") for (const row of reply.health) {
        if (row.session) row.session = { ...row.session, threadId, acpSessionId };
      }
      return reply;
    });
    await f.orch.resetChannel({ platform: "discord", id: THREAD });
    expect(f.kills()).toBe(0);
    expect(await f.alive()).toBe(true);
  } finally { await f.close(); }
}, 35_000);

it("one slot that cannot be re-attached does not end the sweep", async () => {
  const f = await restarted();
  try {
    const rows = [{ slot: 1, alive: true }, { slot: 2, alive: true }];
    f.orch.setBridgeHub({ muxFor: () => ({ sendCmd: async () => ({ health: rows }), isBound: () => false }) });
    vi.spyOn(f.router, "retainedSlotSession").mockReturnValue(f.h.store.get(f.h.record.id));
    const rebind = vi.spyOn(f.router, "rebindRetainedSlot")
      .mockImplementationOnce(() => { throw new Error("fixture attach failure"); })
      .mockImplementation(() => undefined);
    vi.useFakeTimers();
    f.orch.sweepUnownedSlots("fixture");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(rebind).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); await f.close(); }
}, 35_000);

/** `/seam config set` with one value, as the slash command applies it. */
async function configSet(f: Awaited<ReturnType<typeof restarted>>, values: Partial<ConfigSetRequest["values"]>) {
  const request = { json: null, rebuild: false,
    values: { ...Object.fromEntries(CONFIG_SET_FIELD_NAMES.map(key => [key, null])), ...values },
    supplied: CONFIG_SET_FIELD_NAMES.filter(key => values[key] != null) } as ConfigSetRequest;
  const channel = { platform: "discord", id: THREAD };
  const plan = f.orch.getConfigApplyPlan();
  const record = f.h.store.get(f.h.record.id)!;
  const prepared = await plan.prepareConfigSet(record, channel, request);
  if (!prepared.ok) throw new Error(prepared.message);
  return plan.applyPreparedConfigSet(record, channel, request, prepared.prepared,
    { id: "fixture-user", name: "Fixture" }, { retireRuntime: true, applyName: false });
}

/** The restarted controller's recovery attaches the turn once nothing holds the thread. */
function recovery(f: Awaited<ReturnType<typeof restarted>>) {
  let attached: Promise<any> | undefined;
  return () => attached ??= (async () => {
    for (let held; (held = f.router.retired(f.h.record.id));) await held;
    const row = (await f.h.slots.listSlots()).health.find(slot => slot.slot === f.slot)!;
    for (let held; (held = f.router.retired(f.h.record.id));) await held;
    return f.router.rebindRetainedSlot(f.h.store.get(f.h.record.id)!, row, "fixture")!;
  })();
}

/** The turn ends, then the next prompt's process is started. Returns what it was started with. */
async function nextStart(f: Awaited<ReturnType<typeof restarted>>, running: any) {
  await f.h.releasePrompt();
  await vi.waitFor(() => expect(running.busy).toBe(false), { timeout: 10_000 });
  const next = await f.router.getOrStartRuntime(f.h.store.get(f.h.record.id)!);
  expect(next.getSlot()).not.toBe(f.slot);
  return { next, spawn: f.h.commands.find(row => row.method === "spawn" && row.params.slot === next.getSlot()).params };
}

const presets = (root: string) => {
  const file = path.join(root, "presets.json");
  writeFileSync(file, JSON.stringify({ channels: {}, threads: { [THREAD]: { location: "fixture" } } }));
  return { CHANNEL_PRESETS_FILE: file };
};

// Copilot's model and Claude-style effort need a reload; a Codex model needs a fresh conversation.
it.each([
  { name: "a model", agentId: "copilot" as const, changes: [{ model: "new" }], wanted: { model: "new" } },
  { name: "an effort", agentId: "copilot" as const, changes: [{ effort: "high" }], wanted: { effort: "high" } },
  { name: "a model, then an effort", agentId: "copilot" as const,
    changes: [{ model: "new" }, { effort: "high" }], wanted: { model: "new", effort: "high" } },
  { name: "a Codex model", agentId: "codex" as const, changes: [{ model: "new" }], wanted: { model: "new" } },
])("$name saved before a running turn is re-attached applies to the next prompt", async ({ agentId, changes, wanted }) => {
  const f = await restarted({ busy: true, owned: true, agentId, models: ["new"],
    metaEffort: agentId === "copilot", config: presets });
  try {
    const recover = recovery(f);
    // Recovery landing while a change asks about the slot is the order that lost the change.
    const retire = f.orch.retireUnattachedSlots.bind(f.orch);
    vi.spyOn(f.orch, "retireUnattachedSlots").mockImplementation((...args: any[]) => {
      void recover();
      return retire(...args);
    });
    for (const change of changes) expect(await configSet(f, change)).toMatchObject({ ok: true, pending: true });
    const running = await recover();
    expect(f.kills()).toBe(0);
    expect(running.getSlot()).toBe(f.slot);
    expect(running.busy).toBe(true);
    const { next, spawn } = await nextStart(f, running);
    expect(spawn).toMatchObject(wanted);
    if (agentId === "codex") expect(next.getSessionInfo()?.sessionId).not.toBe(SAVED_SESSION);
    else expect(next.getSessionInfo()?.sessionId).toBe(SAVED_SESSION);
  } finally { await f.close(); }
}, 35_000);

it("a change waiting for the re-attach does not hide what the running process started with", async () => {
  const f = await restarted({ busy: true, owned: true, agentId: "copilot", models: ["new"], metaEffort: true });
  try {
    // Saved before the restart, and never applied.
    f.h.store.upsert({ ...f.h.store.get(f.h.record.id)!, configJson: JSON.stringify({ model: "new" }) });
    const later = vi.fn(async () => {});
    await f.router.transitionWhenIdle(f.h.record.id, later);
    const running = await recovery(f)();
    const { spawn } = await nextStart(f, running);
    expect(later).toHaveBeenCalled();
    expect(spawn.model).toBe("new");
  } finally { await f.close(); }
}, 35_000);

it("a card Fast change before a running reply is re-attached waits for that reply (#1516)", async () => {
  const f = await restarted({ busy: true, owned: true, agentId: "copilot", fastMode: true,
    // The card saves Fast only in the thread preset, so the router must see the reload.
    config: (root, router) => ({ ...presets(root), threadPresets: (router as any).threadPresets }) });
  try {
    const d = f.router.describeConfig(f.h.store.get(f.h.record.id)!);
    const saved = await f.orch.getConfigApplyPlan().saveEditor({ id: "card", threadId: THREAD,
      userId: "fixture-user", createdAt: Date.now(), updatedAt: Date.now(), warnings: [],
      overlay: { fastMode: true },
      snapshot: snapshotFromDescribe(d, { location: d.location.value, agent: d.agent.value,
        model: d.model.value, effort: d.effort.value, cwd: d.cwd.value, permission: d.permission.value,
        detached: false, fastMode: false, statusCardStyle: "full", simpleCardGif: false, role: null,
        disableThreadPrefix: false }) }, { id: "fixture-user", name: "Fixture" }, () => true);
    expect(saved).toMatchObject({ ok: true, selectionPending: true });
    expect(f.kills()).toBe(0);
    expect(f.h.store.get(f.h.record.id)!.acpSessionId).toBe(SAVED_SESSION);
    const running = await recovery(f)();
    expect(running.getSlot()).toBe(f.slot);
    expect(running.busy).toBe(true);
    const { next } = await nextStart(f, running);
    expect(next.getSessionInfo()?.sessionId).not.toBe(SAVED_SESSION);
    expect(f.router.describeConfig(f.h.store.get(f.h.record.id)!).fastMode.value).toBe(true);
  } finally { await f.close(); }
}, 35_000);
