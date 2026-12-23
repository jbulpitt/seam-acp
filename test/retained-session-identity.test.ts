import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { pino } from "pino";
import type { AgentAdapter, BridgeSlotHealth } from "@seam/adapters";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { TurnAttemptStore } from "../packages/core/src/core/dispatch/attempt-store.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

const stores: SessionStore[] = [];
afterEach(() => { vi.useRealTimers(); for (const store of stores.splice(0)) store.close(); });
function setup() {
  const store = new SessionStore(":memory:"); stores.push(store);
  const now = new Date().toISOString();
  const record = { id: "discord:owner", platform: "discord", channelRef: "owner", parentRef: null,
    agentId: "codex", acpSessionId: "saved-acp", repoPath: "/repo", configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  const profile = { id: "codex", defaultModel: "default" } as AgentAdapter;
  const router = new SessionRouter({ logger: pino({ level: "silent" }), store,
    profiles: [profile], modelCatalog: fixtureModelCatalog([profile]), defaultAgentId: "codex", defaultModel: "default",
    threadPresets: new Map([["owner", { location: "remote" }]]) });
  const slot: BridgeSlotHealth = { slot: 65, alive: true, pid: 99, lastStdoutMsAgo: 0, lastStdinMsAgo: 0,
    session: { agentId: "codex", acpSessionId: record.acpSessionId, threadId: "owner", busy: false, updatedUtc: now } };
  return { router, store, record, slot, now };
}

describe("retained session identity", () => {
  it("matches the persisted ACP, agent, host and thread without an active turn", () => {
    const h = setup();
    expect(h.router.retainedSlotSession("remote", h.slot)?.id).toBe(h.record.id);
  });

  it.each(["ACP", "agent", "host", "thread"])("does not adopt a mismatched %s identity", dimension => {
    const h = setup();
    if (dimension === "ACP") h.slot.session!.acpSessionId = "different-session";
    if (dimension === "agent") h.slot.session!.agentId = "claude";
    if (dimension === "thread") h.slot.session!.threadId = "different-thread";
    expect(h.router.retainedSlotSession(dimension === "host" ? "local" : "remote", h.slot)).toBeNull();
  });

  it("retains an old child's unknown identity rather than calling it an orphan", () => {
    const h = setup(); delete h.slot.session;
    expect(h.router.retainedSlotSession("remote", h.slot)).toBeUndefined();
  });

  it("uses an older child's completed recovery and durable execution identity", () => {
    const h = setup(); delete h.slot.session;
    h.store.turnAttempts.registerOwner("boot");
    const attempt = h.store.turnAttempts.claim({ id: "completed", target: "owner", prompt: "work",
      session: "live", createdUtc: h.now }, executionIdentity({ agent: "codex", location: "remote", session: "live" }), "boot");
    h.store.turnAttempts.bind(attempt, h.record.acpSessionId);
    h.store.turnAttempts.startPrompt(attempt);
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "remote", slot: 65,
      acpSessionId: h.record.acpSessionId, submissionId: "sub", delegatedUtc: h.now });
    h.store.turnAttempts.complete(attempt, { id: "completed", target: "owner", status: "completed", finishedUtc: h.now });
    h.slot.recovery = { version: 1, owner: "bridge", rung: 1, submissionId: "sub", acpSessionId: h.record.acpSessionId,
      phase: "succeeded", retry: 0, budget: 0, remaining: 0, disposition: "none", updatedUtc: h.now };
    expect(h.router.retainedSlotSession("remote", h.slot)?.id).toBe(h.record.id);
  });

  it("finds each session's own turn when two sessions have used one slot number", () => {
    const h = setup(); delete h.slot.session;
    const later = { ...h.record, id: "discord:later", channelRef: "later", acpSessionId: "later-acp" };
    h.store.upsert(later);
    h.store.turnAttempts.registerOwner("boot");
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const [record, at] of [[h.record, "2026-01-01T00:00:00.000Z"], [later, "2026-01-02T00:00:00.000Z"]] as const) {
      vi.setSystemTime(new Date(at));
      const id = record.channelRef;
      const attempt = h.store.turnAttempts.claim({ id, target: id, prompt: "work", session: "live", createdUtc: at },
        executionIdentity({ agent: "codex", location: "remote", session: "live" }), "boot");
      h.store.turnAttempts.bind(attempt, record.acpSessionId);
      h.store.turnAttempts.startPrompt(attempt);
      h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "remote", slot: 65,
        acpSessionId: record.acpSessionId, submissionId: `sub-${id}`, delegatedUtc: at });
      h.store.turnAttempts.complete(attempt, { id, target: id, status: "completed", finishedUtc: at });
    }
    for (const record of [h.record, later]) {
      h.slot.recovery = { version: 1, owner: "bridge", rung: 1, submissionId: `sub-${record.channelRef}`,
        acpSessionId: record.acpSessionId, phase: "succeeded", retry: 0, budget: 0, remaining: 0,
        disposition: "none", updatedUtc: h.now };
      expect(h.router.retainedSlotSession("remote", h.slot)?.id).toBe(record.id);
    }
    expect(h.store.turnAttempts.findByRemoteSlot("remote", 65, "unused-acp")).toBeNull();
  });
});

describe("retained slot lookup", () => {
  it("searches the ACP session index instead of scanning every attempt", () => {
    const db = new Database(":memory:");
    const prepare = vi.spyOn(db, "prepare");
    const attempts = new TurnAttemptStore(db);
    prepare.mockClear();
    attempts.findByRemoteSlot("remote", 65, "saved-acp", "sub");
    const sql = prepare.mock.calls[0]![0] as string;
    prepare.mockRestore();
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...Array.from(sql.matchAll(/\?/g), () => "x")) as { detail: string }[]).map(row => row.detail);
    db.close();
    expect(plan).toContainEqual(expect.stringContaining("USING INDEX idx_turn_attempt_acp_session"));
    expect(plan.filter(detail => detail.startsWith("SCAN"))).toEqual([]);
  });
});
