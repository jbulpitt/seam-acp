// A setting saved while a turn waits for sign-in, then the sign-in click.
import { describe, expect, it, vi } from "vitest";
import { parkThenSave, useSessionExecutables } from "./helpers/signin-click.js";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";

useSessionExecutables();

describe("a setting saved while a turn waits for sign-in", () => {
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
});
