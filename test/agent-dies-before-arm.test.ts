/** An agent that dies before its recovery arm is accepted gets the turn run again (#1480). */
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { scheduledOccurrenceKey } from "../packages/core/src/core/scheduled-prompts/occurrence-store.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

type Kind = "typed" | "dispatch" | "isolated";
const KINDS = ["typed", "dispatch", "isolated"] as const;

/** `dies` says which arms, counted from 1, find their agent dead. `hold` keeps restart delays waiting. */
async function host(dies: (arm: number) => boolean,
  options: { away?: boolean; hold?: boolean; unsaved?: "codex" | "claude" | "copilot"; beforeDeath?: () => void } = {}) {
  let slept = 0;
  const h = await savedSessionHost({ ...executables, promptGate: true, forgetsUnprompted: options.unsaved,
    models: ["fast", "slow"], recoverySleep: ms => {
    slept += ms;
    return options.hold ? new Promise<void>(() => {}) : new Promise<void>(resolve => setTimeout(resolve, 0));
  } });
  cleanups.push(() => h.close());
  simulateRetiredOwnerProcess();
  // The thread's first message: its session does not exist yet.
  if (options.unsaved) h.store.upsert({ ...h.record, acpSessionId: "" }, { source: "test", cause: "no session yet" });

  const killAgent = async () => {
    const pid = Number((await fs.readFile(`${h.root}/agent.pids`, "utf8")).trim().split("\n").at(-1));
    const alive = async () => (await h.client.listSlots()).health
      .filter(row => row.exitCode === undefined && row.signal === undefined).map(row => row.slot);
    const doomed = await alive();
    process.kill(pid, "SIGKILL");
    // Until sessiond has recorded the exit. Its replacement may already be running.
    await vi.waitFor(async () => expect((await alive()).filter(slot => doomed.includes(slot))).toEqual([]),
      { timeout: 10_000 });
  };
  const slots = h.slots as any;
  const arm = slots.armRecovery.bind(slots);
  let arms = 0;
  slots.armRecovery = async (...args: unknown[]) => {
    if (dies(++arms)) {
      options.beforeDeath?.();
      if (options.away) h.disconnectBridge();
      await killAgent();
      if (options.away) setTimeout(() => h.reconnectController(), 2_000);
    }
    return arm(...args);
  };

  const router = h.makeRouter();
  // The fixture's registry is empty, and an isolated run revokes its token as it ends.
  Object.assign((router as any).seamMcp.registry, { revokeSession: () => {} });
  const edits: string[] = [];
  const orch = h.makeOrchestrator(router, {
    sendPanel: async (channel: unknown) => ({ channel, id: "working-card" }),
    findMessageByNonce: async () => ({ status: "absent" }),
    editMessage: async (_message: unknown, text: string) => { edits.push(text); },
  });
  (orch as any).config.SEAM_TURN_RESUME_ENABLED = true;
  orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
    markSessionBridge: () => {}, defaultCwdForLocation: () => h.root, rpc: async () => ({}),
    get: () => ({ mux: h.mux, host: { workspaceRoot: h.root } }), mcpServersForBridgeSpawn: () => undefined } as any);
  await orch.loadPlugins();
  const watcher = createRuntimeDispatchWatcher({ attempts: h.store.turnAttempts, dataDir: h.root,
    logger: pino({ level: "silent" }) as any, resumeEnabled: true, pollMs: 200, runtime: orch as any });
  orch.setDispatchWatcher(watcher);
  cleanups.push(() => { watcher.stop(); orch.suspendForRestart(); });

  const channel = { platform: "discord", id: h.record.channelRef };
  /** A typed message that waits its turn. */
  const queueMessage = (text: string) => void (orch.handleIncomingMessage({ messageId: "1480-queued", channel,
    authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text,
    userMessageAction: "queue" } as any) as Promise<unknown>).catch(() => {});
  /** Runs a one-off occurrence now, and returns its attempt id. */
  function schedule(sessionMode: "live" | "isolated", own: { cwd?: string; model?: string } = {}) {
    const now = new Date().toISOString();
    const row = { id: "1480-schedule", platform: "discord", channelRef: h.record.channelRef, parentRef: null,
      name: "Fixture schedule", promptText: "ORIGINAL-WORK", cron: "0 0 1 1 *", timezone: "UTC",
      model: null, cwd: null, targetChannel: null, outputType: "messages" as const, sessionMode,
      catchupSeconds: 0, enabled: true, legacyAttachmentCount: 0, createdBy: "fixture-user",
      createdUtc: now, updatedUtc: now, lastRunUtc: null, lastStatus: null, nextRunUtc: null,
      pinnedSessionId: null, ...own };
    h.store.upsertScheduled(row);
    const key = scheduledOccurrenceKey(row.id, "2026-12-25T12:00:00.000Z");
    run = orch.runScheduledPrompt(row.id, key).catch(() => {});
    return key.id;
  }
  let run: Promise<unknown> | undefined;
  async function ownFolder() {
    const cwd = path.join(h.root, "own");
    await fs.mkdir(cwd);
    return cwd;
  }
  const sent = async (method: string) => (await h.requests()).filter(row => row.method === method);
  const models = async () => (await sent("session/set_config_option"))
    .filter(row => row.params.configId === "model").map(row => row.params.value);
  /** As `/seam config model` saves it. */
  function changeModel(model: string) {
    const record = h.store.get(h.record.id)!;
    h.store.upsert({ ...record, configJson: h.store.writeConfig({ ...h.store.readConfig(record), model }) });
  }
  async function start(kind: Kind, own: { cwd?: string; model?: string } = {}) {
    if (kind === "typed") {
      void (orch.handleIncomingMessage({ messageId: "1480-typed", channel, authorId: "fixture-user",
        authorName: "Fixture", authorIsBot: false, text: "ORIGINAL-WORK" } as any) as Promise<void>).catch(() => {});
      return "inbound-1480-typed";
    }
    await enqueueDispatchSpec(h.root, { id: "1480-dispatch", target: h.record.channelRef, prompt: "ORIGINAL-WORK",
      session: kind === "isolated" ? "isolated" : "live", kind: "handoff", stream: false,
      createdUtc: new Date().toISOString(), ...own }, h.store.turnAttempts);
    await watcher.start({ waitForInitialDispatches: false });
    return "1480-dispatch";
  }
  const prompts = async () => (await h.requests().catch(() => []))
    .filter(row => row.method === "session/prompt").map(row => row.params.prompt[0].text as string);
  const notices = () => [...h.notices.map(notice => notice.text), ...edits].filter(text => text.startsWith("⚠️"));
  const attempt = (id: string) => h.store.turnAttempts.get(id);
  const completed = (id: string) => vi.waitFor(
    () => expect(attempt(id)?.outcome).toMatchObject({ status: "completed" }), { timeout: 40_000 });
  const watch = () => watcher.start({ waitForInitialDispatches: false });
  return { h, orch, channel, start, watch, schedule, ownFolder, queueMessage, sent, prompts, notices, attempt,
    completed, ran: () => run, killAgent, models, changeModel, arms: () => arms, slept: () => slept };
}

