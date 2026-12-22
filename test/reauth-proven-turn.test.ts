import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { newSubmissionEvidence } from "../packages/core/src/agents/submission-evidence.js";
import { acceptReauthWait, REAUTH_WAITING_TEXT } from "../packages/core/src/core/reauth-negotiation.js";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { pino } from "pino";

const stores: SessionStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const spec = (id: string) => ({ id, target: id, prompt: "original request", session: "live" as const,
  kind: "wake" as const, createdUtc: new Date().toISOString() });
const identity = (agent = "fixture", location = "fixture") => executionIdentity({ agent, location });
function successfulTurn(store: SessionStore, id: string, who: string, finished: string, submitted = true) {
  const a = store.turnAttempts;
  a.registerOwner("proof-owner");
  const proof = a.claim(spec(id), who, "proof-owner");
  a.bind(proof, `acp-${id}`); a.startPrompt(proof);
  if (submitted) a.recordSubmission(proof, { ...newSubmissionEvidence(`acp-${id}`),
    outcome: "completed", phase: "rpc_invoked", rpcInvokedUtc: finished, finishedUtc: finished });
  a.complete(proof, { id, target: id, status: "completed", output: "actual synthetic result", finishedUtc: finished });
  return proof;
}
function waiting() {
  const store = new SessionStore(":memory:"); stores.push(store);
  const a = store.turnAttempts; a.registerOwner("park-owner");
  const held = a.claim(spec("parked"), identity(), "park-owner");
  a.markStalled(held.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
  return { store, a, held: a.get(held.id)! };
}

describe("completed-turn sign-in proof", () => {
  it.each(["wrong agent", "wrong host", "older turn", "no provider submission"])("does not confirm from %s", kind => {
    const { store, a, held } = waiting();
    successfulTurn(store, "unrelated", identity(kind === "wrong agent" ? "other" : "fixture",
      kind === "wrong host" ? "other-host" : "fixture"),
      kind === "older turn" ? "2026-12-21T23:59:59.000Z" : "2026-12-22T00:00:01.000Z",
      kind !== "no provider submission");
    expect(a.successfulReauthProof(held)).toBeNull();
    expect(a.get(held.id)).toMatchObject({ state: "suspended", automaticReauthProof: null });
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

  it("retains the consumed proof after reopening the durable store", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "seam-auth-proof-"));
    const file = path.join(dir, "store.db");
    let store = new SessionStore(file);
    try {
      const a = store.turnAttempts; a.registerOwner("park-owner");
      const held = a.claim(spec("parked"), identity(), "park-owner");
      a.markStalled(held.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
      successfulTurn(store, "working", identity(), "2026-12-22T00:00:01.000Z");
      expect(a.claimReauthProof(a.get(held.id)!, "working")).toBe(true);
      store.close(); store = new SessionStore(file);
      expect(store.turnAttempts.get(held.id)?.automaticReauthProof).toBe("working");
      expect(store.turnAttempts.successfulReauthProof(store.turnAttempts.get(held.id)!)).toBeNull();
      expect(acceptReauthWait(store.turnAttempts, held.id)).not.toBeNull();
    } finally { store.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });

  it("leaves shared submitted histories parked without consuming proof", () => {
    const { store, a, held } = waiting();
    expect(acceptReauthWait(a, held.id)).not.toBeNull();
    const active = a.claim(held.spec, held.identity, held.ownerBoot);
    const bind = (request: typeof active) => {
      a.bind(request, "shared-acp"); a.startPrompt(request);
      a.recordRemoteRecovery(request, { version: 1, location: "fixture", slot: 7,
        submissionId: request.id, acpSessionId: "shared-acp", delegatedUtc: new Date().toISOString() });
    };
    bind(active);
    const peer = a.claim(spec("peer"), held.identity, held.ownerBoot); bind(peer);
    a.markStalled(active.id, REAUTH_WAITING_TEXT, "2026-12-22T00:00:00.000Z");
    const proof = successfulTurn(store, "working", identity(), "2026-12-22T00:00:01.000Z");
    expect(a.claimReauthProof(a.get(active.id)!, proof.id)).toBe(false);
    expect(a.get(active.id)).toMatchObject({ state: "suspended", automaticReauthProof: null });
  });
});

async function until(check: () => boolean) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() >= end) throw new Error("original parked attempt did not settle after proof");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

it.each([false, true])("uses the existing native continuation once; auth fails again=%s", async failsAgain => {
  const h = await savedSessionHost({ authFailure: true, authExpired: true, authOutputFirst: true });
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
    // Boundary fixture records a different completed provider turn; original continuation is real sessiond/ACP.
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
    expect(prompts[1].params.prompt[0].text).not.toContain("ORIGINAL-REQUEST-ONLY-ONCE");
    expect(h.store.turnAttempts.get(id)?.automaticReauthProof).toBe(proof.id);
    if (failsAgain) successfulTurn(h.store, "second-proof", held.identity, new Date(Date.now() + 1).toISOString());
    for (let tick = 0; tick < 4; tick++) {
      await orch.reconcileRemoteRecoveries(); await orch.recoverWaitingTurns("fixture"); await watcher.tick();
    }
    expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(2);
  } finally { watcher.stop(); await watcher.drain(); orch.suspendForRestart(); await h.close(); }
}, 30_000);
