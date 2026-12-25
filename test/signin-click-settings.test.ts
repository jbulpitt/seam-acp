// A setting saved while a turn waits for sign-in, then the sign-in click. Real
// router, sessiond and adapter-child; the provider is a fixture.
import { promises as fs } from "node:fs";
import path from "node:path";
import { pino } from "pino";
import { describe, expect, it, vi } from "vitest";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { ScheduledPromptManager } from "../packages/core/src/core/scheduled-prompts/manager.js";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";

const WAKE_ID = "44444444-4444-4444-8444-444444444444";
// A click right after a restart, and one after the boot sweep has reattached the kept process.
// "rolled": the bridge restarted too, as in a release, and reports what its kept processes retain.
const RESTARTS = ["restarted", "swept", "rolled", "rolled-swept"] as const;

async function parkThenSave(source: "message" | "wake" | "schedule" | "handoff",
  saved: "nothing" | "folder" | "model" | "effort" | "agent" | "newSessionModel",
  apply = saved !== "agent", restart?: typeof RESTARTS[number], broken?: "load" | "host", keptLink = false, toolRan = false, autoResume = false) {
  const h = await savedSessionHost({ authFailure: true, metaEffort: true, otherAgent: true, models: ["newer"],
    promptGate: true, authToolFirst: toolRan });
  // Released up front: the fixture answers any prompt it is sent after sign-in.
  await h.releasePrompt();
  const cards: string[] = [];
  // The fixture gives a codex model change a new session; on claude it keeps the conversation.
  if (saved === "model" && !apply && !restart) throw new Error("model cases apply");
  if (saved === "model") h.store.upsert({ ...h.record, agentId: "claude" });
  // As the real hub: a bridge with no socket is not ready.
  let away = false;
  const readyListeners = new Set<(id: string) => void>();
  const hostAway = () => { h.disconnectBridge(); away = true; };
  const hostBack = (reconnect = true) => {
    away = false;
    if (reconnect) h.reconnectController();
    for (const listener of [...readyListeners]) listener("fixture");
  };
  const boot = () => {
  const router = h.makeRouter();
  const orch = h.makeOrchestrator(router, {
    sendChoiceCard: async (channel: unknown, card: { panel: unknown }) => {
      cards.push(JSON.stringify(card.panel));
      return { channel, id: `card-${cards.length}` };
    },
    editChoiceCard: async () => {},
  });
  const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
    dataDir: h.root, logger: pino({ level: "silent" }), pollMs: 1_000_000 });
  orch.setDispatchWatcher(watcher);
  orch.setBridgeHub({ isBridgeReady: () => !away, muxFor: () => h.mux, markSessionBridge: () => {},
    onBridgeReady: (listener: (id: string) => void) => { readyListeners.add(listener); return () => readyListeners.delete(listener); } } as any);
  (orch as any).config.bridgePresets = new Map([["fixture", {}]]);
  (orch as any).config.SEAM_TURN_RESUME_ENABLED = autoResume;
  return { router, orch, watcher };
  };
  let { router, orch, watcher } = boot();
  const sweep = async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    orch.sweepUnownedSlots("fixture");
    await vi.advanceTimersByTimeAsync(90_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(router.hasRuntime(h.record.id)).toBe(true), { timeout: 10_000 });
  };
  if (keptLink) {
    // The bridge does not answer the disarm, so the park keeps the attempt's link to its process.
    const sendCmd = h.mux.sendCmd.bind(h.mux);
    vi.spyOn(h.mux, "sendCmd").mockImplementation(async (action, payload, timeout) =>
      action === "disarmRung1Recovery" ? { disarmed: false } : sendCmd(action, payload, timeout));
  }
  await watcher.start();
  if (source === "schedule") {
    const now = new Date().toISOString();
    h.store.upsertScheduled({ id: "signin-schedule", platform: "discord", channelRef: h.record.channelRef,
      parentRef: null, name: "fixture", promptText: "ORIGINAL-SIGNIN", cron: "0 * * * *", timezone: "UTC",
      model: null, cwd: null, targetChannel: null, outputType: "messages", sessionMode: "live", enabled: true,
      catchupSeconds: 0, legacyAttachmentCount: 0, createdBy: "fixture-user", createdUtc: now, updatedUtc: now,
      lastRunUtc: null, lastStatus: null, nextRunUtc: null });
    await orch.runScheduledPrompt("signin-schedule").catch(() => {});
  } else if (source === "message") {
    await (orch as any).handleIncomingMessage({ messageId: "signin-message",
      channel: { platform: "discord", id: h.record.channelRef },
      authorId: "fixture-user", authorIsBot: false, text: "ORIGINAL-SIGNIN" }).catch(() => {});
  } else {
    // The handoff tool records this row, and a report is only routed for a recorded dispatch.
    if (source === "handoff") h.store.recordDelegation({ id: WAKE_ID, kind: "handoff",
      sourceRef: "caller-thread", targetRef: h.record.channelRef });
    await enqueueDispatchSpec(h.root, { id: WAKE_ID, target: h.record.channelRef, session: "live", location: "fixture",
      prompt: "ORIGINAL-SIGNIN", createdUtc: new Date().toISOString(),
      ...(source === "handoff" ? { kind: "handoff", returnTo: "caller-thread" } : { kind: "wake", reportBack: false }) },
    h.store.turnAttempts);
    await watcher.tick();
  }
  await watcher.drain();
  const id = source === "wake" || source === "handoff" ? WAKE_ID : h.store.turnAttempts.list("suspended")[0]!.id;
  expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", acpSessionId: SAVED_SESSION,
    stalledReason: expect.stringMatching(/^reauth-waiting:/) });
  expect(!!h.store.turnAttempts.get(id)!.remoteRecovery).toBe(keptLink);
  if (keptLink) vi.mocked(h.mux.sendCmd).mockRestore();

  const moved = path.join(h.root, "moved");
  await fs.mkdir(moved);
  const record = h.store.get(h.record.id)!;
  const before = router.describeConfig(record);
  if (saved === "folder") h.store.upsert({ ...record, repoPath: moved });
  else if (saved === "nothing") {}
  else if (saved === "agent") h.store.upsert({ ...record, agentId: "claude" });
  else h.store.upsert({ ...record, configJson: h.store.writeConfig({ ...h.store.readConfig(record),
    ...(saved === "effort" ? { reasoningEffort: "high" } : { model: "newer" }) }) });
  // Not applying leaves the change saved only, as after a restart.
  if (apply) await router.applySavedRuntimeSelection(h.store.get(record.id)!, before, true);
  // So that the process kept across the restart is one with the saved settings.
  if (apply && restart) await router.getOrStartRuntime(h.store.get(record.id)!);
  // As a release does: the agent process stays, the change queued for it is dropped.
  let scheduler: ScheduledPromptManager | undefined;
  const reboot = async (opts: { rolled?: boolean; away?: boolean } = {}) => {
    // Its listeners stay on the shared store, but an exited process posts nothing.
    (orch as any).adapter.sendMessage = async (channel: unknown) => ({ channel, id: "exited-boot" });
    watcher.stop();
    scheduler?.stop();
    readyListeners.clear();
    await router.disposeAll();
    h.reconnectController(true);
    away = false;
    if (opts.rolled) await h.restartBridge();
    if (opts.away) hostAway();
    // Every boot is this process, so record the earlier ones as exited.
    const db = (h.store as unknown as { db: import("better-sqlite3").Database }).db;
    for (const row of db.prepare("SELECT id, process_json FROM turn_attempt_owners").all() as Array<{ id: string; process_json: string }>) {
      db.prepare("UPDATE turn_attempt_owners SET process_json=? WHERE id=?")
        .run(JSON.stringify({ ...JSON.parse(row.process_json), start: "0" }), row.id);
    }
    ({ router, orch, watcher } = boot());
  };
  // In the order index.ts starts them. Boot recovery waits for an absent host, so don't block on it.
  let closed = false;
  const start = async () => {
    const booted = orch;
    const started = watcher.start();
    const scheduled = () => {
      scheduler = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }),
        resolveExecution: row => orch.scheduleExecution(row),
        reconcileOverlap: (pending, next, row) => orch.reconcileScheduledOverlap(pending, next, row),
        onFire: (scheduleId, occurrence) => orch.runScheduledPrompt(scheduleId, occurrence) });
      orch.setScheduledManager(scheduler);
      scheduler.start();
    };
    return { started: started.then(async () => {
      // A replaced boot is a dead process; it must not act when its wait settles late.
      if (closed || orch !== booted) return;
      await booted.reconcileRemoteRecoveries();
      if (source === "schedule") scheduled();
    }) };
  };
  // A restart keeps the agent process and drops the change that was queued for it.
  if (restart) {
    await reboot({ rolled: restart.startsWith("rolled") });
    await watcher.start();
    await orch.reconcileRemoteRecoveries();
    // 90s after the bridge is ready.
    if (restart.endsWith("swept")) await sweep();
  }
  await fs.rm(path.join(h.root, "auth.failure"), { force: true });
  if (broken === "load") await fs.writeFile(path.join(h.root, "load.failure"), "fixture outage");
  if (broken === "host") hostAway();
  const sent = (await h.requests()).length;
  const parkedCards = cards.length;

  const replies: string[] = [];
  const signIn = h.store.listOpenChoiceCards("discord", h.record.channelRef)[0]!;
  // A change that starts a new session has already closed the card.
  if (signIn) await (orch as any).handleChoiceCardInteraction({ kind: "button",
    channel: { platform: "discord", id: h.record.channelRef }, customId: makeChoiceCustomId(signIn.id, 0),
    messageId: "card-1", userId: "fixture-user", userName: "Fixture", deferUpdate: async () => {},
    replyEphemeral: async () => {}, followUpEphemeral: async (text: string) => { replies.push(text); },
    showModal: async () => {} });
  await watcher.tick();
  await watcher.drain();
  await (orch as any).settleTrackedContinuations();

  const rows = (await h.requests()).slice(sent);
  const prompts = rows.filter(row => row.method === "session/prompt" && JSON.stringify(row).includes("ORIGINAL-SIGNIN"));
  return { h, orch, sweep, sent, watcher, id, moved, rows, prompts, replies, newCards: cards.slice(parkedCards),
    hostBack, reboot, start, now: () => ({ orch, router, watcher }),
    attempt: h.store.turnAttempts.get(id)!,
    async close() { closed = true; watcher.stop(); scheduler?.stop(); await h.close(); } };
}