describe.each(KINDS)("a %s turn whose agent dies before the arm", kind => {
  it.each(["connected", "away"] as const)("sends the original once (bridge %s)", async bridge => {
    const t = await host(arm => arm === 1, { away: bridge === "away" });
    await t.h.releasePrompt();
    const id = await t.start(kind);
    await t.completed(id);
    expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK")]);
    expect((await t.prompts())[0]).not.toMatch(/^continue\b/);
    expect(t.notices().join("\n")).toContain("Sending the message again");
  }, 60_000);

  it.each(["codex", "claude", "copilot"] as const)("sends it to a new session when %s never saved the first", async agent => {
    const t = await host(arm => arm === 1, { unsaved: agent });
    await t.h.releasePrompt();
    const id = await t.start(kind);
    await t.completed(id);
    const prompted = await t.sent("session/prompt");
    expect(prompted.map(row => row.params.prompt[0].text)).toEqual([expect.stringContaining("ORIGINAL-WORK")]);
    expect(t.attempt(id)?.acpSessionId).toBe(prompted[0].params.sessionId);
    expect(await t.sent("session/new")).toHaveLength(2);
    // An isolated session with no prompt is not worth a load.
    if (kind === "isolated") expect(await t.sent("session/load")).toEqual([]);
    // Nothing was in that conversation, so there is nothing to report as lost.
    expect(t.h.notices.map(notice => notice.text).join("\n")).not.toMatch(/conversation|no longer exists/i);
  }, 60_000);

  it("sends the original after a restart that came before the first send", async () => {
    const t = await host(arm => arm === 1);
    const turns = t.h.store.turnAttempts;
    const claim = turns.claim.bind(turns);
    vi.spyOn(turns, "claim").mockImplementationOnce((...args) => {
      // As the next boot finds it: a second generation, with no send on record.
      turns.suspend(claim(...args).id, args[2]);
      return claim(...args);
    });
    await t.h.releasePrompt();
    const id = await t.start(kind);
    await t.completed(id);
    expect(t.attempt(id)?.generation).toBeGreaterThan(2);
    expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK")]);
    expect((await t.prompts())[0]).not.toMatch(/^continue\b/);
  }, 60_000);
});

