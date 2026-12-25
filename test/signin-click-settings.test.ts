// A setting saved while a turn waits for sign-in, then the sign-in click.
import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { parkThenSave, RESTARTS, useSessionExecutables } from "./helpers/signin-click.js";

useSessionExecutables();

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
