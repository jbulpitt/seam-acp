import { describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";

describe("actual continuation refusal presentation", () => {
  it("routes a refused fixture session/load through the runtime watcher to one recovery card", async () => {
    const h = await savedSessionHost({ failLoad: true, recoverySleep: async () => {} });
    const router = h.makeRouter();
    const sendChoiceCard = vi.fn(async (channel: unknown) => ({ channel, id: "real-refusal-card" }));
    const orch = h.makeOrchestrator(router, { sendChoiceCard, editChoiceCard: async () => {},
      getThreadLiveState: async () => ({ locked: false, archived: false }) });
    Object.assign((orch as any).config, { SEAM_TURN_RESUME_ENABLED: true, SEAM_DISPATCH_STATUS_PANEL: false });
    const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
      dataDir: h.root, logger: pino({ level: "silent" }), pollMs: 1_000_000 });
    orch.setDispatchWatcher(watcher);
    const spec = { id: "real-refused-load", target: h.record.channelRef, targetPlatform: "discord",
      location: "fixture", session: "live" as const, kind: "wake" as const, reportBack: false,
      prompt: "ORIGINAL-TASK-MUST-NOT-REPLAY", createdUtc: new Date().toISOString() };
    const described = router.describeConfig(h.record);
    const identity = executionIdentity({ agent: described.agent.value, location: described.location.value,
      session: "live", model: described.model.value, effort: described.effort.value ?? undefined,
      cwd: described.cwd.value, config: h.record.configJson });
    h.store.turnAttempts.registerOwner((orch as any).attemptBoot);
    const old = h.store.turnAttempts.claim(spec, identity, (orch as any).attemptBoot);
    h.store.turnAttempts.bind(old, SAVED_SESSION);
    h.store.turnAttempts.startPrompt(old);
    h.store.turnAttempts.markStalled(spec.id, "the previous child exited");
    try {
      expect(await watcher.requeueStale(spec.id)).toBe(true);
      await watcher.start();
      await watcher.tick();
      const held = h.store.turnAttempts.get(spec.id)!;
      expect(held.state).toBe("suspended");
      expect(held.stalledReason).toMatch(/provider acquisition failed.*Internal error/);
      const card = h.store.listOpenChoiceCards("discord", h.record.channelRef)[0]!;
      expect(card).toBeDefined();
      expect(card.options.map(option => option.label)).toEqual(["Resume", "Rebuild", "Stop"]);
      expect(card.body).toContain(held.stalledReason!);
      const requests = await h.requests();
      expect(requests.some(row => row.method === "session/load")).toBe(true);
      expect(requests.filter(row => row.method === "session/prompt")).toHaveLength(0);
      expect(requests.filter(row => row.method === "session/new")).toHaveLength(0);
      await watcher.tick();
      expect(sendChoiceCard).toHaveBeenCalledOnce();
    } finally {
      watcher.stop(); await watcher.drain(); orch.suspendForRestart(); await h.close();
    }
  }, 30_000);
});