it.each(["typed", "dispatch"] as const)("runs the restarted %s turn before what was waiting behind it", async kind => {
  let second: Promise<unknown> | undefined;
  const t = await host(arm => arm === 1, { beforeDeath: () => {
    second = t.orch.dispatchInjectTurn({ id: "1480-second", target: t.h.record.channelRef, prompt: "SECOND-WORK",
      session: "live", kind: "handoff", stream: false, createdUtc: new Date().toISOString() });
  } });
  await t.h.releasePrompt();
  const id = await t.start(kind);
  await t.completed(id);
  await second;
  expect(await t.prompts()).toEqual([
    expect.stringContaining("ORIGINAL-WORK"), expect.stringContaining("SECOND-WORK")]);
}, 60_000);

describe("an arm that keeps finding its agent dead", () => {
  it("waits longer each time, and then the turn ends with the cause", async () => {
    const t = await host(() => true);
    const id = await t.start("typed");
    await vi.waitFor(() => expect(t.attempt(id)?.state).toBe("completed"), { timeout: 80_000 });
    expect(t.attempt(id)?.outcome).toMatchObject({ status: "failed",
      error: expect.stringContaining("exited before this message was sent") });
    expect(await t.prompts()).toEqual([]);
    expect(t.arms()).toBe(7);
    // 10s + 30s + 2m + 5m + 7m; the first restart does not wait.
    expect(t.slept()).toBe(880_000);
    expect(t.notices().at(-1)).toContain("Stopped after the agent stopped 7 times in a row");
  }, 120_000);

  it("tells an operator that a waiting dispatch will run", async () => {
    const t = await host(() => true, { hold: true });
    await t.h.releasePrompt();
    const id = await t.start("dispatch");
    await vi.waitFor(() => expect(t.notices().join("\n")).toContain("in 10 seconds"), { timeout: 40_000 });
    expect(await t.orch.resumeTurnManually(id)).toContain("waiting to restart its agent");
  }, 60_000);

  it.each(KINDS)("sends nothing for a %s turn cancelled during the wait", async kind => {
    const t = await host(() => true, { hold: true });
    await t.h.releasePrompt();
    const id = await t.start(kind);
    await vi.waitFor(() => expect(t.notices().join("\n")).toContain("in 10 seconds"), { timeout: 40_000 });
    await t.orch.cancelChannel(t.channel as any);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(t.attempt(id)?.state).toBe("cancelled");
    expect(t.arms()).toBe(2);
    expect(await t.prompts()).toEqual([]);
  }, 60_000);
});

it("continues, and does not resend, when an earlier send had arrived", async () => {
  // The first arm is accepted; the agent then dies with the prompt, and again as it is being continued.
  const t = await host(arm => arm === 2);
  const id = await t.start("typed");
  await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(1), { timeout: 30_000 });
  await t.killAgent();
  await t.h.releasePrompt();
  await t.completed(id);
  expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK"), expect.stringMatching(/^continue\b/)]);
  expect(t.arms()).toBe(3);
}, 60_000);

it.each(["typed", "dispatch"] as const)("runs the restarted %s turn before a queued message", async kind => {
  const t = await host(arm => arm === 1, { beforeDeath: () => t.queueMessage("SECOND-WORK") });
  await t.h.releasePrompt();
  // A queued message is delivered by the watcher; `start` runs it only for a dispatch.
  if (kind === "typed") await t.watch();
  const id = await t.start(kind);
  await t.completed(id);
  await vi.waitFor(async () => expect(await t.prompts()).toEqual([
    expect.stringContaining("ORIGINAL-WORK"), expect.stringContaining("SECOND-WORK")]), { timeout: 30_000 });
}, 60_000);

