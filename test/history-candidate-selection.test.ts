import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { projectAttemptCompletions } from "../packages/core/src/core/dispatch/attempt-recovery.js";
import { interruptedRowActions, interruptedRowForCompletedAttempt } from "../packages/core/src/platforms/discord/workflows-view.js";
import type { TurnAttempt } from "../packages/core/src/core/dispatch/attempt-store.js";

let dir: string, store: SessionStore;
const now = "2026-12-22T12:00:00.000Z";
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "seam-history-selection-"));
  store = new SessionStore(path.join(dir, "seam.db"));
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

function seed(id: string, state: TurnAttempt["state"], source: TurnAttempt["source"] = "dispatch",
  patch: Record<string, unknown> = {}, target = "worker") {
  const db = (store as any).db;
  db.prepare(`INSERT INTO turn_attempts
    (id,generation,owner_boot,state,identity,spec_json,source,updated_utc,outcome_json)
    VALUES (?,1,'boot',?,'identity',?,?,?,?)`).run(id, state, JSON.stringify({ id, target, prompt: "synthetic", session: "live" }),
    source, now, state === "completed" ? JSON.stringify({ id, target, status: "completed", finishedUtc: now }) : null);
  for (const [key, value] of Object.entries(patch)) db.prepare(`UPDATE turn_attempts SET ${key}=? WHERE id=?`).run(value, id);
  return id;
}
function occurrence(id: string, settled: boolean) {
  (store as any).db.prepare("INSERT INTO scheduled_occurrences VALUES (?,?,NULL,'{}','null',?)").run(id, `sch-${id}`, +settled);
}
function inbound(id: string, state: "pending" | "running" | "completed", channelRef = "worker") {
  const messageId = id.slice("inbound-".length);
  store.admitInbound({ messageId, platform: "discord", channelRef, sessionRecordId: "discord:worker", authorId: "user", text: "synthetic", createdUtc: now });
  (store as any).db.prepare("UPDATE inbound_admissions SET state=? WHERE message_id=?").run(state, messageId);
}
function workflowHost() {
  const host = Object.create(Orchestrator.prototype) as any;
  host.store = store; host.config = { DATA_DIR: dir };
  host.parkedAttemptContext = () => [];
  host.platformForAttempt = () => "discord";
  host.dispatchWatcher = { listStaleRunning: async () => [] };
  host.liveTurnInventory = async () => [];
  return host;
}

it.each([undefined, "worker", "other"])("matches historical workflow selection in scope %s, including old dispositions and unreadable rows", target => {
  seed("a-delivered", "completed", "dispatch", { delivery_done: 1 });
  seed("b-unsettled", "completed");
  seed("c-uncertain", "completed", "inbound", { delivery_uncertain_reason: "unknown" });
  seed("d-abandoned", "completed", "schedule", { delivery_abandoned_reason: "old output", updated_utc: "2026-01-01T00:00:00Z" });
  seed("e-empty-abandoned", "completed", "dispatch", { delivery_abandoned_reason: "", delivery_uncertain_reason: "hidden by empty reason" });
  seed("f-uncertain-delivered", "completed", "dispatch", { delivery_done: 1, delivery_uncertain_reason: "retained diagnostic" });
  seed("g-empty-uncertain", "completed", "dispatch", { delivery_uncertain_reason: "" });
  seed("h-other", "completed", "dispatch", {}, "other");
  seed("i-suspended", "suspended");
  seed("j-cancelled", "cancelled");
  seed("k-active", "active");
  seed("l-unreadable", "completed", "dispatch", { outcome_json: "{" });
  seed("m-bad-spec", "suspended", "dispatch", { spec_json: "{" });
  seed("n-bad-spec-completed", "completed", "dispatch", { spec_json: "{" });
  seed("o-full", "completed", "inbound", { delivery_uncertain_reason: "unknown", delivery_channel: "elsewhere",
    acp_session_id: "acp", spec_json: JSON.stringify({ id: "o-full", target: "worker", prompt: "synthetic",
      session: "live", correlationId: "corr" }) });
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const inScope = (state: "completed" | "suspended") => store.turnAttempts.list(state)
    .filter(a => !target || a.spec.target === target);
  const shown = (a: TurnAttempt) => ({ id: a.id, source: a.source, acpSessionId: a.acpSessionId,
    updatedUtc: a.updatedUtc, deliveryDone: a.deliveryDone, deliveryChannel: a.deliveryChannel,
    deliveryAbandonedReason: a.deliveryAbandonedReason, deliveryUncertainReason: a.deliveryUncertainReason,
    spec: { target: a.spec.target, ...(a.spec.correlationId ? { correlationId: a.spec.correlationId } : {}) } });
  const oldCompleted = inScope("completed").filter(a => interruptedRowForCompletedAttempt(a)).map(shown);
  const oldSuspended = inScope("suspended");
  warn.mockClear();
  const read = vi.spyOn(store.turnAttempts, "get");
  const completed = store.turnAttempts.listWorkflowCompletions(target);
  expect(completed).toStrictEqual(oldCompleted);
  expect(store.turnAttempts.listWorkflowAttempts("suspended", target)).toEqual(oldSuspended);
  expect(completed.map(row => row.id)).not.toContain("a-delivered");
  // Only rows that cannot be read are decoded, which reports why.
  expect(read.mock.calls.flat().filter(id => id !== "i-suspended" && id !== "m-bad-spec"))
    .toEqual(target === "other" ? ["n-bad-spec-completed"] : ["l-unreadable", "n-bad-spec-completed"]);
  for (const id of ["m-bad-spec", "n-bad-spec-completed"]) {
    expect(warn).toHaveBeenCalledWith(expect.any(String), id, expect.any(Error));
  }
});