describe("a setting saved while a turn waits for sign-in", () => {
  it.each((["message", "wake", "schedule"] as const).flatMap(source =>
    (["folder", "effort", "model"] as const).map(saved => ({ source, saved }))))(
    "runs the parked $source once with the $saved saved since", async ({ source, saved }) => {
      const t = await parkThenSave(source, saved);
      try {
        expect(t.replies).toEqual([expect.stringMatching(/^Continuing the parked turn\./)]);
        expect(t.attempt).toMatchObject({ state: "completed", acpSessionId: SAVED_SESSION,
          outcome: { status: "completed" } });
        expect(t.prompts).toHaveLength(1);
        expect(t.prompts[0].params.sessionId).toBe(SAVED_SESSION);
        const own = t.rows.filter(row => row.pid === t.prompts[0].pid);
        const loaded = own.find(row => row.method === "session/load")!;
        if (saved === "folder") expect(loaded.params.cwd).toBe(t.moved);
        if (saved === "effort") expect(loaded.params._meta.claudeCode.options.effort).toBe("high");
        if (saved === "model") expect(own.map(row => row.params?.value)).toContain("newer");
        expect(t.newCards).toEqual([]);
      } finally { await t.close(); }
    }, 30_000);

  it.each(RESTARTS.flatMap(restart => (["message", "wake", "schedule"] as const).flatMap(source =>
    (["folder", "effort", "model"] as const).map(saved => ({ source, saved, restart })))))(
    "runs the parked $source once with the $saved saved before a restart ($restart)", async ({ source, saved, restart }) => {
      const t = await parkThenSave(source, saved, false, restart);
      try {
        expect(t.replies).toEqual([expect.stringMatching(/^Continuing the parked turn\./)]);
        expect(t.attempt).toMatchObject({ state: "completed", acpSessionId: SAVED_SESSION,
          outcome: { status: "completed" } });
        expect(t.prompts).toHaveLength(1);
        expect(t.prompts[0].params.sessionId).toBe(SAVED_SESSION);
        // The process that answered was started after the click, with what is saved.
        const own = t.rows.filter(row => row.pid === t.prompts[0].pid);
        const loaded = own.find(row => row.method === "session/load")!;
        if (saved === "folder") expect(loaded.params.cwd).toBe(t.moved);
        if (saved === "effort") expect(loaded.params._meta.claudeCode.options.effort).toBe("high");
        if (saved === "model") expect(own.map(row => row.params?.value)).toContain("newer");
        expect(t.newCards).toEqual([]);
      } finally { await t.close(); }
    }, 30_000);

  it.each(RESTARTS.flatMap(restart => (["message", "wake", "schedule"] as const).map(source => ({ source, restart }))))(
    "cancels the parked $source for a saved model that needs a new conversation ($restart)", async ({ source, restart }) => {
      const t = await parkThenSave(source, "newSessionModel", false, restart);
      try {
        expect(t.replies).toEqual(["Authentication was recorded. The parked turn did not continue: " +
          "the saved settings start a new conversation, so it was cancelled. Send the request again."]);
        expect(t.attempt.state).toBe("cancelled");
        expect(t.prompts).toEqual([]);
        expect(t.h.notices.filter(n => n.text.includes("Cancelled the parked turn"))).toHaveLength(1);
      } finally { await t.close(); }
    }, 30_000);

  it.each(RESTARTS.flatMap(restart => (["message", "wake", "schedule"] as const).map(source => ({ source, restart }))))(
    "says how to run the parked $source when the replacement process can't load ($restart)", async ({ source, restart }) => {
      const t = await parkThenSave(source, "folder", false, restart, "load");
      try {
        expect(t.replies).toEqual([expect.stringMatching(
          /^Authentication was recorded\. The parked turn did not continue: .+\. It is still parked; someone who can change this thread's settings can run it with `\/seam workflows resume:/s)]);
        expect(t.replies[0]).toContain(`/seam workflows resume:${t.id}`);
        expect(t.attempt.state).toBe("suspended");
        expect(t.prompts).toEqual([]);

        await fs.rm(path.join(t.h.root, "load.failure"));
        // Skip the router's 30s pause after a failed start.
        (t.orch as any).router.lastStartFailure.clear();
        // What the command and the card's Resume button run.
        const resumed = await (t.orch as any).performWorkflowAction("resume", t.id, t.h.record.channelRef);
        expect(resumed).toContain("Continuation requested");
        await t.watcher.tick();
        await t.watcher.drain();
        await (t.orch as any).settleTrackedContinuations();
        expect(t.h.store.turnAttempts.get(t.id)).toMatchObject({ state: "completed" });
        const rows = (await t.h.requests()).slice(t.sent);
        const prompt = rows.find(row => row.method === "session/prompt" && JSON.stringify(row).includes("ORIGINAL-SIGNIN"))!;
        expect(rows.find(row => row.pid === prompt.pid && row.method === "session/load")!.params.cwd).toBe(t.moved);
      } finally { await t.close(); }
    }, 60_000);

  // Nothing saved, or saved and applied before the release: the kept process is already right.
  it.each((["nothing", "folder"] as const).flatMap(saved => (["rolled", "rolled-swept"] as const).map(restart => ({ saved, restart }))))(
    "keeps a process that already has the settings ($saved saved, $restart)", async ({ saved, restart }) => {
      const t = await parkThenSave("message", saved, saved === "folder", restart);
      try {
        expect(t.replies).toEqual([expect.stringMatching(/^Continuing the parked turn\./)]);
        expect(t.attempt).toMatchObject({ state: "completed" });
        expect(t.prompts).toHaveLength(1);
        expect(t.rows.filter(row => row.method === "session/load")).toEqual([]);
        if (saved === "folder") expect((await t.h.requests())
          .find(row => row.pid === t.prompts[0].pid && row.method === "session/load")?.params.cwd).toBe(t.moved);
      } finally { await t.close(); }
    }, 30_000);

  // A park that could not release its link hands it back at the click.
  // The boot sweep leaves such a slot alone, so there is no swept variant.
  it.each((["restarted", "rolled"] as const).flatMap(restart => (["message", "wake", "schedule"] as const).map(source => ({ source, restart }))))(
    "runs the parked $source that kept its link with the folder saved before a restart ($restart)", async ({ source, restart }) => {
      const t = await parkThenSave(source, "folder", false, restart, undefined, true);
      try {
        expect(t.replies).toEqual([expect.stringMatching(/^Continuing the parked turn\./)]);
        await vi.waitFor(async () => {
          await t.watcher.tick();
          expect(t.h.store.turnAttempts.get(t.id)).toMatchObject({ state: "completed" });
        }, { timeout: 20_000 });
        const rows = (await t.h.requests()).slice(t.sent);
        const prompts = rows.filter(row => row.method === "session/prompt" && JSON.stringify(row).includes("ORIGINAL-SIGNIN"));
        expect(prompts).toHaveLength(1);
        expect(rows.find(row => row.pid === prompts[0].pid && row.method === "session/load")?.params.cwd).toBe(t.moved);
      } finally { await t.close(); }
    }, 60_000);

  // The click comes before the boot sweep and the host is away, so the old process survives.
  it.each((["reconnected", "restarted", "restarted-swept"] as const).flatMap(back =>
    (["message", "wake", "schedule"] as const).map(source => ({ source, back }))))(
    "resumes the parked $source with the saved folder after the host was unreachable for the click (bridge $back)",
    async ({ source, back }) => {
      const t = await parkThenSave(source, "folder", false, "restarted", "host");
      try {
        expect(t.attempt.state).toBe("suspended");
        // Each Resume comes after the router's 30s pause, so the start fails for the same reason again.
        const afterPause = () => (t.orch as any).router.lastStartFailure.clear();
        afterPause();
        const away = await (t.orch as any).performWorkflowAction("resume", t.id, t.h.record.channelRef);
        expect(away).toMatch(/^Cannot resume /);
        expect(t.h.store.turnAttempts.get(t.id)!.state).toBe("suspended");

        // The parked card's Resume button stays usable after that answer.
        await (t.orch as any).notifyParkedTurn(t.h.store.turnAttempts.get(t.id));
        const card = () => t.h.store.listOpenChoiceCards("discord", t.h.record.channelRef)
          .find(open => open.options.some(option => option.label.startsWith("Resume ")));
        const replies: string[] = [];
        const press = async (cardId: string) => {
          afterPause();
          await (t.orch as any).handleChoiceCardInteraction({ kind: "button",
            channel: { platform: "discord", id: t.h.record.channelRef }, customId: makeChoiceCustomId(cardId, 0),
            messageId: "parked-card", userId: "fixture-user", userName: "Fixture", deferUpdate: async () => {},
            replyEphemeral: async () => {}, followUpEphemeral: async (text: string) => { replies.push(text); },
            showModal: async () => {} });
        };
        const parkedCard = card()!.id;
        await press(parkedCard);
        expect(replies).toEqual([expect.stringMatching(/^Cannot resume /)]);
        expect(card()?.id).toBe(parkedCard);

        if (back === "reconnected") t.hostBack();
        else { await t.h.restartBridge(); t.hostBack(false); }
        if (back === "restarted-swept") await t.sweep();
        await press(parkedCard);
        expect(replies[1]).toContain("Continuation requested");
        await t.watcher.tick();
        await t.watcher.drain();
        await (t.orch as any).settleTrackedContinuations();
        await vi.waitFor(() => expect(t.h.store.turnAttempts.get(t.id)).toMatchObject({ state: "completed" }),
          { timeout: 20_000 });
        const requests = await t.h.requests();
        const prompt = requests.slice(t.sent).find(row => row.method === "session/prompt" && JSON.stringify(row).includes("ORIGINAL-SIGNIN"))!;
        const loaded = requests.find(row => row.pid === prompt.pid && row.method === "session/load")!;
        expect(loaded.params.cwd).toBe(t.moved);
      } finally { await t.close(); }
    }, 60_000);

  // The host is away at the click, so nothing can swap the kept process yet.
  it.each((["message", "wake", "schedule"] as const).flatMap(source =>
    (["by the restart", "after the restart", "after two restarts"] as const).map(back => ({ source, back }))))(
    "goes on by itself, once, with the parked $source's saved folder after a restart (host back $back)",
    async ({ source, back }) => {
      const t = await parkThenSave(source, "folder", false, "restarted", "host");
      try {
        expect(t.prompts).toEqual([]);
        expect(t.attempt).toMatchObject({ state: "suspended",
          stalledReason: expect.stringMatching(/^reauth-completed:/) });
        expect(t.replies).toEqual([expect.stringMatching(
          /^Authentication was recorded\. The parked turn did not continue: .*Remote bridge is offline.*Your sign-in is kept/s)]);
        // A newer message replaces a parked message, not a wake or a schedule.
        expect(t.replies[0]!.includes("after Seam's next restart, unless a new message here replaces it first."))
          .toBe(source === "message");
        const sinceClick = async () => (await t.h.requests()).slice(t.sent)
          .filter(row => row.method === "session/prompt" && JSON.stringify(row).includes("ORIGINAL-SIGNIN"));
        const settle = async () => {
          await t.now().watcher.tick();
          await t.now().watcher.drain();
          await (t.now().orch as any).settleTrackedContinuations();
        };

        await t.reboot({ away: back !== "by the restart" });
        let { started } = await t.start();
        if (back !== "by the restart") {
          await new Promise(resolve => setTimeout(resolve, 500));
          expect(await sinceClick()).toEqual([]);
          if (back === "after two restarts") {
            await t.reboot({ away: true });
            ({ started } = await t.start());
            await new Promise(resolve => setTimeout(resolve, 500));
            expect(await sinceClick()).toEqual([]);
          }
          t.hostBack();
        }
        await started;
        await vi.waitFor(async () => {
          await settle();
          expect(t.h.store.turnAttempts.get(t.id)).toMatchObject({ state: "completed" });
        }, { timeout: 20_000 });
        const prompts = await sinceClick();
        expect(prompts).toHaveLength(1);
        expect((await t.h.requests()).find(row => row.pid === prompts[0].pid && row.method === "session/load")!
          .params.cwd).toBe(t.moved);

        await t.reboot();
        await (await t.start()).started;
        await settle();
        expect(await sinceClick()).toHaveLength(1);
      } finally { await t.close(); }
    }, 60_000);

  // The host was away for the click, so only the restart learns the change needs a new conversation.
  it.each(["message", "wake", "schedule", "handoff"] as const)(
    "says once that the restart cancelled the parked %s for a new conversation", async source => {
      const t = await parkThenSave(source, "newSessionModel", false, "restarted", "host");
      try {
        expect(t.attempt).toMatchObject({ state: "suspended",
          stalledReason: expect.stringMatching(/^reauth-completed:/) });
        const before = t.h.notices.length;
        await t.reboot();
        await (await t.start()).started;
        const settle = async () => {
          await t.now().watcher.tick();
          await t.now().watcher.drain();
          await (t.now().orch as any).settleTrackedContinuations();
        };
        await vi.waitFor(async () => {
          await settle();
          expect(t.h.store.turnAttempts.get(t.id)!.state).toBe("cancelled");
        }, { timeout: 20_000 });
        await settle();
        expect(t.h.notices.slice(before).filter(n => n.text.includes("Cancelled the parked turn"))).toHaveLength(1);
        // What the caller's agent is sent.
        if (source === "handoff") await vi.waitFor(async () => {
          await settle();
          expect((await t.h.requests()).slice(t.sent).filter(row => row.method === "session/prompt"
            && JSON.stringify(row).includes("replaced the bound ACP session"))).toHaveLength(1);
        }, { timeout: 20_000 });
        expect((await t.h.requests()).slice(t.sent).filter(row => row.method === "session/prompt"
          && JSON.stringify(row).includes("ORIGINAL-SIGNIN") && !JSON.stringify(row).includes("seam-report-back"))).toEqual([]);
      } finally { await t.close(); }
    }, 60_000);

  it("logs a cancel at warn, not error, while the restarted turn waits for its host", async () => {
    const t = await parkThenSave("message", "folder", false, "restarted", "host");
    try {
      await t.reboot({ away: true });
      const errors = vi.spyOn((t.now().orch as any).logger, "error");
      const warns = vi.spyOn((t.now().orch as any).logger, "warn");
      const info = vi.spyOn((t.now().orch as any).logger, "info");
      const { started } = await t.start();
      await vi.waitFor(() => expect(info.mock.calls.map(call => call[1]))
        .toContain("turn: waiting for bound bridge to reconnect"));
      // What /seam cancel runs.
      await t.now().orch.cancelChannel({ platform: "discord", id: t.h.record.channelRef });
      await started;
      await vi.waitFor(() => expect(warns.mock.calls.map(call => call[1])).toContain("recovered inbound turn suspended"));
      expect(errors.mock.calls.map(call => call[1])).not.toContain("recovered inbound turn failed");
      expect(t.h.store.turnAttempts.get(t.id)!.state).toBe("cancelled");
    } finally { vi.restoreAllMocks(); await t.close(); }
  }, 60_000);

  // Sign-in lost after a tool ran: boot continues a started prompt only with auto-resume on.
  it.each((["message", "wake", "schedule"] as const).flatMap(source =>
    [true, false].map(autoResume => ({ source, autoResume }))))(
    "promises a started $source a restart only if one will run it (auto-resume $autoResume)", async ({ source, autoResume }) => {
      const t = await parkThenSave(source, "folder", false, "restarted", "host", false, true, autoResume);
      try {
        expect(t.attempt).toMatchObject({ state: "suspended", promptStarted: true });
        const continues = autoResume || source === "schedule";
        expect(t.replies[0]!.includes("continues by itself after Seam's next restart")).toBe(continues);
        expect(t.replies[0]).toContain(`/seam workflows resume:${t.id}`);
        if (!continues) return;
        await t.reboot();
        (t.now().orch as any).config.SEAM_TURN_RESUME_ENABLED = autoResume;
        await (await t.start()).started;
        await vi.waitFor(async () => {
          await t.now().watcher.tick();
          await t.now().watcher.drain();
          await (t.now().orch as any).settleTrackedContinuations();
          expect(t.h.store.turnAttempts.get(t.id)).toMatchObject({ state: "completed" });
        }, { timeout: 20_000 });
        const requests = await t.h.requests();
        const prompts = requests.slice(t.sent).filter(row => row.method === "session/prompt");
        expect(prompts).toHaveLength(1);
        expect(requests.find(row => row.pid === prompts[0].pid && row.method === "session/load")!.params.cwd).toBe(t.moved);
      } finally { await t.close(); }
    }, 60_000);

  // Nothing retries it in this process, so a newer message must not wait behind it.
  it("lets a newer message run while the parked message waits for a restart", async () => {
    const t = await parkThenSave("message", "folder", false, "restarted", "host");
    try {
      t.hostBack();
      (t.orch as any).router.lastStartFailure.clear();
      // The default: a message queues behind work that will finish by itself.
      (t.orch as any).config.SEAM_MIDTURN_REPLY_MODE = "queue";
      await (t.orch as any).handleIncomingMessage({ messageId: "newer-message",
        channel: { platform: "discord", id: t.h.record.channelRef },
        authorId: "fixture-user", authorIsBot: false, text: "NEWER-REQUEST" });
      await vi.waitFor(async () => expect((await t.h.requests()).filter(row =>
        row.method === "session/prompt" && JSON.stringify(row).includes("NEWER-REQUEST"))).toHaveLength(1),
      { timeout: 10_000 });
      expect(t.h.store.turnAttempts.get(t.id)!.state).toBe("cancelled");
    } finally { await t.close(); }
  }, 60_000);

  // The host can come back before any restart; the next tick must not use the old process.
  it("runs the saved folder when a schedule tick retries after the host returns", async () => {
    const t = await parkThenSave("schedule", "folder", false, "restarted", "host");
    try {
      t.hostBack();
      (t.orch as any).router.lastStartFailure.clear();
      await t.sweep();
      await t.orch.runScheduledPrompt("signin-schedule", t.h.store.scheduledOccurrences.pending()[0]!);
      await (t.orch as any).settleTrackedContinuations();
      expect(t.h.store.turnAttempts.get(t.id)).toMatchObject({ state: "completed" });
      const requests = await t.h.requests();
      const prompts = requests.slice(t.sent).filter(row => row.method === "session/prompt"
        && JSON.stringify(row).includes("ORIGINAL-SIGNIN"));
      expect(prompts).toHaveLength(1);
      expect(requests.find(row => row.pid === prompts[0].pid && row.method === "session/load")!.params.cwd).toBe(t.moved);
    } finally { await t.close(); }
  }, 60_000);

  it.each(["message", "wake"] as const)(
    "has already said so when the saved change cancelled the parked %s", async source => {
      const t = await parkThenSave(source, "agent", true);
      try {
        expect(t.attempt.state).toBe("cancelled");
        expect(t.h.notices.filter(n => n.text.includes("Cancelled the parked turn"))).toHaveLength(1);
        expect(t.replies).toEqual([]);
        expect(t.prompts).toEqual([]);
      } finally { await t.close(); }
    }, 30_000);

  it("says a message did not continue when the thread's agent changed", async () => {
    const t = await parkThenSave("message", "agent");
    try {
      expect(t.replies).toEqual(["Authentication was recorded. The parked turn did not continue: " +
        "thread switched from codex to claude"]);
      expect(t.prompts).toEqual([]);
      expect(t.attempt).toMatchObject({ state: "suspended", stalledReason: "thread switched from codex to claude" });
      // The parked-turn card offers the way to run it.
      expect(t.newCards).toHaveLength(1);
      expect(t.newCards[0]).toContain("/seam workflows resume:");
    } finally { await t.close(); }
  }, 30_000);
});
