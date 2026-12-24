// Queue mode must not hold a message behind a turn that only a person can move.
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { writeLiveMarker } from "../packages/core/src/core/dispatch/turn-resume.js";
import * as owners from "../packages/core/src/core/dispatch/process-owner.js";
import { acceptReauthWait, ReauthParked, reauthStalledReason } from "../packages/core/src/core/reauth-negotiation.js";
import { userQueueFixture } from "./helpers/user-message-queue.js";

type Harness = Awaited<ReturnType<typeof userQueueFixture>>;
const fixtures: Harness[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) await fixture.close();
  vi.restoreAllMocks();
});
const wait = (check: () => void) => vi.waitFor(check, { timeout: 2000, interval: 10 });
const pending = (h: Harness) => h.store.getParkedByChannel(h.channel.platform, h.channel.id);

async function fixture(platform: string, config: Record<string, unknown> = {}) {
  const h = await userQueueFixture(platform, false, { config: { SEAM_MIDTURN_REPLY_MODE: "queue", ...config } });
  fixtures.push(h);
  return h;
}

/** The earlier boot registered its process, which has since exited. */
function exitedBoot(h: Harness) {
  const current = owners.processOwner()!;
  const spy = vi.spyOn(owners, "processOwner").mockReturnValue({ ...current, start: "0" });
  h.store.turnAttempts.registerOwner("previous-boot");
  spy.mockRestore();
}
/** An admitted message whose turn sent its prompt in an earlier boot, as the store holds it. */
async function earlierTurn(h: Harness) {
  const now = new Date().toISOString();
  h.store.admitInbound({ messageId: "earlier", platform: h.channel.platform, channelRef: h.channel.id,
    sessionRecordId: h.record.id, authorId: "42", text: "PARKED", createdUtc: now });
  h.store.claimInbound("earlier", 0, now);
  exitedBoot(h);
  const attempt = h.store.turnAttempts.claim({ id: "inbound-earlier", target: h.channel.id, prompt: "PARKED",
    session: "live", kind: "parked", createdUtc: now }, "fixture", "previous-boot", "inbound");
  h.store.turnAttempts.bind(attempt, "same-acp");
  h.store.turnAttempts.startPrompt(attempt);
  await writeLiveMarker(h.dir, { id: attempt.id, kind: "live", channelRef: h.channel.id, sessionRecordId: h.record.id,
    inboundMessageId: "earlier", acpSessionId: "same-acp", startedUtc: now, promptStarted: true });
  return attempt;
}
/** A fired batch whose turn sent its prompt in an earlier boot. It has no inbound row of its own. */
function earlierBatchTurn(h: Harness) {
  exitedBoot(h);
  const attempt = h.store.turnAttempts.claim({ id: "parked-earlier", target: h.channel.id, targetPlatform: h.channel.platform,
    prompt: "BATCH", session: "live", kind: "parked", createdUtc: new Date().toISOString() }, "fixture", "previous-boot");
  h.store.turnAttempts.bind(attempt, "same-acp");
  h.store.turnAttempts.startPrompt(attempt);
  return attempt;
}
const suspend = (h: Harness) => h.store.turnAttempts.suspend("inbound-earlier", "previous-boot");
const state = (h: Harness) => ({ attempt: h.store.turnAttempts.get("inbound-earlier")!.state,
  row: h.store.getInbound("earlier")!.state });

async function queueBehind(h: Harness, text: string) {
  await h.command("q", "queue", text);
  await wait(() => expect(pending(h)?.prompt).toBe(text));
  expect(h.prompts).toHaveLength(0);
}
async function runFiredBatch(h: Harness) {
  await wait(() => expect(h.store.turnAttempts.list("pending").some(a => a.spec.kind === "parked")).toBe(true));
  await h.watcher.tick();
  await wait(() => expect(h.prompts).toHaveLength(1));
}
async function expectTakeover(h: Harness) {
  await h.message("next", "NEXT");
  await wait(() => expect(h.prompts).toHaveLength(1));
  expect(h.prompts[0]).toContain("NEXT");
  expect(pending(h)).toBeNull();
  expect(state(h)).toEqual({ attempt: "cancelled", row: "completed" });
}
function replaceSession(h: Harness) {
  (h.router as any).store = h.store;
  return h.router.invalidate(h.record.id, { clearAcpSession: true, operatorIntent: "replace-session",
    bindingChange: { source: "test", cause: "agent switch" } });
}