it("matches scheduled and inbound recovery candidates before decoding settled history", () => {
  for (const state of ["cancelled", "completed"] as const) {
    for (const settled of [false, true]) {
      for (const disposition of ["owed", "done", "uncertain", "abandoned"] as const) {
        const id = seed(`${state}-${settled}-${disposition}`, state, "schedule", disposition === "done" ? { delivery_done: 1 }
          : disposition === "uncertain" ? { delivery_uncertain_reason: "unknown" }
          : disposition === "abandoned" ? { delivery_abandoned_reason: "legacy output" } : {});
        occurrence(id, settled);
      }
    }
  }
  seed("missing-occurrence", "completed", "schedule");
  seed("unreadable-scheduled", "completed", "schedule", { runtime_json: "{" }); occurrence("unreadable-scheduled", false);
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const oldScheduled = ["cancelled", "completed"].flatMap(state => store.turnAttempts.list(state as any).filter(a => {
    if (a.source !== "schedule") return false;
    const o = store.scheduledOccurrences.get(a.id);
    return o && (state === "cancelled" ? !o.settled : !o.settled || !store.turnAttempts.isDeliveryDispositionTerminal(a.id));
  }));
  expect(["cancelled", "completed"].flatMap(state => store.turnAttempts.listScheduledOutputCandidates(state as any))).toEqual(oldScheduled);
  const unfinished = ["inbound-legacy"];
  for (const [id, state, admission, patch] of [
    ["inbound-cancel-pending", "cancelled", "pending", {}],
    ["inbound-cancel-running", "cancelled", "running", {}],
    ["inbound-cancel-history", "cancelled", "completed", {}],
    ["inbound-legacy", "cancelled", "completed", {}],
    ["inbound-done", "completed", "completed", { delivery_done: 1 }],
    ["inbound-uncertain", "completed", "completed", { delivery_uncertain_reason: "unknown" }],
    ["inbound-abandoned", "completed", "completed", { delivery_abandoned_reason: "old" }],
    ["inbound-owed", "completed", "running", {}],
    ["inbound-no-outcome", "completed", "running", { outcome_json: null }],
    ["inbound-unreadable", "completed", "completed", { outcome_json: "{" }],
  ] as const) { seed(id, state, "inbound", patch); inbound(id, admission); }
  seed("inbound-missing", "completed", "inbound");
  seed("inbound-wrong-channel", "completed", "inbound"); inbound("inbound-wrong-channel", "completed", "other");
  for (const state of ["cancelled", "completed"] as const) {
    const old = store.turnAttempts.list(state).filter(a => {
      if (a.source !== "inbound" || (state === "completed" && (a.deliveryDone || !a.outcome))) return false;
      const row = store.getInbound(a.id.slice(8));
      return row && (state === "cancelled" ? row.state !== "completed" || unfinished.includes(a.id) : row.channelRef === a.spec.target);
    });
    expect(store.turnAttempts.listInboundOutputCandidates(state, unfinished)).toEqual(old);
  }
  expect(warn).toHaveBeenCalled();
});

