// A setting saved while a turn waits for sign-in, then the sign-in click.
import { describe, expect, it, vi } from "vitest";
import { SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { parkThenSave, RESTARTS, useSessionExecutables } from "./helpers/signin-click.js";

useSessionExecutables();

describe("a setting saved while a turn waits for sign-in", () => {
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
});