describe.each(["discord", "google-chat"])("%s queue mode and turns waiting for a person", platform => {
  it("replaces a turn parked on sign-in and retires its card", async () => {
    const h = await fixture(platform);
    (h.output as any).sendChoiceCard = vi.fn(async (channel: unknown) => ({ channel, id: "signin-card" }));
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", reauthStalledReason({ errorKind: "auth_required" }));
    await (h.host as any).postReauthCard(h.channel.id, "inbound-earlier", { errorKind: "auth_required" });
    expect(h.store.listOpenChoiceCards(platform, h.channel.id)).toHaveLength(1);
    await expectTakeover(h);
    expect(h.store.listOpenChoiceCards(platform, h.channel.id)).toHaveLength(0);
  });

  it("replaces a batch turn parked on sign-in and retires its card (#1327)", async () => {
    const h = await fixture(platform);
    (h.output as any).sendChoiceCard = vi.fn(async (channel: unknown) => ({ channel, id: "signin-card" }));
    earlierBatchTurn(h);
    h.store.turnAttempts.markStalled("parked-earlier", reauthStalledReason({ errorKind: "auth_required" }));
    await (h.host as any).postReauthCard(h.channel.id, "parked-earlier", { errorKind: "auth_required" });
    expect(h.store.listOpenChoiceCards(platform, h.channel.id)).toHaveLength(1);
    await h.message("next", "NEXT");
    await wait(() => expect(h.prompts).toHaveLength(1));
    expect(h.store.turnAttempts.get("parked-earlier")!.state).toBe("cancelled");
    await wait(() => expect(h.store.listOpenChoiceCards(platform, h.channel.id)).toHaveLength(0));
  });

  /** A batch turn hits sign-in while a second batch waits behind it. */
  async function parkedWithBatchBehind() {
    const h = await fixture(platform);
    (h.output as any).sendChoiceCard = vi.fn(async (channel: unknown) => ({ channel, id: "signin-card" }));
    await h.message("active", "ACTIVE"); await h.began.promise;
    await h.command("q", "queue", "FIRST");
    let fail!: (error: Error) => void, reached!: () => void;
    const held = new Promise<void>(resolve => { reached = resolve; });
    h.runtime.prompt.mockImplementationOnce(async (text: string) => {
      h.prompts.push(text); reached();
      return new Promise<never>((_, reject) => { fail = reject; });
    });
    h.active.resolve();
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    const running = h.watcher.tick();
    await held;
    await h.command("q2", "queue", "SECOND");
    const first = h.store.turnAttempts.list("active")[0]!.id;
    fail(new ReauthParked({ action: "park", reason: "Authentication required",
      park: { errorKind: "auth_required" } }, new Error("Authentication required")));
    await running;
    await wait(() => expect(h.batchCard().panel.description).toContain("send another message to run this now"));
    expect(h.store.turnAttempts.list("pending")).toEqual([]);
    return { h, first };
  }
  /** Runs what was admitted until `count` prompts have been sent. */
  async function runUntil(h: Harness, count: number) {
    await vi.waitFor(async () => { await h.watcher.tick(); expect(h.prompts).toHaveLength(count); },
      { timeout: 4000, interval: 20 });
  }

  it("holds the next batch behind a batch turn waiting for sign-in, until a new message replaces it (#1327)", async () => {
    const { h, first } = await parkedWithBatchBehind();
    expect(pending(h)?.prompt).toBe("SECOND");
    await h.message("third", "THIRD");
    await runUntil(h, 3);
    expect(h.prompts[2]).toContain("SECOND\n\n---\n\nTHIRD");
    expect(h.store.turnAttempts.get(first)!.state).toBe("cancelled");
    await wait(() => expect(h.store.listOpenChoiceCards(platform, h.channel.id)).toHaveLength(0));
  });

  it("runs the held batch when the batch turn waiting for sign-in is cancelled (#1327)", async () => {
    const { h, first } = await parkedWithBatchBehind();
    // Let the parked turn finish completely, so none of its own hooks can start the batch for us.
    await wait(() => expect((h.host as any).channelQueueMeta.size).toBe(0));
    await (h.host as any).settleTrackedContinuations();
    await (h.host as any).performWorkflowAction("cancel", first, h.channel.id);
    await runUntil(h, 3);
    expect(h.prompts[2]).toContain("SECOND");
  });

  it("runs the held batch after the batch turn that signed in (#1327)", async () => {
    const { h, first } = await parkedWithBatchBehind();
    expect(acceptReauthWait(h.store.turnAttempts, first)).not.toBeNull();
    expect(await (h.host as any).continueSuspendedTurn(first, false, false)).toBeNull();
    await runUntil(h, 4);
    expect(h.prompts[2]).not.toContain("SECOND");
    expect(h.prompts[3]).toContain("SECOND");
    expect(h.store.turnAttempts.get(first)!.state).toBe("completed");
  });

  // Passes without any fix: a failed stop is caught, so the replacement is still reported.
  it("runs the waiting batch when the replaced agent fails to stop (#1327)", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", "owner registration is missing or unreadable");
    await queueBehind(h, "WAITS");
    const stop = vi.fn(async () => { throw new Error("stop failed"); });
    (h.router as any).runtimes.set(h.record.id, { getSessionInfo: () => undefined, dispose: stop });
    await replaceSession(h);
    expect(stop).toHaveBeenCalled();
    await runFiredBatch(h);
    expect(h.prompts[0]).toContain("WAITS");
  });

  // Passes without the fix too: only a batch turn that waits for a person may be replaced.
  it.each(["reconnecting", "held by its bridge"])("keeps a batch turn that is %s", async how => {
    const h = await fixture(platform);
    const attempt = earlierBatchTurn(h);
    if (how === "held by its bridge") {
      h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "remote", slot: 1,
        submissionId: "submission", acpSessionId: "same-acp", delegatedUtc: new Date().toISOString() });
    }
    h.store.turnAttempts.suspend("parked-earlier", "previous-boot");
    await h.message("next", "NEXT");
    await wait(() => expect(h.prompts).toHaveLength(1));
    expect(h.store.turnAttempts.get("parked-earlier")!.state).toBe("suspended");
  });

  it("replaces a turn suspended with Resume or Cancel", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", "owner registration is missing or unreadable");
    await expectTakeover(h);
  });

  it.each(["archived thread", "automatic resume off"])("replaces a turn not resumed at boot: %s", async cause => {
    const h = await fixture(platform, cause === "automatic resume off" ? { SEAM_TURN_RESUME_ENABLED: false } : {});
    await earlierTurn(h);
    suspend(h);
    if (cause === "archived thread") h.output.getThreadLiveState.mockResolvedValue({ locked: false, archived: true });
    await h.host.recoverInterruptedTurns();
    expect(h.store.turnAttempts.get("inbound-earlier")!.stalledReason).toContain("not resumed after a restart");
    h.output.getThreadLiveState.mockResolvedValue({ locked: false, archived: false });
    await expectTakeover(h);
  });

  it("replaces a signed-in turn that could not be resumed", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", reauthStalledReason({ errorKind: "auth_required" }));
    expect(acceptReauthWait(h.store.turnAttempts, "inbound-earlier")).not.toBeNull();
    // The thread moved to another conversation before the click, so the resume is refused.
    h.store.upsert({ ...h.store.get(h.record.id)!, acpSessionId: "other-acp" }, { source: "test", cause: "moved" });
    await (h.host as any).continueSuspendedTurn("inbound-earlier", false);
    await wait(() => expect(h.store.turnAttempts.get("inbound-earlier")!.stalledReason).toContain("different ACP session"));
    expect(h.prompts).toHaveLength(0);
    await expectTakeover(h);
  });

  it("replaces a signed-in turn that a restart did not resume", async () => {
    const h = await fixture(platform, { SEAM_TURN_RESUME_ENABLED: false });
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", reauthStalledReason({ errorKind: "auth_required" }));
    expect(acceptReauthWait(h.store.turnAttempts, "inbound-earlier")).not.toBeNull();
    await h.host.recoverInterruptedTurns();
    expect(h.store.turnAttempts.get("inbound-earlier")!.stalledReason).toContain("not resumed after a restart");
    await expectTakeover(h);
  });

  it("starts the waiting batch when the turn completes, before its row is settled", async () => {
    const h = await fixture(platform);
    const attempt = await earlierTurn(h);
    await h.message("next", "NEXT");
    await wait(() => expect(pending(h)?.prompt).toBe("NEXT"));
    expect(h.store.turnAttempts.complete(attempt, { id: attempt.id, target: h.channel.id, status: "completed",
      output: "done", finishedUtc: new Date().toISOString() })).toBe(true);
    expect(state(h)).toEqual({ attempt: "completed", row: "running" });
    expect(h.host.isChannelBusy(h.channel)).toBe(false);
    await runFiredBatch(h);
    expect(h.prompts[0]).toContain("NEXT");
  });

  it("says the running turn now needs a person, then runs the batch with the next message", async () => {
    const h = await fixture(platform);
    (h.output as any).sendChoiceCard = vi.fn(async (channel: unknown) => ({ channel, id: "signin-card" }));
    h.runtime.prompt.mockImplementationOnce(async text => {
      h.prompts.push(text);
      h.began.resolve();
      await h.active.promise;
      throw new ReauthParked({ action: "park", reason: "Authentication required",
        park: { errorKind: "auth_required" } }, new Error("Authentication required"));
    });
    await h.message("first", "WORKS");
    await h.began.promise;
    await h.message("next", "NEXT");
    await wait(() => expect(pending(h)?.prompt).toBe("NEXT"));
    expect(h.batchCard().panel.title).toBe("⏳ Waiting for the last reply to finish");
    h.active.resolve();
    await wait(() => expect(h.batchCard().panel.description).toContain("send another message to run this now"));
    await h.message("third", "THIRD");
    await wait(() => expect(h.store.turnAttempts.list("pending").some(a => a.spec.kind === "parked")).toBe(true));
    await h.watcher.tick();
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain("NEXT\n\n---\n\nTHIRD");
  });

  it("does not offer a new message where it would discard the batch", async () => {
    const h = await fixture(platform, { SEAM_MIDTURN_REPLY_MODE: "abort" });
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", reauthStalledReason({ errorKind: "auth_required" }));
    await queueBehind(h, "WAITS");
    await wait(() => expect(h.batchCard().panel.description).toContain("The reply ahead needs you"));
    expect(h.batchCard().panel.title).toBe("⏳ Waiting for you");
    expect(h.batchCard().panel.description).not.toContain("send another message");
  });

  it("replaces a turn whose thread turns out to be archived on a later lookup", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    suspend(h);
    h.output.getThreadLiveState.mockRejectedValue(new Error("temporary failure"));
    await h.host.recoverInterruptedTurns();
    expect(h.store.turnAttempts.get("inbound-earlier")).toMatchObject({ stalledReason: null, resumeLookupFailure: { waiting: true } });
    h.output.getThreadLiveState.mockResolvedValue({ locked: false, archived: true });
    (h.host as any).resumeLookupRetries.get("inbound-earlier").nextCheck = 0;
    (h.host as any).retryResumeLookups();
    await wait(() => expect(h.store.turnAttempts.get("inbound-earlier")!.stalledReason).toContain("not resumed after a restart"));
    h.output.getThreadLiveState.mockResolvedValue({ locked: false, archived: false });
    await expectTakeover(h);
  });

  it("does not take a finished turn beside a parked one for work in progress", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", reauthStalledReason({ errorKind: "auth_required" }));
    const now = new Date().toISOString();
    h.store.admitInbound({ messageId: "done", platform, channelRef: h.channel.id, sessionRecordId: h.record.id,
      authorId: "42", text: "DONE", createdUtc: now, preemptive: false });
    h.store.claimInbound("done", 0, now);
    const done = h.store.turnAttempts.claim({ id: "inbound-done", target: h.channel.id, prompt: "DONE",
      session: "live", kind: "parked", createdUtc: now }, "fixture", "previous-boot", "inbound");
    h.store.turnAttempts.bind(done, "done-acp");
    h.store.turnAttempts.startPrompt(done);
    h.store.turnAttempts.complete(done, { id: done.id, target: h.channel.id, status: "completed", output: "done", finishedUtc: now });
    expect(h.store.getInbound("done")!.state).toBe("running");
    await expectTakeover(h);
  });

  it("does not wait behind a message that failed during setup", async () => {
    const h = await fixture(platform);
    vi.spyOn(h.host as any, "bindThreadRecord").mockRejectedValueOnce(new Error("setup failed"));
    await h.message("broken", "FAILS");
    // The row is pending before the claim too, so wait for the thread to read as free.
    await wait(() => expect(h.host.isChannelBusy(h.channel)).toBe(false));
    expect(h.store.listInboundNonterminal(h.channel.id).map(row => row.state)).toEqual(["pending"]);
    await h.message("next", "NEXT");
    await wait(() => expect(h.prompts).toHaveLength(1));
    expect(h.prompts[0]).toContain("NEXT");
    expect(pending(h)).toBeNull();
  });

  it("does not replay a failed message after the batch queued behind it (#1327)", async () => {
    const h = await fixture(platform);
    let fail!: (error: Error) => void;
    const bind = vi.spyOn(h.host as any, "bindThreadRecord")
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    void h.message("broken", "FAILS").catch(() => {});
    await wait(() => expect(bind).toHaveBeenCalled());
    await queueBehind(h, "WAITS");
    fail(new Error("setup failed"));
    await runFiredBatch(h);
    expect(h.prompts[0]).not.toContain("FAILS");
    // A pending row is what the next boot replays.
    await wait(() => expect(h.store.listInboundNonterminal(h.channel.id).filter(row => row.state === "pending")).toEqual([]));
    // One message for the failure, in the topic the failed message came from.
    const notices = h.posted.filter(post => post.text?.includes("setup failed"));
    expect(notices.map(post => post.channel.id)).toEqual([platform === "google-chat" ? "home.topic-a" : h.channel.id]);
    expect(notices[0]!.text).toContain("couldn't start: setup failed");
  });

  it("does not count a row left behind by an earlier cancellation", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    const other = new SessionStore(path.join(h.dir, "seam.db")); // no listeners, as before this fix
    expect(other.turnAttempts.cancel("inbound-earlier")).toBe(true);
    other.close();
    expect(state(h)).toEqual({ attempt: "cancelled", row: "running" });
    expect(h.host.isChannelBusy(h.channel)).toBe(false);
    await h.message("next", "NEXT");
    await wait(() => expect(h.prompts).toHaveLength(1));
  });

  it("finishes the message and runs the waiting batch after the card's Cancel", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", "owner registration is missing or unreadable");
    await queueBehind(h, "WAITS");
    await (h.host as any).performWorkflowAction("cancel", "inbound-earlier", h.channel.id);
    expect(state(h)).toEqual({ attempt: "cancelled", row: "completed" });
    await runFiredBatch(h);
    expect(h.prompts[0]).toContain("WAITS");
  });

  it("finishes the message and runs the waiting batch after an agent switch", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", "owner registration is missing or unreadable");
    await queueBehind(h, "WAITS");
    await replaceSession(h);
    expect(state(h)).toEqual({ attempt: "cancelled", row: "completed" });
    await runFiredBatch(h);
    expect(h.prompts[0]).toContain("WAITS");
  });

  it("finishes the message after /seam cancel on a parked turn", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", reauthStalledReason({ errorKind: "auth_required" }));
    h.activeEnded.resolve(); // the fixture's abort waits for a running prompt; there is none
    await h.host.cancelChannel(h.channel);
    expect(state(h)).toEqual({ attempt: "cancelled", row: "completed" });
    expect(h.host.isChannelBusy(h.channel)).toBe(false);
  });

  it("keeps a waiting batch when a new message replaces the parked turn", async () => {
    const h = await fixture(platform);
    await earlierTurn(h);
    h.store.turnAttempts.markStalled("inbound-earlier", reauthStalledReason({ errorKind: "auth_required" }));
    await queueBehind(h, "WAITS");
    await h.message("next", "NEXT");
    await runFiredBatch(h);
    expect(h.prompts[0]).toContain("WAITS\n\n---\n\nNEXT");
    expect(state(h)).toEqual({ attempt: "cancelled", row: "completed" });
  });

  // Passes without the fix too: it guards against replacing work the bridge still holds.
  it.each(["disconnected", "silent past the watchdog"])("keeps a bridge-owned turn that is %s", async how => {
    const h = await fixture(platform);
    const attempt = await earlierTurn(h);
    expect(h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "remote", slot: 1,
      submissionId: "submission", acpSessionId: "same-acp", delegatedUtc: new Date().toISOString() })).toBe(true);
    suspend(h);
    if (how !== "disconnected") h.store.turnAttempts.markStalled(attempt.id, "the outcome is unknown");
    await h.message("next", "NEXT");
    await wait(() => expect(pending(h)?.prompt).toBe("NEXT"));
    expect(state(h)).toEqual({ attempt: "suspended", row: "running" });
    expect(h.prompts).toHaveLength(0);
  });
});