it("checks projection eligibility before decoding outcomes and isolates an unreadable selected row", async () => {
  seed("a-terminal-ledger", "completed", "dispatch", { outcome_json: "{" });
  seed("b-unreadable", "completed", "dispatch", { outcome_json: "{" });
  seed("c-selected", "completed");
  seed("d-cancelled", "cancelled", "dispatch", { outcome_json: JSON.stringify({ id: "d-cancelled", target: "worker", status: "failed", finishedUtc: now }) });
  seed("e-inbound", "completed", "inbound");
  const report = vi.fn();
  const needed = (id: string) => id !== "a-terminal-ledger";
  const old = [...store.turnAttempts.list("completed", () => {}), ...store.turnAttempts.list("cancelled", () => {})]
    .filter(a => a.source === "dispatch" && needed(a.id));
  const read = vi.spyOn(store.turnAttempts, "get");
  expect(store.turnAttempts.listCompletionProjections(needed, report)).toEqual(old);
  expect(read.mock.calls.flat()).not.toContain("a-terminal-ledger");
  expect(read.mock.calls.flat()).not.toContain("e-inbound");
  expect(report).toHaveBeenCalledExactlyOnceWith("b-unreadable", expect.any(Error));
  const logger = { error: vi.fn() };
  expect(await projectAttemptCompletions(dir, store.turnAttempts, needed, logger)).toBe(2);
  expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ id: "b-unreadable" }), expect.any(String));
});

it("a parked notice and single-id action read only that attempt, using the inventory's action rules", async () => {
  for (let i = 0; i < 200; i++) seed(`history-${i}`, "completed", "dispatch", { delivery_done: 1 });
  seed("parked", "suspended", "schedule", { stalled_reason: "fixture bridge unavailable", acp_session_id: "same-acp", prompt_started: 1 });
  occurrence("parked", false);
  const host = workflowHost();
  host.adapter = { sendMessage: vi.fn(async () => ({ id: "notice" })) };
  const read = vi.spyOn(store.turnAttempts, "get");
  await host.postParkedTurnNotice("worker", store.turnAttempts.get("parked"), "Still suspended");
  expect(host.adapter.sendMessage).toHaveBeenCalledOnce();
  expect(await host.workflowActionRefusal("resume", "parked", "worker")).toBeNull();
  expect(await host.workflowActionRefusal("cancel", "parked", "worker")).toBeNull();
  expect(new Set(read.mock.calls.map(([id]) => id))).toEqual(new Set(["parked"]));
  expect(await host.interruptedRow("parked", "worker")).toEqual((await host.collectInterruptedRows("worker"))[0]);
  expect(read.mock.calls.some(([id]) => id.startsWith("history-"))).toBe(false);
});

it("resume suggestions match the full listing without reading finished turns", async () => {
  for (let i = 0; i < 20; i++) seed(`history-${i}`, "completed", "dispatch", { delivery_uncertain_reason: "unknown" });
  seed("parked", "suspended", "schedule", { stalled_reason: "fixture bridge unavailable", acp_session_id: "same-acp", prompt_started: 1 });
  occurrence("parked", false);
  const host = workflowHost();
  const resumable = async (...args: unknown[]) => (await host.collectInterruptedRows(...args))
    .filter((row: any) => interruptedRowActions(row).includes("resume"));
  const full = await resumable("worker");
  expect(full.map((row: any) => row.id)).toEqual(["parked"]);
  const db = (store as any).db;
  const read = vi.spyOn(store.turnAttempts, "get");
  const prepare = vi.spyOn(db, "prepare");
  expect(await resumable("worker", "worker", "resume")).toEqual(full);
  const queries = prepare.mock.calls.map(([sql]) => sql as string).filter(sql => sql.includes("FROM turn_attempts"));
  prepare.mockRestore();
  expect(read.mock.calls.filter(([id]) => id.startsWith("history-"))).toEqual([]);
  expect(queries.filter(sql => sql.includes("state='completed'"))).toEqual([]);
  const plans = queries.flatMap(sql => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...Array.from(sql.matchAll(/\?/g), () => "x")) as { detail: string }[]).map(row => row.detail));
  expect(plans).toContainEqual(expect.stringContaining("idx_turn_attempt_state_id"));
  expect(plans.filter(detail => detail.startsWith("SCAN turn_attempts"))).toEqual([]);
});
