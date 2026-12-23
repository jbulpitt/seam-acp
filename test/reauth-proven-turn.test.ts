import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { newSubmissionEvidence, observeClaudeSubmission } from "../packages/core/src/agents/submission-evidence.js";
import { acceptReauthWait, REAUTH_WAITING_TEXT } from "../packages/core/src/core/reauth-negotiation.js";
import { REAUTH_PROVEN_REPLY_TEXT } from "../packages/core/src/core/dispatch/recovery-story.js";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec, type DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { pino } from "pino";
import { makeChoiceCustomId } from "../packages/core/src/core/choice/types.js";

const stores: SessionStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const spec = (id: string) => ({ id, target: id, prompt: "original request", session: "live" as const,
  kind: "wake" as const, createdUtc: new Date().toISOString() });
const identity = (agent = "fixture", location = "fixture") => executionIdentity({ agent, location });
function successfulTurn(store: SessionStore, id: string, who: string, finished: string, submitted = true,
  providerReply = true, output = "actual synthetic result", invoked = finished,
  extra: Partial<DispatchSpec> = {}) {
  const a = store.turnAttempts;
  a.registerOwner("proof-owner");
  const proof = a.claim({ ...spec(id), ...extra }, who, "proof-owner");
  a.bind(proof, `acp-${id}`); a.startPrompt(proof);
  if (submitted) {
    const evidence = { ...newSubmissionEvidence(`acp-${id}`), outcome: "completed" as const,
      phase: "rpc_invoked" as const, rpcInvokedUtc: invoked, finishedUtc: finished };
    if (providerReply) observeClaudeSubmission(evidence, { sessionId: `acp-${id}`, message: {
      type: "stream_event", parent_tool_use_id: null,
      event: { type: "message_start", message: { id: `msg-${id}`, model: "claude-fixture" } },
    } });
    else {
      observeClaudeSubmission(evidence, { sessionId: `acp-${id}`, message: {
        type: "command_lifecycle", command_uuid: `cmd-${id}`, state: "completed",
      } });
      observeClaudeSubmission(evidence, { sessionId: `acp-${id}`, message: {
        type: "stream_event", parent_tool_use_id: null,
        event: { type: "message_start", message: { id: `msg-${id}`, model: "<synthetic>" } },
      } });
    }
    a.recordSubmission(proof, evidence);
  }
  a.complete(proof, { id, target: id, status: "completed", output, finishedUtc: finished });
  return proof;
}
function waiting(source: "dispatch" | "schedule" | "inbound" = "dispatch") {
  const store = new SessionStore(":memory:"); stores.push(store);
  const a = store.turnAttempts; a.registerOwner("park-owner");
  const held = a.claim(spec("parked"), identity(), "park-owner", source);
  a.markStalled(held.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
  return { store, a, held: a.get(held.id)! };
}

describe("completed-turn sign-in proof", () => {
  it.each(["wrong agent", "wrong host", "older turn", "no provider submission", "invoked before park"])("does not confirm from %s", kind => {
    const { store, a, held } = waiting();
    successfulTurn(store, "unrelated", identity(kind === "wrong agent" ? "other" : "fixture",
      kind === "wrong host" ? "other-host" : "fixture"),
      kind === "older turn" ? "2026-12-21T23:59:59.000Z" : "2026-12-22T00:00:01.000Z",
      kind !== "no provider submission", true, undefined,
      kind === "invoked before park" ? "2026-12-21T23:59:59.000Z" : undefined);
    expect(a.successfulReauthProof(held)).toBeNull();
    expect(a.get(held.id)).toMatchObject({ state: "suspended", automaticReauthProof: null });
  });

  it.each(["login notice only", "setup/check only"])("does not confirm from a completed %s turn", kind => {
    const { store, a, held } = waiting();
    successfulTurn(store, "wrapper-only", identity(), "2026-12-22T00:00:01.000Z", true, false,
      kind === "login notice only" ? "Sign-in is required. Open the sign-in page." : "Setup check completed.");
    expect(a.successfulReauthProof(held)).toBeNull();
    expect(a.claimReauthProof(held, "wrapper-only")).toBe(false);
    expect(a.get(held.id)).toMatchObject({ state: "suspended", automaticReauthProof: null });
    expect(acceptReauthWait(a, held.id)).not.toBeNull();
  });

  it.each(["claude", "codex", "agy", "copilot"])("does not infer provider proof from a %s wrapper completion", agent => {
    const { store, a } = waiting();
    const held = a.claim(spec(`parked-${agent}`), identity(agent), "park-owner");
    a.markStalled(held.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
    successfulTurn(store, "local-completion", identity(agent), "2026-12-22T00:00:01.000Z", true, false);
    expect(a.successfulReauthProof(a.get(held.id)!)).toBeNull();
    expect(acceptReauthWait(a, held.id)).not.toBeNull();
  });

  it("confirms from an observed non-synthetic provider reply even if its text mentions sign-in", () => {
    const { store, a, held } = waiting();
    const proof = successfulTurn(store, "genuine-reply", identity(), "2026-12-22T00:00:01.000Z", true, true,
      "The sign-in page is documented here.");
    expect(a.successfulReauthProof(held)).toBe(proof.id);
    expect(a.claimReauthProof(held, proof.id)).toBe(true);
    expect(acceptReauthWait(a, held.id)).not.toBeNull();
  });

  it("consumes proof once and keeps the latch through reclaim and another auth refusal", () => {
    const { store, a, held } = waiting();
    const proof = successfulTurn(store, "working", identity(), "2026-12-22T00:00:01.000Z");
    expect(a.claimReauthProof(held, proof.id)).toBe(true);
    expect(a.claimReauthProof(held, proof.id)).toBe(false);
    expect(acceptReauthWait(a, held.id)).not.toBeNull();
    const resumed = a.claim(held.spec, held.identity, held.ownerBoot);
    a.bind(resumed, "original-acp"); a.startPrompt(resumed);
    a.markStalled(resumed.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:02.000Z");
    successfulTurn(store, "working-again", identity(), "2026-12-22T00:00:03.000Z");
    expect(a.successfulReauthProof(a.get(held.id)!)).toBeNull();
    expect(a.get(held.id)?.automaticReauthProof).toBe(proof.id);
    expect(acceptReauthWait(a, held.id)).not.toBeNull(); // the human path stays available
  });

  it("persists proof and acceptance together across failure and reopening", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "seam-auth-proof-"));
    const file = path.join(dir, "store.db");
    let store = new SessionStore(file);
    try {
      const a = store.turnAttempts; a.registerOwner("park-owner");
      const held = a.claim(spec("parked"), identity(), "park-owner");
      a.markStalled(held.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
      successfulTurn(store, "working", identity(), "2026-12-22T00:00:01.000Z");
      (store as any).db.exec(`CREATE TRIGGER reject_proof_acceptance
        BEFORE UPDATE OF stalled_reason ON turn_attempts
        WHEN NEW.id='parked' AND NEW.stalled_reason='${REAUTH_PROVEN_REPLY_TEXT}'
        BEGIN SELECT RAISE(ABORT, 'synthetic acceptance write failure'); END`);
      expect(() => a.claimReauthProof(a.get(held.id)!, "working"))
        .toThrow("synthetic acceptance write failure");
      store.close(); store = new SessionStore(file);
      expect(store.turnAttempts.get(held.id)).toMatchObject({
        state: "suspended", automaticReauthProof: null, stalledReason: REAUTH_WAITING_TEXT,
      });
      expect(store.turnAttempts.successfulReauthProof(store.turnAttempts.get(held.id)!)).toBe("working");
      (store as any).db.exec("DROP TRIGGER reject_proof_acceptance");
      expect(store.turnAttempts.claimReauthProof(store.turnAttempts.get(held.id)!, "working")).toBe(true);
      store.close(); store = new SessionStore(file);
      expect(store.turnAttempts.get(held.id)).toMatchObject({
        state: "suspended", automaticReauthProof: "working", stalledReason: REAUTH_PROVEN_REPLY_TEXT,
      });
      expect(store.turnAttempts.successfulReauthProof(store.turnAttempts.get(held.id)!)).toBeNull();
    } finally { store.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });

  it.each([
    [false, false, false], [false, false, true], [false, true, false], [false, true, true],
    [true, false, false], [true, false, true], [true, true, false], [true, true, true],
  ])(
    "leaves shared submitted histories parked without consuming proof; held bound=%s, peer bound=%s, terminal peer=%s", (heldBound, peerBound, terminalPeer) => {
      const { store, a, held } = waiting();
      expect(acceptReauthWait(a, held.id)).not.toBeNull();
      const active = a.claim(held.spec, held.identity, held.ownerBoot);
      const bind = (request: typeof active, remoteBinding: boolean) => {
        a.bind(request, "shared-acp"); a.startPrompt(request);
        if (remoteBinding) a.recordRemoteRecovery(request, { version: 1, location: "fixture", slot: 7,
          submissionId: request.id, acpSessionId: "shared-acp", delegatedUtc: new Date().toISOString() });
      };
      bind(active, heldBound);
      const peer = a.claim(spec("peer"), held.identity, held.ownerBoot); bind(peer, peerBound);
      if (terminalPeer) a.complete(peer, { id: peer.id, target: peer.spec.target, status: "completed",
        output: "peer finished", finishedUtc: "2026-12-21T23:59:59.000Z" });
      a.markStalled(active.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
      const proof = successfulTurn(store, "working", identity(), "2026-12-22T00:00:01.000Z");
      expect(a.claimReauthProof(a.get(active.id)!, proof.id)).toBe(false);
      expect(a.get(active.id)).toMatchObject({ state: "suspended", automaticReauthProof: null });
      expect(acceptReauthWait(a, active.id)).toBeNull();
  });

  it.each([
    ["dispatch", false], ["dispatch", true], ["schedule", false], ["schedule", true],
    ["inbound", false], ["inbound", true],
  ] as const)("allows a proven %s request after an earlier settled task; held bound=%s", (source, bound) => {
    const { store, a, held } = waiting(source);
    expect(acceptReauthWait(a, held.id)).not.toBeNull();
    const active = a.claim(held.spec, held.identity, held.ownerBoot, source);
    a.bind(active, "shared-acp"); a.startPrompt(active);
    expect(a.recordSubmission(active, { ...newSubmissionEvidence("shared-acp"),
      intendedUtc: "2026-12-21T23:59:59.000Z", rpcInvokedUtc: "2026-12-21T23:59:59.000Z",
      phase: "rpc_invoked", outcome: "failed",
    })).toBe(true);
    if (bound) a.recordRemoteRecovery(active, { version: 1, location: "fixture", slot: 7,
      submissionId: active.id, acpSessionId: "shared-acp", delegatedUtc: "2026-12-21T23:59:59.000Z" });
    const peer = a.claim(spec("earlier-settled"), held.identity, held.ownerBoot);
    a.bind(peer, "shared-acp"); a.startPrompt(peer);
    expect(a.recordSubmission(peer, { ...newSubmissionEvidence("shared-acp"),
      intendedUtc: "2026-12-21T23:59:57.000Z", rpcInvokedUtc: "2026-12-21T23:59:57.000Z",
      phase: "rpc_invoked", outcome: "completed",
    })).toBe(true);
    a.complete(peer, { id: peer.id, target: peer.spec.target, status: "completed",
      output: "earlier task finished", finishedUtc: "2026-12-21T23:59:58.000Z" });
    a.markStalled(active.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
    const proof = successfulTurn(store, "working", held.identity, "2026-12-22T00:00:01.000Z");
    expect(a.claimReauthProof(a.get(active.id)!, proof.id)).toBe(true);
    expect(acceptReauthWait(a, active.id)).not.toBeNull();
    expect(a.get(active.id)?.automaticReauthProof).toBe(proof.id);
  });

  it("does not consume proof after cancellation wins", () => {
    const { store, a, held } = waiting();
    const proof = successfulTurn(store, "working", identity(), "2026-12-22T00:00:01.000Z");
    expect(a.cancel(held.id)).toBe(true);
    expect(a.claimReauthProof(held, proof.id)).toBe(false);
    expect(acceptReauthWait(a, held.id)).toBeNull();
    expect(a.get(held.id)).toMatchObject({ state: "cancelled", automaticReauthProof: null });
  });

  it.each(["other agent", "other host", "unsubmitted"])("does not count an %s peer as shared submitted history", kind => {
    const { store, a, held } = waiting();
    expect(acceptReauthWait(a, held.id)).not.toBeNull();
    const active = a.claim(held.spec, held.identity, held.ownerBoot);
    a.bind(active, "shared-acp"); a.startPrompt(active);
    const peer = a.claim(spec("peer"), identity(kind === "other agent" ? "other" : "fixture",
      kind === "other host" ? "other-host" : "fixture"), held.ownerBoot);
    a.bind(peer, "shared-acp");
    if (kind !== "unsubmitted") a.startPrompt(peer);
    a.markStalled(active.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
    const proof = successfulTurn(store, "working", identity(), "2026-12-22T00:00:01.000Z");
    expect(a.claimReauthProof(a.get(active.id)!, proof.id)).toBe(true);
    expect(acceptReauthWait(a, active.id)).not.toBeNull();
  });
});

async function until(check: () => boolean) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() >= end) throw new Error("original parked attempt did not settle after proof");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

it("does not scan completed history on idle ticks or completion of another agent/host", async () => {
  const h = await savedSessionHost();
  const a = h.store.turnAttempts;
  a.registerOwner("park-owner");
  for (let i = 0; i < 40; i++) successfulTurn(h.store, `history-${i}`, identity("other", "other-host"),
    "2026-12-21T00:00:00.000Z", true, false);
  const held = ["claude", "codex", "agy", "copilot"].map(agent => {
    const task = a.claim(spec(`parked-${agent}`), identity(agent, "fixture"), "park-owner");
    a.markStalled(task.id, REAUTH_WAITING_TEXT, "2026-01-01T00:00:00.000Z");
    return a.get(task.id)!;
  });
  const orch = h.makeOrchestrator(h.makeRouter());
  const prepare = vi.spyOn((h.store as any).db, "prepare");
  const proofQueries = () => prepare.mock.calls.map(([sql]) => String(sql))
    .filter(sql => sql.startsWith("SELECT * FROM turn_attempts")
      && sql.includes("json_extract(outcome_json, '$.finishedUtc') > ?"));
  try {
    await orch.reconcileRemoteRecoveries();
    prepare.mockClear();
    for (let tick = 0; tick < 8; tick++) await orch.reconcileRemoteRecoveries();
    expect(proofQueries()).toHaveLength(0);

    successfulTurn(h.store, "unrelated", identity("other", "other-host"), "2026-12-22T00:00:01.000Z");
    await (orch as any).settleTrackedContinuations();
    expect(proofQueries()).toHaveLength(0);

    successfulTurn(h.store, "wrapper-only", held[0]!.identity, "2026-12-22T00:00:01.000Z", true, false);
    await (orch as any).settleTrackedContinuations();
    expect(proofQueries()).toHaveLength(1);
    expect(proofQueries().every(sql => sql.includes("AND id=?"))).toBe(true);
    const plan = (h.store as any).db.prepare(`EXPLAIN QUERY PLAN ${proofQueries()[0]}`)
      .all(held[0]!.stalledUtc, "wrapper-only") as Array<{ detail: string }>;
    expect(plan.some(row => row.detail.startsWith("SEARCH turn_attempts") && row.detail.includes("(id=?)"))).toBe(true);
    expect(a.get(held[0]!.id)?.automaticReauthProof).toBeNull();

    prepare.mockClear();
    const proof = successfulTurn(h.store, "genuine", held[0]!.identity, "2026-12-22T00:00:02.000Z");
    await (orch as any).settleTrackedContinuations();
    expect(a.get(held[0]!.id)?.automaticReauthProof).toBe(proof.id);
    expect(proofQueries()).toHaveLength(2); // discovery and transactional recheck
    expect(proofQueries().every(sql => sql.includes("AND id=?"))).toBe(true);
    for (const task of held.slice(1)) expect(a.get(task.id)?.automaticReauthProof).toBeNull();

    prepare.mockClear();
    for (let tick = 0; tick < 8; tick++) await orch.reconcileRemoteRecoveries();
    expect(proofQueries()).toHaveLength(0);
  } finally {
    orch.suspendForRestart();
    await (orch as any).settleTrackedContinuations();
    prepare.mockRestore();
    await h.close();
  }
}, 30_000);

it("counts a migrate_self as sign-in proof for the agent it moved to, not the one it left", async () => {
  const h = await savedSessionHost();
  const a = h.store.turnAttempts;
  a.registerOwner("park-owner");
  const moving = { kind: "migrate_self" as const, migration: { agent: "codex", model: "fixture-model",
    previousAgent: "claude", previousModel: "fixture-model", previousSessionId: "old-acp" } };
  const park = (id: string, agent: string, extra: Partial<DispatchSpec> = {}) => {
    const task = a.claim({ ...spec(id), ...extra }, identity(agent), "park-owner");
    a.markStalled(task.id, REAUTH_WAITING_TEXT, "2026-01-01T00:00:00.000Z");
    return task.id;
  };
  const onClaude = park("parked-claude", "claude"), onCodex = park("parked-codex", "codex");
  const heldMove = park("parked-migration", "claude", moving);
  const orch = h.makeOrchestrator(h.makeRouter());
  try {
    await orch.reconcileRemoteRecoveries();
    const proof = successfulTurn(h.store, "moved", identity("claude"), "2026-12-22T00:00:01.000Z",
      true, true, undefined, undefined, moving);
    await (orch as any).settleTrackedContinuations();
    expect(a.get(onCodex)?.automaticReauthProof).toBe(proof.id);
    expect(a.get(heldMove)?.automaticReauthProof).toBe(proof.id);
    expect(a.get(onClaude)?.automaticReauthProof).toBeNull();
  } finally {
    orch.suspendForRestart();
    await (orch as any).settleTrackedContinuations();
    await h.close();
  }
}, 30_000);

it("catches an offline completion at boot once and rechecks its proof by primary key", async () => {
  const h = await savedSessionHost();
  const a = h.store.turnAttempts;
  a.registerOwner("park-owner");
  const held = a.claim(spec("parked-at-boot"), identity("claude", "fixture"), "park-owner");
  a.markStalled(held.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
  const proof = successfulTurn(h.store, "offline-proof", held.identity, "2026-12-22T00:00:01.000Z");
  const orch = h.makeOrchestrator(h.makeRouter());
  const prepare = vi.spyOn((h.store as any).db, "prepare");
  const historyQueries = () => prepare.mock.calls.map(([sql]) => String(sql))
    .filter(sql => sql.startsWith("SELECT * FROM turn_attempts")
      && sql.includes("json_extract(outcome_json, '$.finishedUtc') > ?") && !sql.includes("AND id=?"));
  try {
    await orch.reconcileRemoteRecoveries();
    await (orch as any).settleTrackedContinuations();
    expect(a.get(held.id)?.automaticReauthProof).toBe(proof.id);
    expect(historyQueries()).toHaveLength(1);
    prepare.mockClear();
    for (let tick = 0; tick < 8; tick++) await orch.reconcileRemoteRecoveries();
    expect(historyQueries()).toHaveLength(0);
  } finally {
    orch.suspendForRestart();
    await (orch as any).settleTrackedContinuations();
    prepare.mockRestore();
    await h.close();
  }
}, 30_000);

it.each([
  ["locked", 0], ["unreachable", 0], ["requeue error", 0], ["locked", 1],
] as const)("keeps the original sign-in card usable after automatic refusal %s; action=%s", async (refusal, action) => {
  const h = await savedSessionHost({ authFailure: true, authExpired: true, authToolFirst: true });
  let target: "ready" | "locked" | "unreachable" = "ready";
  const replies: string[] = [];
  const orch = h.makeOrchestrator(h.makeRouter(), {
    sendChoiceCard: async (channel: unknown) => ({ channel, id: "original-auth-card" }),
    editChoiceCard: async () => {},
    getThreadLiveState: async () => {
      if (target === "unreachable") throw new Error("synthetic target unavailable");
      return { locked: target === "locked", archived: false };
    },
  });
  const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
    dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
  orch.setDispatchWatcher(watcher);
  const requeue = vi.spyOn(watcher, "requeueStale");
  const id = "proof-before-admission-refusal";
  try {
    await watcher.start();
    await enqueueDispatchSpec(h.root, { ...spec(id), target: h.record.channelRef,
      location: "fixture", prompt: "ONE-ORIGINAL-TASK", reportBack: false }, h.store.turnAttempts);
    await watcher.tick();
    const held = h.store.turnAttempts.get(id)!;
    const card = h.store.listOpenChoiceCards("discord", h.record.channelRef)
      .find(card => card.options.some(option => option.payload === `reauth-accept:${id}`))!;
    expect(card).toBeDefined();
    await fs.rm(path.join(h.root, "auth.failure"), { force: true });
    if (refusal === "requeue error") requeue.mockRejectedValueOnce(new Error("synthetic admission failure"));
    else target = refusal;
    const proof = successfulTurn(h.store, "independent-provider-reply", held.identity,
      new Date(Date.now() + 1).toISOString());
    await (orch as any).settleTrackedContinuations();
    expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: held.generation,
      automaticReauthProof: proof.id });
    expect(h.store.getChoiceCard(card.id)).toMatchObject({ status: "open", clickCount: 0 });
    successfulTurn(h.store, "another-independent-reply", held.identity, new Date(Date.now() + 2).toISOString());
    await (orch as any).settleTrackedContinuations();
    for (let tick = 0; tick < 3; tick++) { await orch.reconcileRemoteRecoveries(); await watcher.tick(); }
    expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(1);

    target = "ready";
    await (orch as any).handleChoiceCardInteraction({ kind: "button",
      channel: { platform: "discord", id: h.record.channelRef }, customId: makeChoiceCustomId(card.id, action),
      messageId: card.messageId, userId: "fixture-user", userName: "Fixture",
      deferUpdate: async () => {}, replyEphemeral: async () => {},
      followUpEphemeral: async (text: string) => { replies.push(text); } });
    await watcher.tick();
    await (orch as any).settleTrackedContinuations();
    await until(() => h.store.turnAttempts.get(id)?.state === (action === 0 ? "completed" : "cancelled"));
    expect(replies.join(" ")).not.toContain("not waiting for authentication");
    expect(h.store.getChoiceCard(card.id)?.clickCount).toBe(1);
    expect(h.store.turnAttempts.get(id)?.automaticReauthProof).toBe(proof.id);
    const prompts = (await h.requests()).filter(row => row.method === "session/prompt");
    expect(prompts).toHaveLength(action === 0 ? 2 : 1);
    if (action === 0) {
      expect(prompts[1].params.sessionId).toBe(prompts[0].params.sessionId);
      expect(prompts[1].params.prompt[0].text).toMatch(/^continue\n/);
      expect(prompts[1].params.prompt[0].text).toContain("> ONE-ORIGINAL-TASK");
    }
  } finally { watcher.stop(); await watcher.drain(); orch.suspendForRestart(); requeue.mockRestore(); await h.close(); }
}, 30_000);

it("retries an unavailable target after spending proof, then parks a second sign-in failure without another automatic try", async () => {
  const h = await savedSessionHost({ authFailure: true, authExpired: true, authToolFirst: true });
  let reachable = true;
  const orch = h.makeOrchestrator(h.makeRouter(), {
    getThreadLiveState: async () => {
      if (!reachable) throw new Error("synthetic target temporarily unreachable");
      return { locked: false, archived: false };
    },
  });
  const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
    dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
  orch.setDispatchWatcher(watcher);
  const id = "proof-target-recovery";
  (orch as any).config.SEAM_TURN_RESUME_ENABLED = true;
  try {
    await watcher.start();
    await enqueueDispatchSpec(h.root, { ...spec(id), target: h.record.channelRef,
      location: "fixture", prompt: "ORIGINAL-BEFORE-TARGET-OUTAGE", reportBack: false }, h.store.turnAttempts);
    await watcher.tick();
    const held = h.store.turnAttempts.get(id)!;
    expect(held).toMatchObject({ state: "suspended", promptStarted: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    reachable = false;
    const proof = successfulTurn(h.store, "proof-before-outage", held.identity, new Date(start + 1).toISOString());
    await (orch as any).settleTrackedContinuations();
    expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: held.generation,
      automaticReauthProof: proof.id, resumeLookupFailure: { waiting: true,
        cause: expect.stringContaining("synthetic target temporarily unreachable") } });
    expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(1);

    await fs.writeFile(path.join(h.root, "auth.failure"), "still requires sign-in");
    reachable = true;
    vi.setSystemTime(start + 60_000);
    await orch.reconcileRemoteRecoveries();
    await (orch as any).settleTrackedContinuations();
    await watcher.tick();
    await vi.waitFor(() => expect(h.store.turnAttempts.get(id)).toMatchObject({
      state: "suspended", generation: held.generation + 1, automaticReauthProof: proof.id,
      stalledReason: expect.stringContaining(REAUTH_WAITING_TEXT),
    }));
    const prompts = (await h.requests()).filter(row => row.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1].params.sessionId).toBe(prompts[0].params.sessionId);
    expect(prompts[1].params.prompt[0].text).toMatch(/^continue\n/);
    expect(prompts[1].params.prompt[0].text).toContain("> ORIGINAL-BEFORE-TARGET-OUTAGE");

    successfulTurn(h.store, "later-proof-after-second-auth-failure", held.identity,
      new Date(start + 60_001).toISOString());
    await (orch as any).settleTrackedContinuations();
    for (const minute of [2, 3, 16]) {
      vi.setSystemTime(start + minute * 60_000);
      await orch.reconcileRemoteRecoveries(); await orch.recoverWaitingTurns("fixture"); await watcher.tick();
      await (orch as any).settleTrackedContinuations();
    }
    expect(h.store.turnAttempts.get(id)).toMatchObject({ state: "suspended", generation: held.generation + 1,
      automaticReauthProof: proof.id, stalledReason: expect.stringContaining(REAUTH_WAITING_TEXT) });
    expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(2);
  } finally { vi.useRealTimers(); watcher.stop(); await watcher.drain(); orch.suspendForRestart(); await h.close(); }
}, 30_000);

it.each([false, true])("uses the existing native continuation once; auth fails again=%s", async failsAgain => {
  const h = await savedSessionHost({ authFailure: true, authExpired: true, authToolFirst: true });
  const orch = h.makeOrchestrator(h.makeRouter());
  const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts,
    dataDir: h.root, pollMs: 1_000_000, logger: pino({ level: "silent" }) });
  orch.setDispatchWatcher(watcher);
  const id = "original-sign-in-work";
  try {
    await watcher.start();
    await enqueueDispatchSpec(h.root, { ...spec(id), target: h.record.channelRef,
      location: "fixture", prompt: "ORIGINAL-REQUEST-ONLY-ONCE", reportBack: false }, h.store.turnAttempts);
    await watcher.tick();
    const held = h.store.turnAttempts.get(id)!;
    expect(held).toMatchObject({ state: "suspended", promptStarted: true });
    if (failsAgain) await fs.writeFile(path.join(h.root, "auth.failure"), "still requires sign-in");
    else await fs.rm(path.join(h.root, "auth.failure"), { force: true });
    // The independent provider-message observation is synthetic; continuation uses real sessiond/ACP.
    const proof = successfulTurn(h.store, "independent-proof", held.identity, new Date(Date.now() + 1).toISOString());
    await orch.reconcileRemoteRecoveries();
    await (orch as any).settleTrackedContinuations();
    await watcher.tick();
    await until(() => {
      const row = h.store.turnAttempts.get(id);
      return row?.generation === 2 && row.state === (failsAgain ? "suspended" : "completed");
    });
    const prompts = (await h.requests()).filter(row => row.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1].params.sessionId).toBe(prompts[0].params.sessionId);
    expect(prompts[1].params.prompt[0].text).toMatch(/^continue\n/);
    expect(prompts[1].params.prompt[0].text).toContain("> ORIGINAL-REQUEST-ONLY-ONCE");
    expect(h.store.turnAttempts.get(id)?.automaticReauthProof).toBe(proof.id);
    if (failsAgain) successfulTurn(h.store, "second-proof", held.identity, new Date(Date.now() + 1).toISOString());
    for (let tick = 0; tick < 4; tick++) {
      await orch.reconcileRemoteRecoveries(); await orch.recoverWaitingTurns("fixture"); await watcher.tick();
    }
    expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(2);
  } finally { watcher.stop(); await watcher.drain(); orch.suspendForRestart(); await h.close(); }
}, 30_000);
