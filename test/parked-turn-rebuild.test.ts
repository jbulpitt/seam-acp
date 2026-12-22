import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { parkedTurnAction, parkedTurnChoiceSpec, PARKED_REBUILD_NOTICE } from "../packages/core/src/core/parked-turn-card.js";
import { makeChoiceCustomId, type ChoiceCard } from "../packages/core/src/core/choice/types.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { visualConfig } from "./plugin-card-visuals-fixture.js";
import * as watchdog from "../packages/core/src/core/turn-watchdog.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const attemptId = "parked-rebuild";
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(platform: string, existing?: string) {
  const root = existing ?? mkdtempSync(path.join(tmpdir(), "seam-parked-rebuild-"));
  const store = new SessionStore(path.join(root, "seam.db"));
  const logger = pino({ level: "silent" });
  const profile = { id: "codex", displayName: "Fixture", defaultModel: "fixture-model",
    staticModels: [{ modelId: "fixture-model", name: "Fixture", contextLimit: 32_000 }],
    spawn() { throw new Error("a real provider must not run"); } } as any;
  const catalog = fixtureModelCatalog([profile]);
  const router = new SessionRouter({ store, logger, profiles: [profile], modelCatalog: catalog,
    defaultAgentId: "codex", defaultModel: "fixture-model", defaultCwd: root });
  const adapter = {
    isAllowedUser: () => true,
    getThreadLiveState: vi.fn(async () => ({ locked: false, archived: false })),
    getBotUserId: () => "seam",
    sendMessage: vi.fn(async () => ({ id: "notice" })),
    sendChoiceCard: vi.fn(async () => ({ id: "parked-card" })), editChoiceCard: vi.fn(async () => {}),
    sendPanel: vi.fn(async () => ({ id: "rebuild-panel" })), editPanel: vi.fn(async () => {}),
    fetchMessagePage: vi.fn(async () => ({ messages: [{ messageId: "1", timestampMs: 1_700_000_000_000,
      authorId: "owner", authorType: "human" as const, authorName: "Owner", content: "SYNTHETIC HISTORY",
      attachmentNames: [], hasEmbeds: false, hasComponents: false }], rawCount: 1,
      oldestRawId: "1", oldestRawTimestampMs: 1_700_000_000_000 })),
  };
  const orch = new Orchestrator({ store, router, modelCatalog: catalog, adapter: adapter as any, logger,
    renderer: {} as any, config: { ...visualConfig, DATA_DIR: root, REPOS_ROOT: root,
      REPO_EMOJIS: new Map(), TURN_TIMEOUT_SECONDS: 60, SEAM_TURN_RESUME_ENABLED: true,
      DISCORD_ALLOWED_USER_IDS: new Set(["owner", "guest"]), SEAM_CONFIG_ADMIN_USER_IDS: new Set(["owner"]),
      channelPresets: new Map(), threadPresets: new Map() } as any });
  const dispatch = vi.fn(async () => { throw new Error("the original prompt must not run"); });
  const watcher = new DispatchWatcher({ dataDir: root, attempts: store.turnAttempts, logger, onDispatch: dispatch });
  orch.setDispatchWatcher(watcher);
  if (!existing) {
    const now = new Date().toISOString();
    store.upsert({ id: `${platform}:worker`, platform, channelRef: "worker", parentRef: "parent",
      agentId: "codex", acpSessionId: "old-conversation", repoPath: root, configJson: "{}",
      createdUtc: now, updatedUtc: now });
    store.turnAttempts.registerOwner("fixture-owner");
    const attempt = store.turnAttempts.claim({ id: attemptId, target: "worker", targetPlatform: platform,
      kind: "wake", session: "live", prompt: "ORIGINAL_REPLAY_FORBIDDEN", createdUtc: now },
    executionIdentity({ agent: "codex", location: "local", session: "live", model: "fixture-model", cwd: root }), "fixture-owner");
    store.turnAttempts.bind(attempt, "old-conversation"); store.turnAttempts.startPrompt(attempt);
    store.turnAttempts.markStalled(attemptId, "session/load was refused");
  }
  const seed = vi.spyOn(orch as any, "seedNewSession").mockImplementation(async () => {
    expect(store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
    return "rebuilt-conversation";
  });
  const attach = vi.spyOn(orch as any, "attachCompactedSession");
  const prompt = vi.spyOn(orch, "injectTurn").mockImplementation(async () => { throw new Error("no replay"); });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true; watcher.stop(); orch.suspendForRestart(); await router.disposeAll(); store.close();
  };
  cleanup.push(close);
  if (!existing) cleanup.unshift(async () => { rmSync(root, { recursive: true, force: true }); });
  const post = async () => {
    await (orch as any).postParkedTurnNotice("worker", store.turnAttempts.get(attemptId), "session/load was refused");
    return store.listOpenChoiceCards(platform, "worker")[0]!;
  };
  return { root, store, router, orch, watcher, dispatch, adapter, seed, attach, prompt, post, close,
    record: () => store.get(`${platform}:worker`)! };
}

