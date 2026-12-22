/**
 * #454: a provider auth failure is a decision, not a dead turn.
 * Removing the park / retry / inconclusive split, or treating close 4001,
 * a still-valid token, or an unreadable store as re-auth, leaves these red.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { TurnAttemptStore } from "../packages/core/src/core/dispatch/attempt-store.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { recoveryFactsFromAttempt } from "../packages/core/src/core/dispatch/recovery-story.js";
import {
  acceptReauthWait,
  continueFailedOnSignIn,
  isAwaitingReauth,
  parkReauthAttempt,
  negotiateReauth,
  parseReauthWait,
  reauthStalledReason,
  REAUTH_COMPLETED_TEXT,
  REAUTH_WAITING_TEXT,
} from "../packages/core/src/core/reauth-negotiation.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { newSubmissionEvidence } from "../packages/core/src/agents/submission-evidence.js";

const EXPIRED = Date.parse("2026-01-01T00:00:00.000Z");
const NOW = Date.parse("2026-09-22T12:00:00.000Z");
const VALID = NOW + 86_400_000;
const OAUTH = "Failed to authenticate: OAuth session expired and could not be refreshed";
const CONTENTION = "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh";

describe("negotiateReauth", () => {
  it("retries contention and does not park it when the refresh token can still succeed", () => {
    expect(negotiateReauth({
      errorKind: "auth_contention",
      message: CONTENTION,
      claudeCredentials: { refreshTokenExpiresAt: VALID },
      now: NOW,
    }).action).toBe("retry");
    expect(negotiateReauth({ errorKind: "auth_contention", message: CONTENTION }).action).toBe("retry");
  });

  it("does not park when the message says sign in but the refresh token is still valid", () => {
    const decision = negotiateReauth({
      errorKind: "auth_expired",
      message: "Login expired. Please run /login",
      claudeCredentials: { refreshTokenExpiresAt: VALID },
      now: NOW,
    });
    expect(decision.action).toBe("not_reauth");
  });

  it("does not park when the credential store was unreadable", () => {
    const decision = negotiateReauth({
      errorKind: "auth_expired",
      message: OAUTH,
      claudeCredentials: { refreshTokenExpiresAt: null },
      now: NOW,
    });
    expect(decision.action).toBe("inconclusive");
  });

  it("does not park an unclassified failure that merely contains a URL", () => {
    const decision = negotiateReauth({
      errorKind: "unclassified",
      message: "something failed https://device.example.com/start code ABCD-EFGH",
    });
    expect(decision.action).toBe("inconclusive");
  });

  it("does not park bridge close 4001 even when the text looks like an expired session", () => {
    const decision = negotiateReauth({
      errorKind: "auth_expired",
      message: OAUTH,
      bridgeCloseCode: 4001,
      claudeCredentials: { refreshTokenExpiresAt: EXPIRED },
      now: NOW,
    });
    expect(decision.action).toBe("bridge_rejected");
  });

  it("parks an expired session, keeps an https device URL and code, and drops a loopback callback", () => {
    const decision = negotiateReauth({
      errorKind: "auth_expired",
      message: `${OAUTH} https://device.example.com/start?user_code=NOT-A-TOKEN code ABCD-EFGH http://127.0.0.1:9/callback`,
      claudeCredentials: { refreshTokenExpiresAt: EXPIRED },
      now: NOW,
    });
    expect(decision.action).toBe("park");
    if (decision.action !== "park") return;
    expect(decision.park.url).toBe("https://device.example.com/start?user_code=NOT-A-TOKEN");
    expect(decision.park.userCode).toBe("ABCD-EFGH");
    expect(decision.park.loopbackRejected).toBe(true);
    expect(decision.park.url).not.toContain("127.0.0.1");
    const stored = reauthStalledReason(decision.park);
    expect(isAwaitingReauth(stored)).toBe(true);
    expect(isAwaitingReauth(REAUTH_COMPLETED_TEXT)).toBe(false);
    expect(parseReauthWait(stored)).toMatchObject({
      url: "https://device.example.com/start?user_code=NOT-A-TOKEN",
      userCode: "ABCD-EFGH",
      loopbackRejected: true,
    });
  });

  it("parks auth_required with no invented URL when the message offered none", () => {
    const decision = negotiateReauth({
      errorKind: "auth_required",
      agentId: "agy",
      message: "unauthenticated",
    });
    expect(decision.action).toBe("park");
    if (decision.action !== "park") return;
    expect(decision.park.errorKind).toBe("auth_required");
    expect(decision.park.url).toBeUndefined();
    expect(decision.park.userCode).toBeUndefined();
  });

  it("does not treat a waiting reason as authentication already completed", () => {
    expect(recoveryFactsFromAttempt({
      stalledReason: REAUTH_WAITING_TEXT,
      promptStarted: true,
    }).cause).toBe("process_restart");
  });
});

describe("acceptReauthWait", () => {
  let dir: string;
  let db: Database.Database;
  let attempts: TurnAttemptStore;

  afterEach(() => {
    db?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function started(id: string): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-454-"));
    db = new Database(path.join(dir, "seam.db"));
    attempts = new TurnAttemptStore(db);
    attempts.registerOwner("boot");
    const spec: DispatchSpec = {
      id,
      target: "thread",
      prompt: "ORIGINAL-BRIEF-DO-NOT-REPLAY",
      session: "live",
      kind: "handoff",
      createdUtc: "2026-09-22T00:00:00.000Z",
    };
    const row = attempts.claim(spec, executionIdentity({
      agent: "claude", location: "local", session: "live", model: "m", cwd: "/repo", config: {},
    }), "boot");
    attempts.bind(row, "acp-1");
    attempts.startPrompt(row);
    submission(id, "2026-09-22T03:00:00.000Z");
  }

  function submission(id: string, intendedUtc: string): void {
    const attempt = attempts.get(id)!;
    expect(attempts.recordSubmission(attempt, { ...newSubmissionEvidence(attempt.acpSessionId),
      intendedUtc, rpcInvokedUtc: intendedUtc, phase: "rpc_invoked" })).toBe(true);
  }

  it("returns a continue story that quotes the brief to the model and keeps out the device code", () => {
    started("parked");
    const decision = negotiateReauth({
      errorKind: "auth_expired",
      message: `${OAUTH} https://device.example.com/start code ABCD-EFGH`,
    });
    expect(decision.action).toBe("park");
    if (decision.action !== "park") return;
    expect(attempts.markStalled("parked", reauthStalledReason(decision.park), "2026-09-22T01:00:00.000Z")).toBe(true);
    const story = acceptReauthWait(attempts, "parked", new Date("2026-09-22T03:00:00.000Z"));
    expect(story).not.toBeNull();
    expect(story!.prompt.startsWith("continue\n")).toBe(true);
    expect(story!.prompt).toContain("Authentication was completed outside this turn.");
    expect(story!.prompt).toContain("don't repeat it, and finish the rest.");
    expect(story!.prompt).toContain("The attempt was last recorded 2h ago.");
    expect(story!.prompt).toContain("> ORIGINAL-BRIEF-DO-NOT-REPLAY");
    expect(story!.note).not.toContain("ORIGINAL-BRIEF-DO-NOT-REPLAY");
    expect(story!.prompt).not.toContain("ABCD-EFGH");
    expect(story!.prompt).not.toContain("retries it as-is");
    expect(story!.prompt).not.toContain("reauth-waiting");
    expect(story!.prompt).not.toContain("reauth-completed");
    expect(story!.note.startsWith("Recovery:\n")).toBe(true);
    expect(story!.note).not.toContain("resuming after restart");
    const row = attempts.get("parked")!;
    expect(row.state).toBe("suspended");
    expect(row.promptStarted).toBe(true);
    expect(row.stalledReason).toBe(REAUTH_COMPLETED_TEXT);
    expect(row.outcome).toBeNull();
    expect(acceptReauthWait(attempts, "parked", new Date("2026-09-22T04:00:00.000Z"))).toBeNull();
    expect(attempts.get("parked")!.stalledReason).toBe(REAUTH_COMPLETED_TEXT);
  });

  it.each(["reauth-waiting: provider authentication expired", "reauth-completed: rechecking provider sign-in since=2026-12-18T00:00:00Z"])("durable auth waits cannot be reclaimed by boot or a generic Resume: %s", reason => {
    started("parked");
    attempts.markStalled("parked", reason);
    const held = attempts.get("parked")!;
    expect(isAwaitingReauth(reason)).toBe(true);
    for (const operator of [false, true]) {
      expect(() => attempts.claim(held.spec, held.identity, "boot", "dispatch", operator)).toThrow(/reauth|sign.in/);
      expect(attempts.get("parked")).toMatchObject({ generation: held.generation, stalledReason: reason,
        state: "suspended", promptStarted: true, acpSessionId: held.acpSessionId });
    }
    expect(acceptReauthWait(attempts, held.id)).not.toBeNull();
    expect(attempts.claim(held.spec, held.identity, "boot").generation).toBe(held.generation + 1);
  });

  it("returns null and leaves a non-waiting attempt unchanged", () => {
    started("other");
    expect(attempts.markStalled("other", "provider acquisition failed during execution: rpc timed out")).toBe(true);
    expect(acceptReauthWait(attempts, "other")).toBeNull();
    expect(attempts.get("other")!.stalledReason).toBe("provider acquisition failed during execution: rpc timed out");
    expect(acceptReauthWait(attempts, "missing")).toBeNull();
  });

  it("a scheduled retry does not claim authentication was confirmed and shares the click gate", () => {
    started("schedule-auth");
    attempts.markStalled("schedule-auth", REAUTH_WAITING_TEXT);
    const retry = acceptReauthWait(attempts, "schedule-auth", new Date(), "schedule-tick");
    expect(retry?.prompt).toContain("Rechecking provider sign-in by continuing this session.");
    expect(retry?.prompt).not.toContain("Authentication was completed outside this turn.");
    expect(isAwaitingReauth(attempts.get("schedule-auth")?.stalledReason)).toBe(false);
    expect(acceptReauthWait(attempts, "schedule-auth")).toBeNull();
  });

  it("keeps proof-accepted work manually confirmable without authorizing another automatic attempt", () => {
    started("proof-auth");
    attempts.markStalled("proof-auth", REAUTH_WAITING_TEXT);
    expect(acceptReauthWait(attempts, "proof-auth", new Date(), "provider-reply")).not.toBeNull();
    expect(isAwaitingReauth(attempts.get("proof-auth")?.stalledReason)).toBe(false);
    expect(acceptReauthWait(attempts, "proof-auth", new Date(), "provider-reply")).toBeNull();
    // Genuine cadence reuses the accepted attempt without another auth grant.
    expect(acceptReauthWait(attempts, "proof-auth", new Date(), "schedule-tick")).toBeNull();
    expect(acceptReauthWait(attempts, "proof-auth")).not.toBeNull();
    expect(acceptReauthWait(attempts, "proof-auth")).toBeNull();
  });

  it.each([false, true])("refuses a shared submitted task after peer binding handback (current bound=%s)", bound => {
    started("parked");
    const original = attempts.get("parked")!;
    if (bound) attempts.recordRemoteRecovery(original, { version: 1, location: "local", slot: 7,
      submissionId: "current-submission", acpSessionId: "acp-1", delegatedUtc: new Date().toISOString() });
    const peer = attempts.claim({ ...original.spec, id: "peer" }, original.identity!, "boot");
    attempts.bind(peer, "acp-1"); attempts.startPrompt(peer);
    submission(peer.id, "2026-09-22T04:00:00.000Z");
    attempts.markStalled("parked", REAUTH_WAITING_TEXT);
    const before = attempts.get("parked");
    expect(attempts.canConfirmReauth("parked")).toBe(false);
    expect(acceptReauthWait(attempts, "parked")).toBeNull();
    expect(acceptReauthWait(attempts, "parked", new Date(), "schedule-tick")).toBeNull();
    attempts.cancel(peer.id, "fixture peer cancelled");
    expect(attempts.canConfirmReauth("parked")).toBe(false);
    expect(attempts.get("parked")).toEqual(before);
  });

  it.each([false, true])("completed earlier turns do not block sign-in (current bound=%s)", bound => {
    started("parked");
    const original = attempts.get("parked")!;
    if (bound) attempts.recordRemoteRecovery(original, { version: 1, location: "local", slot: 7,
      submissionId: "current-submission", acpSessionId: "acp-1", delegatedUtc: new Date().toISOString() });
    for (let i = 0; i < 3; i++) {
      const peer = attempts.claim({ ...original.spec, id: `earlier-${i}` }, original.identity, "boot");
      attempts.bind(peer, "acp-1"); attempts.startPrompt(peer);
      submission(peer.id, `2026-09-22T01:0${i}:00.000Z`);
      attempts.recordRemoteRecovery(peer, { version: 1, location: "local", slot: 7,
        submissionId: `earlier-submission-${i}`, acpSessionId: "acp-1", delegatedUtc: "2026-09-22T01:00:00.000Z" });
      if (i !== 1) attempts.releaseRemoteRecovery(peer, attempts.get(peer.id)!.remoteRecovery!);
      attempts.complete(peer, { id: peer.id, target: "thread", status: "completed", finishedUtc: "2026-09-22T02:00:00.000Z" });
      db.prepare("UPDATE turn_attempts SET updated_utc=? WHERE id=?").run("2027-01-01T00:00:00.000Z", peer.id);
    }
    attempts.markStalled("parked", REAUTH_WAITING_TEXT);
    expect(attempts.canConfirmReauth("parked")).toBe(true);
    expect(acceptReauthWait(attempts, "parked")).not.toBeNull();
    expect(acceptReauthWait(attempts, "parked")).toBeNull();
  });

  it.each([
    { bound: false, mixed: false }, { bound: true, mixed: false },
    { bound: false, mixed: true }, { bound: true, mixed: true },
  ])("a cancelled unsent peer is not missing chronology (bound=$bound, mixed=$mixed)", ({ bound, mixed }) => {
    started("parked");
    const original = attempts.get("parked")!;
    if (bound) attempts.recordRemoteRecovery(original, { version: 1, location: "local", slot: 7,
      submissionId: "current-submission", acpSessionId: "acp-1", delegatedUtc: new Date().toISOString() });
    const peer = attempts.claim({ ...original.spec, id: "cancelled-before-send" }, original.identity, "boot");
    attempts.bind(peer, "acp-1"); attempts.startPrompt(peer);
    for (let i = 0; i < 2; i++) expect(attempts.recordSubmission(peer, { ...newSubmissionEvidence("acp-1"),
      intendedUtc: `2026-09-22T04:0${i}:00.000Z`, phase: "intent", outcome: "not_sent",
      acceptance: { state: "not_accepted", scope: "provider_submission", reason: "rpc_never_invoked" },
    })).toBe(true);
    if (mixed) submission(peer.id, "2026-09-22T05:00:00.000Z");
    attempts.cancel(peer.id, "cancelled before prompt submission");
    attempts.markStalled("parked", REAUTH_WAITING_TEXT);
    expect(attempts.get(peer.id)).toMatchObject({ state: "cancelled", promptStarted: true });
    expect(attempts.canConfirmReauth("parked")).toBe(!mixed);
    if (mixed) expect(acceptReauthWait(attempts, "parked")).toBeNull();
    else expect(acceptReauthWait(attempts, "parked")).not.toBeNull();
  });

  it.each(["active", "suspended", "completed", "cancelled"] as const)
  ("a %s later submission blocks sign-in even after binding release", state => {
    started("parked");
    const original = attempts.get("parked")!;
    const peer = attempts.claim({ ...original.spec, id: "later" }, original.identity, "boot");
    attempts.bind(peer, "acp-1"); attempts.startPrompt(peer);
    submission(peer.id, "2026-09-22T04:00:00.000Z");
    if (state === "suspended") attempts.suspend(peer.id, "boot");
    if (state === "completed") attempts.complete(peer, { id: peer.id, target: "thread", status: "completed",
      finishedUtc: "2026-09-22T05:00:00.000Z" });
    if (state === "cancelled") attempts.cancel(peer.id);
    db.prepare("UPDATE turn_attempts SET updated_utc=? WHERE id=?").run("2026-01-01T00:00:00.000Z", peer.id);
    attempts.markStalled("parked", REAUTH_WAITING_TEXT);
    expect(attempts.canConfirmReauth("parked")).toBe(false);
    expect(acceptReauthWait(attempts, "parked")).toBeNull();
  });

  it.each(["active", "suspended"] as const)("an earlier %s submission still blocks the newest task", state => {
    started("newest");
    const original = attempts.get("newest")!;
    const peer = attempts.claim({ ...original.spec, id: "earlier" }, original.identity, "boot");
    attempts.bind(peer, "acp-1"); attempts.startPrompt(peer);
    submission(peer.id, "2026-09-22T01:00:00.000Z");
    if (state === "suspended") attempts.suspend(peer.id, "boot");
    attempts.markStalled("newest", REAUTH_WAITING_TEXT);
    expect(attempts.canConfirmReauth("newest")).toBe(false);
    attempts.cancel(peer.id);
    expect(attempts.canConfirmReauth("newest")).toBe(true);
    expect(acceptReauthWait(attempts, "newest")).not.toBeNull();
  });

  it.each([
    { updatedUtc: "2026-09-22T02:00:00.000Z", allowed: true },
    { updatedUtc: "2026-09-22T04:00:00.000Z", allowed: false },
  ])("a terminal legacy peer's update is only a settlement upper bound ($updatedUtc)", ({ updatedUtc, allowed }) => {
    started("parked");
    const original = attempts.get("parked")!;
    const peer = attempts.claim({ ...original.spec, id: "legacy-terminal" }, original.identity, "boot");
    attempts.bind(peer, "acp-1"); attempts.startPrompt(peer);
    attempts.complete(peer, { id: peer.id, target: "thread", status: "completed", finishedUtc: updatedUtc });
    db.prepare("UPDATE turn_attempts SET updated_utc=? WHERE id=?").run(updatedUtc, peer.id);
    attempts.markStalled("parked", REAUTH_WAITING_TEXT);
    expect(attempts.get(peer.id)?.submissions).toBeUndefined();
    expect(attempts.canConfirmReauth("parked")).toBe(allowed);
    if (allowed) expect(acceptReauthWait(attempts, "parked")).not.toBeNull();
    else expect(acceptReauthWait(attempts, "parked")).toBeNull();
  });

  it.each(["current", "peer", "tied"])("does not infer submission order from mutable timestamps (%s)", missing => {
    started("parked");
    const original = attempts.get("parked")!;
    const peer = attempts.claim({ ...original.spec, id: "legacy" }, original.identity, "boot");
    attempts.bind(peer, "acp-1"); attempts.startPrompt(peer);
    if (missing !== "peer") submission(peer.id,
      missing === "tied" ? "2026-09-22T03:00:00.000Z" : "2026-09-22T01:00:00.000Z");
    if (missing === "current") db.prepare("UPDATE turn_attempts SET runtime_json=NULL WHERE id=?").run(original.id);
    attempts.complete(peer, { id: peer.id, target: "thread", status: "completed", finishedUtc: "2026-09-22T02:00:00.000Z" });
    attempts.markStalled("parked", REAUTH_WAITING_TEXT);
    expect(attempts.canConfirmReauth("parked")).toBe(false);
    expect(acceptReauthWait(attempts, "parked")).toBeNull();
  });

  it.each([{ agent: "codex", location: "local" }, { agent: "claude", location: "other-host" }])
  ("a matching ACP id on $agent@$location is not a shared provider session", binding => {
    started("parked");
    const original = attempts.get("parked")!;
    const peer = attempts.claim({ ...original.spec, id: "peer" }, executionIdentity({
      ...binding, session: "live", model: "m", cwd: "/repo", config: {} }), "boot");
    attempts.bind(peer, "acp-1"); attempts.startPrompt(peer);
    attempts.markStalled("parked", REAUTH_WAITING_TEXT);
    expect(attempts.canConfirmReauth("parked")).toBe(true);
    expect(acceptReauthWait(attempts, "parked")).not.toBeNull();
  });
});

describe("#1213 a parked request is still pending only when no tool ran", () => {
  const failed = (generation: number, extra: object = {}) => ({ generation, outcome: "failed",
    failure: { kind: "auth_expired" }, observedUpdateTypes: ["agent_message_chunk"], ...extra });
  function park(attempt: object, previouslySubmitted = false): boolean {
    let unstarted = false;
    parkReauthAttempt({ get: () => attempt as never, markStalled: () => true,
      unstartPrompt: () => (unstarted = true) }, "a", { errorKind: "auth_expired" }, previouslySubmitted);
    return unstarted;
  }

  it("unstarts when every send failed on sign-in without a tool", () => {
    expect(park({ generation: 1, submissions: [failed(1)] })).toBe(true);
    expect(park({ generation: 2, submissions: [failed(1), failed(2)] }, true)).toBe(true);
    expect(park({ generation: 1, submissions: [{ ...failed(1), outcome: "not_sent" }, failed(1)] })).toBe(true);
  });

  it.each([
    ["no records", { generation: 1 }, false],
    ["tool updates unavailable", { generation: 1, stdoutFallback: { count: 1 }, submissions: [failed(1)] }, false],
    ["a tool ran", { generation: 1, submissions: [failed(1, { observedUpdateTypes: ["tool_call"] })] }, false],
    ["a tool ran before a restart", { generation: 2,
      submissions: [failed(1, { observedUpdateTypes: ["tool_call_update"] }), failed(2)] }, true],
    ["an unfinished send", { generation: 2, submissions: [failed(1, { outcome: "unknown" }), failed(2)] }, true],
    ["another failure", { generation: 1, submissions: [failed(1, { failure: { kind: "connection_closed" } })] }, false],
    ["an earlier send with no record", { generation: 2, submissions: [failed(2)] }, true],
  ])("keeps it started with %s", (_name, attempt, previouslySubmitted) => {
    expect(park(attempt, previouslySubmitted)).toBe(false);
  });

  it("stops ticks only after a continuation failed on sign-in", () => {
    const sends = (...submissions: object[]) => ({ promptStarted: true, submissions: submissions as never });
    expect(continueFailedOnSignIn(sends(failed(1)))).toBe(false);
    expect(continueFailedOnSignIn(sends(failed(1), failed(2)))).toBe(true);
    expect(continueFailedOnSignIn(sends(failed(1), failed(2), { ...failed(3), outcome: "not_sent" }))).toBe(true);
    expect(continueFailedOnSignIn({ ...sends(failed(1), failed(2)), promptStarted: false })).toBe(false);
  });
});
