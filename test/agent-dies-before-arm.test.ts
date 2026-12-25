/** An agent that dies before its recovery arm is accepted gets the turn run again (#1480). */
import { promises as fs } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";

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
  options: { away?: boolean; hold?: boolean; unsaved?: boolean; beforeDeath?: () => void } = {}) {
  let slept = 0;
  const h = await savedSessionHost({ ...executables, promptGate: true, forgetsUnprompted: options.unsaved, recoverySleep: ms => {
    slept += ms;
    return options.hold ? new Promise<void>(() => {}) : new Promise<void>(resolve => setTimeout(resolve, 0));
  } });
  cleanups.push(() => h.close());
  simulateRetiredOwnerProcess();
  // The thread's first message: its session does not exist yet.
  if (options.unsaved) h.store.upsert({ ...h.record, acpSessionId: null });

  const killAgent = async () => {
    const pid = Number((await fs.readFile(`${h.root}/agent.pids`, "utf8")).trim().split("\n").at(-1));
    process.kill(pid, "SIGKILL");
    // Until sessiond has recorded the exit.
    await vi.waitFor(async () => expect((await h.client.listSlots()).health
      .some(row => row.exitCode === undefined && row.signal === undefined)).toBe(false), { timeout: 10_000 });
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
  const edits: string[] = [];
  const orch = h.makeOrchestrator(router, {
    sendPanel: async (channel: unknown) => ({ channel, id: "working-card" }),
    findMessageByNonce: async () => ({ status: "absent" }),
    editMessage: async (_message: unknown, text: string) => { edits.push(text); },
  });
  (orch as any).config.SEAM_TURN_RESUME_ENABLED = true;
  orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
    markSessionBridge: () => {} } as any);
  await orch.loadPlugins();
  const watcher = createRuntimeDispatchWatcher({ attempts: h.store.turnAttempts, dataDir: h.root,
    logger: pino({ level: "silent" }) as any, resumeEnabled: true, pollMs: 200, runtime: orch as any });
  orch.setDispatchWatcher(watcher);
  cleanups.push(() => { watcher.stop(); orch.suspendForRestart(); });

  const channel = { platform: "discord", id: h.record.channelRef };
  async function start(kind: Kind) {
    if (kind === "typed") {
      void (orch.handleIncomingMessage({ messageId: "1480-typed", channel, authorId: "fixture-user",
        authorName: "Fixture", authorIsBot: false, text: "ORIGINAL-WORK" } as any) as Promise<void>).catch(() => {});
      return "inbound-1480-typed";
    }
    await enqueueDispatchSpec(h.root, { id: "1480-dispatch", target: h.record.channelRef, prompt: "ORIGINAL-WORK",
      session: kind === "isolated" ? "isolated" : "live", kind: "handoff", stream: false,
      createdUtc: new Date().toISOString() }, h.store.turnAttempts);
    await watcher.start({ waitForInitialDispatches: false });
    return "1480-dispatch";
  }
  const prompts = async () => (await h.requests().catch(() => []))
    .filter(row => row.method === "session/prompt").map(row => row.params.prompt[0].text as string);
  const notices = () => [...h.notices.map(notice => notice.text), ...edits].filter(text => text.startsWith("⚠️"));
  const attempt = (id: string) => h.store.turnAttempts.get(id);
  const completed = (id: string) => vi.waitFor(
    () => expect(attempt(id)?.outcome).toMatchObject({ status: "completed" }), { timeout: 40_000 });
  return { h, orch, channel, start, prompts, notices, attempt, completed, killAgent,
    arms: () => arms, slept: () => slept };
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

  it("sends it to a new session when the first one was never saved", async () => {
    const t = await host(arm => arm === 1, { unsaved: true });
    await t.h.releasePrompt();
    const id = await t.start(kind);
    await t.completed(id);
    const requests = await t.h.requests();
    const sent = requests.filter(row => row.method === "session/prompt");
    expect(sent.map(row => row.params.prompt[0].text)).toEqual([expect.stringContaining("ORIGINAL-WORK")]);
    expect(t.attempt(id)?.acpSessionId).toBe(sent[0].params.sessionId);
    expect(requests.filter(row => row.method === "session/new")).toHaveLength(2);
    // An isolated session with no prompt is not worth a load.
    if (kind === "isolated") expect(requests.filter(row => row.method === "session/load")).toEqual([]);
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

  it("sends nothing after a Cancel during the wait", async () => {
    const t = await host(() => true, { hold: true });
    await t.h.releasePrompt();
    const id = await t.start("typed");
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