describe("a schedule whose agent dies", () => {
  it("restarts an isolated run in its own folder and on its own model", async () => {
    const t = await host(arm => arm === 1);
    const cwd = await t.ownFolder();
    await t.h.releasePrompt();
    const id = t.schedule("isolated", { cwd, model: "fast" });
    await t.completed(id);
    expect((await t.sent("session/new")).map(row => row.params.cwd)).toEqual([cwd, cwd]);
    expect((await t.sent("session/set_config_option")).filter(row => row.params.configId === "model")
      .map(row => row.params.value)).toEqual(["fast", "fast"]);
    expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK")]);
    expect(t.attempt(id)?.spec).toMatchObject({ cwd, model: "fast" });
  }, 60_000);

  it("restarts a live run in the thread's session", async () => {
    const t = await host(arm => arm === 1);
    await t.h.releasePrompt();
    const id = t.schedule("live");
    await t.completed(id);
    expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK")]);
  }, 60_000);

  it("continues an isolated run in its own folder, with boot resume off", async () => {
    const t = await host(() => false);
    (t.orch as any).config.SEAM_TURN_RESUME_ENABLED = false;
    const cwd = await t.ownFolder();
    const id = t.schedule("isolated", { cwd, model: "fast" });
    await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(1), { timeout: 30_000 });
    await t.killAgent();
    await t.h.releasePrompt();
    await t.completed(id);
    expect((await t.prompts())[1]).toMatch(/^continue\b/);
    expect((await t.sent("session/load")).map(row => row.params.cwd)).toEqual([cwd]);
    expect(t.attempt(id)?.spec).toMatchObject({ cwd, model: "fast" });
  }, 60_000);
});

it("continues an isolated dispatch in its own folder and on its own model", async () => {
  const t = await host(() => false);
  const cwd = await t.ownFolder();
  const id = await t.start("isolated", { cwd, model: "fast" });
  await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(1), { timeout: 30_000 });
  await t.killAgent();
  await t.h.releasePrompt();
  await t.completed(id);
  expect((await t.prompts())[1]).toMatch(/^continue\b/);
  expect((await t.sent("session/load")).map(row => row.params.cwd)).toEqual([cwd]);
  expect(t.attempt(id)?.spec).toMatchObject({ cwd, model: "fast" });
}, 60_000);

describe("a schedule that loses its agent after the thread's model changed", () => {
  it.each([["isolated", undefined], ["isolated", "fast"], ["live", undefined], ["live", "fast"]] as const)(
    "carries on (%s, own model %s)", async (mode, model) => {
      const t = await host(() => false);
      const parked = vi.spyOn(t.orch as any, "notifyParkedTurn");
      const id = t.schedule(mode, model ? { model } : {});
      await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(1), { timeout: 30_000 });
      t.changeModel("slow");
      await t.killAgent();
      await t.h.releasePrompt();
      await t.completed(id);
      expect((await t.prompts())[1]).toMatch(/^continue\b/);
      // A live run has no model of its own.
      expect((await t.models()).at(-1)).toBe(mode === "isolated" && model ? model : "slow");
      expect(parked).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(t.h.store.getScheduled("1480-schedule")?.lastStatus).toBe("ok"));
    }, 60_000);
});

it.each(["isolated", "live"] as const)(
  "retries a restarted %s schedule whose thread lookup failed for a moment", async mode => {
    const t = await host(arm => arm === 1);
    let failed = false;
    let id = "";
    (t.orch as any).adapter.getThreadLiveState = async () => {
      if (!failed && (t.attempt(id)?.generation ?? 0) > 1) {
        failed = true;
        throw new Error("Discord is unavailable");
      }
      return { locked: false, archived: false };
    };
    await t.h.releasePrompt();
    id = t.schedule(mode);
    await vi.waitFor(() => expect(t.attempt(id)?.resumeLookupFailure?.waiting).toBe(true), { timeout: 30_000 });
    // A live restart runs inside the first run; let that one finish too.
    await t.ran();
    expect(t.attempt(id)).toMatchObject({ resumeLookupFailure: { waiting: true },
      stalledReason: expect.stringContaining("Discord is unavailable") });
    expect(t.h.notices.filter(notice => notice.text.includes("is parked"))).toHaveLength(1);
    // The next minute's check, now.
    await vi.waitFor(() => expect((t.orch as any).resumeLookupRetries?.get(id)).toBeDefined());
    (t.orch as any).resumeLookupRetries.get(id).nextCheck = 0;
    await t.orch.reconcileRemoteRecoveries();
    await t.completed(id);
    expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK")]);
  }, 60_000);

it("keeps the real reason when a restarted live schedule parks", async () => {
  let folder = "";
  const t = await host(arm => arm === 1, { beforeDeath: () => {
    const record = t.h.store.get(t.h.record.id)!;
    t.h.store.upsert({ ...record, repoPath: folder,
      configJson: t.h.store.writeConfig({ ...t.h.store.readConfig(record), sessionCwdExplicit: true }) });
  } });
  folder = await t.ownFolder();
  await t.h.releasePrompt();
  const id = t.schedule("live");
  await vi.waitFor(() => expect(t.attempt(id)?.stalledReason).toBeTruthy(), { timeout: 30_000 });
  await t.ran();
  expect(t.attempt(id)?.stalledReason).toContain("working directory changed");
  expect(t.h.notices.filter(notice => notice.text.includes("is parked"))).toHaveLength(1);
}, 60_000);