function click(card: ChoiceCard, action: "resume" | "cancel" | "rebuild", userId = "owner") {
  const index = card.options.findIndex(option => parkedTurnAction(option.payload)?.action === action);
  expect(index).toBeGreaterThanOrEqual(0);
  return { kind: "button", channel: { platform: card.platform, id: card.channelRef, parentId: "parent" },
    customId: makeChoiceCustomId(card.id, index), messageId: card.messageId, userId, userName: userId,
    deferUpdate: vi.fn(async () => {}), replyEphemeral: vi.fn(async (_content: string) => {}),
    followUpEphemeral: vi.fn(async (_content: string) => {}) };
}

describe.each(["discord", "google-chat"])("%s parked-card Rebuild", platform => {
  it("keeps Resume/Cancel and adds one disclosed Rebuild; cancellation precedes the real attach", async () => {
    const h = fixture(platform), card = await h.post();
    expect(card.options.map(option => parkedTurnAction(option.payload)?.action)).toEqual(["resume", "cancel", "rebuild"]);
    expect(card.body).toContain(PARKED_REBUILD_NOTICE);
    await (h.orch as any).handleChoiceCardInteraction(click(card, "rebuild"));
    expect(h.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
    expect(h.seed).toHaveBeenCalledOnce(); expect(h.attach).toHaveBeenCalledOnce();
    expect(h.attach).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "old-conversation",
      observedAtStart: "old-conversation", intent: "attach" }));
    expect(h.record().acpSessionId).toBe("rebuilt-conversation");
    expect(h.prompt).not.toHaveBeenCalled();
    await (h.orch as any).handleChoiceCardInteraction(click(card, "rebuild"));
    expect(h.seed).toHaveBeenCalledOnce();
  });

  it("waits for a running peer, preserves its runtime, and reads the binding after that peer finishes", async () => {
    const h = fixture(platform), card = await h.post();
    const entered = deferred(), release = deferred();
    const events: string[] = [];
    const runtime = { busy: true, lastActivityAtMs: Date.now(),
      getSessionInfo: () => ({ sessionId: h.record().acpSessionId }),
      dispose: vi.fn(async () => { events.push("dispose"); }), detach: vi.fn(async () => {}) };
    (h.router as any).runtimes.set(h.record().id, runtime);
    const peer = (h.orch as any).queueOnChannel((h.orch as any).queueChannelRef("worker", platform), async () => {
      events.push("peer started"); entered.resolve(); await release.promise;
      runtime.busy = false;
      h.store.compareAndSwapAcpSession(h.record().id, "old-conversation", "peer-conversation",
        { source: "test", cause: "earlier queued peer finished in a new conversation" });
      events.push("peer finished");
    });
    await entered.promise;
    h.seed.mockImplementationOnce(async () => { events.push("seed"); return "rebuilt-conversation"; });
    const evt = click(card, "rebuild");
    const action = (h.orch as any).handleChoiceCardInteraction(evt);
    cleanup.push(async () => { release.resolve(); await Promise.allSettled([peer, action]); });
    await vi.waitFor(() => expect(evt.followUpEphemeral).toHaveBeenCalled());
    expect(h.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
    expect(h.seed).not.toHaveBeenCalled(); expect(h.attach).not.toHaveBeenCalled();
    expect(runtime.dispose).not.toHaveBeenCalled();
    expect(evt.followUpEphemeral).toHaveBeenCalledWith("The rebuild will start when the current reply finishes.");
    release.resolve(); await Promise.all([peer, action]);
    expect(events).toEqual(["peer started", "peer finished", "seed", "dispose"]);
    expect(h.attach).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "peer-conversation",
      observedAtStart: "peer-conversation" }));
    expect(h.record().acpSessionId).toBe("rebuilt-conversation");
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it("holds a later inbound prompt until reconstruction attaches the new conversation", async () => {
    const h = fixture(platform), card = await h.post();
    const entered = deferred(), release = deferred();
    const events: string[] = [];
    h.seed.mockImplementationOnce(async () => {
      events.push("seed started"); entered.resolve(); await release.promise;
      events.push("seed finished"); return "rebuilt-conversation";
    });
    // Keep actual inbound admission/FIFO and attachment; replace only agent execution.
    const execute = vi.spyOn(h.orch as any, "handleIncomingMessageInner").mockImplementation(async () => {
      events.push(`prompt on ${h.record().acpSessionId}`);
    });
    const action = (h.orch as any).handleChoiceCardInteraction(click(card, "rebuild"));
    await entered.promise;
    const later = (h.orch as any).handleIncomingMessage({ messageId: "later-prompt", channel: {
      platform, id: "worker", parentId: "parent" }, authorId: "owner", authorIsBot: false, text: "SYNTHETIC NEXT PROMPT" });
    cleanup.push(async () => { release.resolve(); await Promise.allSettled([action, later]); });
    await vi.waitFor(() => expect(h.store.getInbound("later-prompt")).toMatchObject({ messageId: "later-prompt" }));
    await new Promise(resolve => setImmediate(resolve));
    expect(execute).not.toHaveBeenCalled(); expect(h.attach).not.toHaveBeenCalled();
    release.resolve(); await Promise.all([action, later]);
    expect(events).toEqual(["seed started", "seed finished", "prompt on rebuilt-conversation"]);
    expect(h.attach).toHaveBeenCalledOnce(); expect(execute).toHaveBeenCalledOnce();
    expect(h.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
  });

  it.each(["watchdog", "epoch", "epoch-watchdog"] as const)("drops a late seed after %s release without attaching or reporting twice", async mode => {
    const h = fixture(platform), card = await h.post();
    const seedEntered = deferred(), releaseSeed = deferred(), nextEntered = deferred(), releaseNext = deferred();
    const nextRuntime = { busy: true, lastActivityAtMs: Date.now(),
      getSessionInfo: () => ({ sessionId: "old-conversation" }),
      cancel: vi.fn(async () => { releaseNext.resolve(); }),
      dispose: vi.fn(async () => {}), detach: vi.fn(async () => {}) };
    const abort = vi.spyOn(h.router, "abortTurn");
    if (mode.includes("watchdog")) {
      const original = watchdog.turnWatchdogTimeoutMs;
      const timeout = vi.spyOn(watchdog, "turnWatchdogTimeoutMs").mockImplementation(original).mockReturnValueOnce(250);
      cleanup.push(async () => { timeout.mockRestore(); });
    }
    h.seed.mockImplementationOnce(async () => {
      seedEntered.resolve(); await releaseSeed.promise; return "late-conversation";
    });
    const reconstruction = vi.spyOn(h.orch as any, "reconstructSessionFromDiscord");
    const execute = vi.spyOn(h.orch as any, "handleIncomingMessageInner").mockImplementation(async () => {
      (h.router as any).runtimes.set(h.record().id, nextRuntime);
      nextEntered.resolve(); await releaseNext.promise; nextRuntime.busy = false;
    });
    const evt = click(card, "rebuild");
    const action = (h.orch as any).handleChoiceCardInteraction(evt) as Promise<void>;
    void action.catch(() => {});
    let later: Promise<void> | undefined, lateSeed: Promise<unknown> | undefined;
    cleanup.push(async () => {
      releaseSeed.resolve(); releaseNext.resolve();
      await Promise.allSettled([action, later, lateSeed]);
    });
    await seedEntered.promise;
    lateSeed = reconstruction.mock.results[0]!.value;
    void lateSeed?.catch(() => {});
    const queueRef = (h.orch as any).queueChannelRef("worker", platform);
    const epoch = (h.orch as any).queueEpoch(queueRef);
    if (mode !== "watchdog") (h.orch as any).advanceChannelQueueEpoch(queueRef);
    later = (h.orch as any).handleIncomingMessage({ messageId: `after-${mode}`, channel: {
      platform, id: "worker", parentId: "parent" }, authorId: "owner", authorIsBot: false, text: "SYNTHETIC NEXT REPLY" });
    await nextEntered.promise;
    if (mode.includes("watchdog")) {
      await action.catch(() => {});
      expect((h.orch as any).queueEpoch(queueRef)).toBe(epoch + (mode === "watchdog" ? 0 : 1));
      expect(evt.followUpEphemeral).toHaveBeenCalledOnce();
    }
    expect(execute).toHaveBeenCalledOnce();
    if (mode === "epoch-watchdog") expect(abort).not.toHaveBeenCalled();
    releaseSeed.resolve(); await lateSeed?.catch(() => {}); await action.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    expect(h.attach).not.toHaveBeenCalled();
    expect(h.record().acpSessionId).toBe("old-conversation");
    expect(h.router.getRuntime(h.record().id)).toBe(nextRuntime);
    expect(nextRuntime.dispose).not.toHaveBeenCalled(); expect(nextRuntime.busy).toBe(true);
    expect(nextRuntime.cancel).not.toHaveBeenCalled();
    expect(evt.followUpEphemeral).toHaveBeenCalledOnce();
    const result = evt.followUpEphemeral.mock.calls[0]![0];
    expect(result).toContain("The attempt was stopped"); expect(result).toContain("dropped");
    expect(result).toContain("old conversation"); expect(result).toContain("/seamadmin rebuild");
    if (mode.includes("watchdog")) expect(result).toContain("took too long");
    expect(h.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
    expect(h.prompt).not.toHaveBeenCalled();
    releaseNext.resolve(); await later;
  });

  it("does not reconstruct when the existing cancellation path refuses", async () => {
    const h = fixture(platform), card = await h.post();
    vi.spyOn(h.watcher, "listStaleRunning").mockResolvedValueOnce([]);
    const evt = click(card, "rebuild");
    await (h.orch as any).handleChoiceCardInteraction(evt);
    expect(h.store.turnAttempts.get(attemptId)?.state).toBe("suspended");
    expect(h.seed).not.toHaveBeenCalled(); expect(h.attach).not.toHaveBeenCalled();
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining("No resumable turn"));
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining("/seam workflows"));
    expect(h.store.getChoiceCard(card.id)?.status).not.toBe("open");
    const row = (await (h.orch as any).collectInterruptedRows("worker")).find((entry: { id: string }) => entry.id === attemptId);
    expect(row.actions).toEqual(["resume", "cancel"]);
    expect(await (h.orch as any).performWorkflowAction("resume", attemptId, "worker")).toContain("Continuation requested");
    expect(await (h.orch as any).performWorkflowAction("cancel", attemptId, "worker")).toContain("Cancelled");
    expect(h.seed).not.toHaveBeenCalled(); expect(h.attach).not.toHaveBeenCalled();
  });

  it("keeps the old conversation and shows the cause when reconstruction fails after cancellation", async () => {
    const h = fixture(platform), card = await h.post();
    h.seed.mockImplementationOnce(async () => {
      expect(h.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
      throw new Error("synthetic history seed unavailable");
    });
    const evt = click(card, "rebuild"); await (h.orch as any).handleChoiceCardInteraction(evt);
    expect(h.record().acpSessionId).toBe("old-conversation");
    expect(h.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
    expect(h.attach).not.toHaveBeenCalled(); expect(h.prompt).not.toHaveBeenCalled();
    const notice = evt.followUpEphemeral.mock.calls.map(call => call[0]).join("\n");
    expect(notice).toContain("The attempt was stopped"); expect(notice).toContain("synthetic history seed unavailable");
    expect(notice).toContain("still has its old conversation"); expect(notice).toContain("/seamadmin rebuild tries again");
  });

  it("a store/controller reopen after cancellation cannot resume the attempt; explicit retry uses the real attach", async () => {
    const h = fixture(platform), card = await h.post();
    const cancel = h.orch.cancelTurnManually.bind(h.orch);
    vi.spyOn(h.orch, "cancelTurnManually").mockImplementation(async (...args) => {
      await cancel(...args); throw new Error("synthetic controller cut after durable cancellation");
    });
    await (h.orch as any).handleChoiceCardInteraction(click(card, "rebuild"));
    expect(h.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
    expect(h.seed).not.toHaveBeenCalled(); expect(h.attach).not.toHaveBeenCalled();
    await h.close();
    const next = fixture(platform, h.root);
    const resume = vi.spyOn(next.orch as any, "continueSuspendedTurn");
    await next.orch.recoverInterruptedTurns();
    await next.watcher.start(); await next.watcher.tick(); next.watcher.stop();
    expect(next.record().acpSessionId).toBe("old-conversation");
    expect(next.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
    expect(resume).not.toHaveBeenCalled(); expect(next.seed).not.toHaveBeenCalled(); expect(next.prompt).not.toHaveBeenCalled();
    expect(next.dispatch).not.toHaveBeenCalled();
    await next.orch.rebuildThreadFromDiscord(next.record());
    expect(next.attach).toHaveBeenCalledOnce(); expect(next.record().acpSessionId).toBe("rebuilt-conversation");
    expect(next.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
  });

  it("refuses a non-admin without consuming the card or stopping work", async () => {
    const h = fixture(platform), card = await h.post();
    const cancel = vi.spyOn(h.orch, "cancelTurnManually");
    const evt = click(card, "rebuild", "guest"); await (h.orch as any).handleChoiceCardInteraction(evt);
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining("admin-only"));
    expect(cancel).not.toHaveBeenCalled(); expect(h.seed).not.toHaveBeenCalled();
    expect(h.store.getChoiceCard(card.id)?.clickCount).toBe(0);
  });

  it("attaches only to the conversation seen at the click, preserving a later rebind", async () => {
    const h = fixture(platform), card = await h.post();
    h.seed.mockImplementationOnce(async () => {
      expect(h.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
      expect(h.store.compareAndSwapAcpSession(h.record().id, "old-conversation", "newer-conversation",
        { source: "test", cause: "another binding won during reconstruction" })).toBe(true);
      return "rebuilt-conversation";
    });
    const evt = click(card, "rebuild"); await (h.orch as any).handleChoiceCardInteraction(evt);
    expect(h.attach).toHaveBeenCalledOnce(); expect(h.record().acpSessionId).toBe("newer-conversation");
    expect(h.prompt).not.toHaveBeenCalled();
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining("The thread's conversation has changed"));
  });

  it("uses the existing publisher again after a first card send fails", async () => {
    const h = fixture(platform);
    h.adapter.sendChoiceCard.mockRejectedValueOnce(new Error("synthetic platform POST failure"));
    await expect(h.post()).rejects.toThrow("synthetic platform POST failure");
    const card = await h.post();
    expect(card.messageId).toBe("parked-card"); expect(h.adapter.sendChoiceCard).toHaveBeenCalledTimes(2);
    expect(h.store.listOpenChoiceCards(platform, "worker")).toHaveLength(1);
  });

  it("an older Rebuild cannot cancel or rebuild a newer generation, including an inventory race", async () => {
    const h = fixture(platform), card = await h.post();
    const old = h.store.turnAttempts.get(attemptId)!;
    vi.spyOn(h.orch as any, "liveTurnInventory").mockImplementationOnce(async () => {
      h.store.turnAttempts.claim(old.spec, old.identity, "fixture-owner");
      h.store.turnAttempts.markStalled(attemptId, "a new generation is suspended"); return [];
    });
    const evt = click(card, "rebuild"); await (h.orch as any).handleChoiceCardInteraction(evt);
    expect(h.store.turnAttempts.get(attemptId)).toMatchObject({ state: "suspended", generation: old.generation + 1 });
    expect(h.seed).not.toHaveBeenCalled(); expect(h.attach).not.toHaveBeenCalled();
    expect(evt.followUpEphemeral).toHaveBeenCalledWith(expect.stringContaining("finished or changed"));
  });

  it.each(["resume", "cancel"] as const)("a saved two-button %s still uses its existing operation", async action => {
    const h = fixture(platform);
    const posted = await (h.orch as any).publishChoiceCard(h.record(),
      parkedTurnChoiceSpec(attemptId, "saved notice", { resume: "Resume", cancel: "Cancel" }));
    const card = h.store.getChoiceCard(posted.choiceId)!;
    await h.close();
    const next = fixture(platform, h.root);
    (next.orch as any).config.SEAM_TURN_RESUME_ENABLED = false;
    await next.orch.recoverInterruptedTurns();
    expect(next.store.listOpenChoiceCards(platform, "worker")[0]!.id).toBe(card.id);
    expect(next.store.getChoiceCard(card.id)!.options).toHaveLength(2);
    expect(next.adapter.sendChoiceCard).not.toHaveBeenCalled();
    const resume = vi.spyOn(next.watcher, "requeueStale");
    await (next.orch as any).handleChoiceCardInteraction(click(card, action));
    expect(next.seed).not.toHaveBeenCalled(); expect(next.attach).not.toHaveBeenCalled();
    if (action === "resume") expect(resume).toHaveBeenCalledWith(attemptId, true);
    else expect(next.store.turnAttempts.get(attemptId)?.state).toBe("cancelled");
  });

  it("does not offer Rebuild for isolated or sign-in work", async () => {
    const h = fixture(platform);
    const prior = h.store.turnAttempts.get(attemptId)!;
    const isolatedId = "isolated-rebuild";
    h.store.turnAttempts.claim({ ...prior.spec, id: isolatedId, session: "isolated" },
      executionIdentity({ agent: "codex", location: "local", session: "isolated", model: "fixture-model", cwd: h.root }), "fixture-owner");
    h.store.turnAttempts.markStalled(isolatedId, "isolated failure");
    await (h.orch as any).postParkedTurnNotice("worker", h.store.turnAttempts.get(isolatedId), "isolated failure");
    const isolated = h.store.listOpenChoiceCards(platform, "worker")[0]!;
    expect(isolated.options.some(option => parkedTurnAction(option.payload)?.action === "rebuild")).toBe(false);
    h.store.turnAttempts.markStalled(attemptId, "reauth-waiting: provider sign-in required");
    await (h.orch as any).notifyParkedTurn(h.store.turnAttempts.get(attemptId));
    expect(h.adapter.sendChoiceCard).toHaveBeenCalledOnce();
  });
});
