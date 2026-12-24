// A setting saved while a turn waits for sign-in, then the sign-in click. Real
// router, sessiond and adapter-child; the provider is a fixture.
import { promises as fs } from "node:fs";
import path from "node:path";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";

const WAKE_ID = "44444444-4444-4444-8444-444444444444";

async function parkThenSave(source: "message" | "wake" | "schedule", saved: "folder" | "model" | "effort" | "agent",
  apply = saved !== "agent") {
  const h = await savedSessionHost({ authFailure: true, metaEffort: true, otherAgent: true, models: ["newer"],
    promptGate: true });
  // Released up front: the fixture answers any prompt it is sent after sign-in.
  await h.releasePrompt();
  const cards: string[] = [];
  // The fixture gives a codex model change a new session; on claude it keeps the conversation.
  if (saved === "model" && !apply) throw new Error("model cases apply");
  if (saved === "model") h.store.upsert({ ...h.record, agentId: "claude" });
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
    await enqueueDispatchSpec(h.root, { id: WAKE_ID, target: h.record.channelRef, session: "live", location: "fixture",
      prompt: "ORIGINAL-SIGNIN", createdUtc: new Date().toISOString(), kind: "wake", reportBack: false },
    h.store.turnAttempts);
    await watcher.tick();
  }
  await watcher.drain();
  const id = source === "wake" ? WAKE_ID : h.store.turnAttempts.list("suspended")[0]!.id;
  expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", acpSessionId: SAVED_SESSION,
    stalledReason: expect.stringMatching(/^reauth-waiting:/) });

  const moved = path.join(h.root, "moved");
  await fs.mkdir(moved);
  const record = h.store.get(h.record.id)!;
  const before = router.describeConfig(record);
  if (saved === "folder") h.store.upsert({ ...record, repoPath: moved });
  else if (saved === "agent") h.store.upsert({ ...record, agentId: "claude" });
  else h.store.upsert({ ...record, configJson: h.store.writeConfig({ ...h.store.readConfig(record),
    ...(saved === "model" ? { model: "newer" } : { reasoningEffort: "high" }) }) });
  // Not applying leaves the change saved only, as after a restart.
  if (apply) await router.applySavedRuntimeSelection(h.store.get(record.id)!, before, true);
  await fs.rm(path.join(h.root, "auth.failure"), { force: true });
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
  return { h, watcher, id, moved, rows, prompts, replies, newCards: cards.slice(parkedCards),
    attempt: h.store.turnAttempts.get(id)!,
    async close() { watcher.stop(); await h.close(); } };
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