describe("an isolated dispatch that loses its agent after the thread's model changed", () => {
  it.each([undefined, "fast"])("is continued (own model %s)", async model => {
    const t = await host(() => false);
    const parked = vi.spyOn(t.orch as any, "notifyParkedTurn");
    const id = await t.start("isolated", model ? { model } : {});
    await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(1), { timeout: 30_000 });
    t.changeModel("slow");
    await t.killAgent();
    await t.h.releasePrompt();
    await t.completed(id);
    expect((await t.prompts())[1]).toMatch(/^continue\b/);
    expect((await t.models()).at(-1)).toBe(model ?? "slow");
    expect(parked).not.toHaveBeenCalled();
  }, 60_000);

  it.each([undefined, "fast"])("is sent if the agent died first (own model %s)", async model => {
    const t = await host(arm => arm === 1, { beforeDeath: () => t.changeModel("slow") });
    const parked = vi.spyOn(t.orch as any, "notifyParkedTurn");
    await t.h.releasePrompt();
    const id = await t.start("isolated", model ? { model } : {});
    await t.completed(id);
    expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK")]);
    expect((await t.models()).at(-1)).toBe(model ?? "slow");
    expect(parked).not.toHaveBeenCalled();
  }, 60_000);
});

describe("an isolated dispatch whose old run is still shutting down when it is lost (#1503)", () => {
  /** The agent dies mid-turn, with the bridge stopped or up, and the old run's teardown hangs until
   *  `finishTeardown`. */
  async function lostDuringTeardown(bridge: "stopped" | "up" = "stopped") {
    const t = await host(() => false);
    const dispose = AgentRuntime.prototype.disposeWithOutcome;
    let finishTeardown!: () => void;
    const teardownHeld = new Promise<void>(resolve => { finishTeardown = resolve; });
    vi.spyOn(AgentRuntime.prototype, "disposeWithOutcome").mockImplementation(async function (this: AgentRuntime) {
      await teardownHeld;
      return dispose.call(this);
    });
    const asked = vi.spyOn(t.orch as any, "requestLostRemoteContinuation");
    const id = await t.start("isolated");
    await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(1), { timeout: 30_000 });
    if (bridge === "stopped") t.h.disconnectBridge();
    await t.killAgent();
    await t.h.releasePrompt();
    if (bridge === "stopped") await t.h.restartBridge();
    await vi.waitFor(() => expect(asked).toHaveBeenCalled(), { timeout: 30_000 });
    await new Promise(resolve => setTimeout(resolve, 3_000));
    const said = () => t.h.notices.map(notice => notice.text).join("\n");
    return { t, id, finishTeardown, said };
  }

  it("continues once the old run has let go, and says so if that takes long", async () => {
    const { t, id, finishTeardown, said } = await lostDuringTeardown();
    expect(said()).not.toContain("could not continue on its own");
    expect(t.attempt(id)?.state).toBe("suspended");
    expect(await t.prompts()).toHaveLength(1);
    expect(await t.orch.resumeTurnManually(id)).toContain("waiting for its previous run to shut down");
    await vi.waitFor(() => expect(said()).toContain("It continues on its own"), { timeout: 40_000 });
    finishTeardown();
    await t.completed(id);
    expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK"), expect.stringMatching(/^continue\b/)]);
    expect(said()).not.toContain("could not continue on its own");
  }, 120_000);

  it("continues when only the agent dies and the bridge stays up", async () => {
    const { t, id, finishTeardown, said } = await lostDuringTeardown("up");
    expect(said()).not.toContain("could not continue on its own");
    expect(t.attempt(id)?.state).toBe("suspended");
    finishTeardown();
    await t.completed(id);
    expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK"), expect.stringMatching(/^continue\b/)]);
  }, 90_000);

  // A run lost before its session was bound still reads `dispatched`, which the ledger branch of Cancel
  // does not cover.
  it("can be cancelled during the wait, and stays cancelled", async () => {
    const { t, id, finishTeardown } = await lostDuringTeardown();
    t.h.store.updateDelegationStatus(id, "dispatched");
    expect(await t.orch.cancelTurnManually(id)).toContain("Cancelled");
    finishTeardown();
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(t.attempt(id)?.state).toBe("cancelled");
    expect(await t.prompts()).toHaveLength(1);
  }, 90_000);
});
