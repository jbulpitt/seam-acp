/** An agent that keeps dying without doing work is restarted more slowly, then its turn ends (#1429). */
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

const CAUSE = "the agent process exited (SIGKILL) before the turn finished";

/** `stepMs` is how long each second of a delay takes; `"held"` holds every delay until `release()`. */
async function host(stepMs: number | "held" = 0, options: { finalText?: string } = {}) {
  let slept = 0;
  let released = false;
  const held: Array<() => void> = [];
  const agentFixture = fileURLToPath(new URL("./fixtures/die-every-prompt-agent.mjs", import.meta.url));
  const h = await savedSessionHost({ ...executables, ...options, agentFixture, recoverySleep: ms => {
    slept += ms;
    if (stepMs === "held" && !released) return new Promise<void>(resolve => held.push(resolve));
    return new Promise(resolve => setTimeout(resolve, stepMs === "held" ? 0 : stepMs));
  } });
  cleanups.push(() => h.close());
  simulateRetiredOwnerProcess();
  const edits: string[] = [];
  const prompts = async () => (await h.requests().catch(() => []))
    .filter(row => row.method === "session/prompt").map(row => row.params.prompt[0].text as string);

  async function boot() {
    const router = h.makeRouter();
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
    return { router, orch, watcher };
  }

  function typed(controller: Awaited<ReturnType<typeof boot>>) {
    const message = { messageId: "1429-typed", channel: { platform: "discord", id: h.record.channelRef },
      authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: "ORIGINAL-WORK" };
    const run = (controller.orch.handleIncomingMessage(message as any) as Promise<void>).catch(() => {});
    return { id: `inbound-${message.messageId}`, run };
  }

  const notices = () => h.notices.map(notice => notice.text).filter(text => text.startsWith("⚠️"));
  const sentNotice = (part: string) => vi.waitFor(
    () => expect([...notices(), ...edits].some(text => text.includes(part))).toBe(true), { timeout: 30_000 });
  const flag = (name: string) => fs.writeFile(`${h.root}/agent.pids.${name}`, "");
  const release = () => { released = true; for (const resume of held.splice(0)) resume(); };
  return { h, boot, typed, prompts, notices, edits, sentNotice, flag, release, slept: () => slept };
}

describe("an agent that dies on every prompt", () => {
  it("is restarted more slowly, under one notice, and then the turn ends with the cause", async () => {
    const t = await host();
    const { id, run } = t.typed(await t.boot());
    await vi.waitFor(() => expect(t.h.store.turnAttempts.get(id)?.state).toBe("completed"), { timeout: 60_000 });
    await run;
    expect(await t.prompts()).toEqual([expect.stringContaining("ORIGINAL-WORK"),
      ...Array(6).fill(expect.stringMatching(/^continue\b/))]);
    // 10s + 30s + 2m + 5m + 7m; the first restart does not wait.
    expect(t.slept()).toBe(880_000);
    expect(t.notices()).toEqual([`⚠️ ${CAUSE}\nContinuing the interrupted turn in its recorded session.`]);
    expect(t.edits.map(text => /in (\d+ \w+)\.$/.exec(text)?.[1])).toEqual(
      ["10 seconds", "30 seconds", "2 minutes", "5 minutes", "7 minutes", undefined]);
    expect(t.edits.at(-1)).toContain("Stopped after the agent stopped 7 times in a row");
    expect(t.h.store.turnAttempts.get(id)?.outcome).toMatchObject({ status: "failed",
      error: expect.stringContaining(`${CAUSE}. Stopped after`) });
  }, 90_000);

  it("is restarted at once while each try does some work", async () => {
    const t = await host();
    await t.flag("work");
    const { id, run } = t.typed(await t.boot());
    await vi.waitFor(async () => expect((await t.prompts()).length).toBeGreaterThan(8), { timeout: 60_000 });
    expect(t.slept()).toBe(0);
    expect(t.edits).toEqual([]);
    await t.flag("live");
    await vi.waitFor(() => expect(t.h.store.turnAttempts.get(id)?.outcome).toMatchObject({ status: "completed" }),
      { timeout: 30_000 });
    await run;
  }, 90_000);

  /** The turn, held in its first delay. */
  async function delayed(t: Awaited<ReturnType<typeof host>>) {
    const controller = await t.boot();
    const turn = t.typed(controller);
    await t.sentNotice("in 10 seconds");
    return { controller, ...turn };
  }

  const settled = () => new Promise(resolve => setTimeout(resolve, 2_000));
  /** Edits of the restart notice made since the turn was first held. */
  const later = (t: Awaited<ReturnType<typeof host>>) => t.edits.filter(text => text.startsWith("⚠️")).slice(1);
  const stopped = (why: string) => `⚠️ ${CAUSE}\n${why}`;

  it("is not restarted after a Cancel", async () => {
    const t = await host("held");
    const { controller, id, run } = await delayed(t);
    await controller.orch.cancelChannel({ platform: "discord", id: t.h.record.channelRef });
    await run;
    await settled();
    expect(await t.prompts()).toHaveLength(2);
    expect(t.h.store.turnAttempts.get(id)?.state).toBe("cancelled");
    // One edit of the same notice says so, and no new message.
    expect(later(t)).toEqual([stopped("Stopped, because it was cancelled.")]);
    expect(t.notices()).toHaveLength(1);
  }, 60_000);

  it.each(["queue", "interrupt"] as const)("does not hold a new message back (%s mode)", async mode => {
    const t = await host("held");
    const controller = await t.boot();
    // The message arrives while the dead slot is still being stopped.
    const stop = (controller.orch as any).stopLingeringSlot.bind(controller.orch);
    vi.spyOn(controller.orch as any, "stopLingeringSlot").mockImplementation(async (...args: unknown[]) => {
      await new Promise(resolve => setTimeout(resolve, 3_000));
      return stop(...args);
    });
    const { id } = t.typed(controller);
    await t.sentNotice("in 10 seconds");
    // A queued message runs as a dispatch.
    controller.watcher.start();
    vi.spyOn(controller.orch as any, "messagesWhileBusy").mockReturnValue(mode);
    await t.flag("live");
    void controller.orch.handleIncomingMessage({ messageId: "1429-next",
      channel: { platform: "discord", id: t.h.record.channelRef }, authorId: "fixture-user",
      authorName: "Fixture", authorIsBot: false, text: "NEXT-WORK" } as any).catch(() => {});
    await vi.waitFor(async () => expect((await t.prompts()).at(-1)).toContain("NEXT-WORK"), { timeout: 30_000 });
    expect(t.h.store.turnAttempts.get(id)?.state).toBe(mode === "queue" ? "completed" : "cancelled");
    await settled();
    expect(t.edits.filter(text => text.includes("Stopped")))
      .toEqual(mode === "queue" ? [] : [stopped("Stopped for a newer message.")]);
  }, 60_000);

  it("is brought forward only once by messages that keep arriving in queue mode", async () => {
    const t = await host("held");
    const { controller } = await delayed(t);
    vi.spyOn(controller.orch as any, "messagesWhileBusy").mockReturnValue("queue");
    const send = (messageId: string) => controller.orch.handleIncomingMessage({ messageId,
      channel: { platform: "discord", id: t.h.record.channelRef }, authorId: "fixture-user",
      authorName: "Fixture", authorIsBot: false, text: messageId } as any);
    await send("1429-second");
    // The early try dies too, and what was left of the delay starts again.
    await vi.waitFor(() => expect(t.slept()).toBe(2_000), { timeout: 30_000 });
    for (const messageId of ["1429-third", "1429-fourth", "1429-fifth"]) await send(messageId);
    await settled();
    expect(await t.prompts()).toHaveLength(3);
    expect(t.edits).toHaveLength(1);
    // The early try used no step: after the rest of the delay comes the next one.
    t.release();
    await t.sentNotice("in 30 seconds");
  }, 60_000);

  it("is not restarted after a reset", async () => {
    const t = await host("held");
    const { controller, id, run } = await delayed(t);
    await controller.orch.resetChannel({ platform: "discord", id: t.h.record.channelRef });
    await run;
    await settled();
    expect(await t.prompts()).toHaveLength(2);
    expect(t.h.store.turnAttempts.get(id)?.state).toBe("cancelled");
    expect(later(t)).toEqual([stopped("Stopped, because this thread's session was replaced.")]);
  }, 60_000);

  it("marks a notice that was still being sent when the turn was cancelled", async () => {
    const t = await host("held");
    const controller = await t.boot();
    const adapter = (controller.orch as any).adapter;
    const send = adapter.sendMessage.bind(adapter);
    let cancelled = false;
    vi.spyOn(adapter, "sendMessage").mockImplementation(async (...args: unknown[]) => {
      if (!cancelled && String(args[1]).startsWith("⚠️")) {
        cancelled = true;
        await controller.orch.cancelChannel({ platform: "discord", id: t.h.record.channelRef });
      }
      return send(...args);
    });
    t.typed(controller);
    await vi.waitFor(() => expect(t.edits.at(-1)).toBe(stopped("Stopped, because it was cancelled.")),
      { timeout: 30_000 });
    expect(t.notices()).toHaveLength(1);
  }, 60_000);

  it("keeps its wording when a restarted turn is cancelled", async () => {
    // With a final text set, the fake agent does not finish a resumed prompt.
    const t = await host("held", { finalText: "unused" });
    const { controller, id } = await delayed(t);
    await t.flag("live");
    t.release();
    await vi.waitFor(async () => expect(await t.prompts()).toHaveLength(3), { timeout: 30_000 });
    await controller.orch.cancelChannel({ platform: "discord", id: t.h.record.channelRef });
    await settled();
    expect(t.h.store.turnAttempts.get(id)?.state).toBe("cancelled");
    expect(later(t)).toEqual([]);
  }, 60_000);

  it("keeps its count across a controller restart, with one loop", async () => {
    const t = await host("held");
    const { controller, id } = await delayed(t);
    controller.watcher.stop();
    controller.orch.suspendForRestart();
    await controller.router.disposeAll();
    t.h.reconnectController(true);
    const next = await t.boot();
    void next.orch.recoverInterruptedTurns().catch(() => {});
    // The new controller tries once at once; that death is the third.
    await t.sentNotice("in 30 seconds");
    await settled();
    expect(await t.prompts()).toHaveLength(3);
    expect(t.h.store.turnAttempts.get(id)?.state).toBe("suspended");
    // The notice posted before the restart is the one the new controller marks.
    await next.orch.cancelChannel({ platform: "discord", id: t.h.record.channelRef });
    await vi.waitFor(() => expect(t.edits.at(-1)).toBe(stopped("Stopped, because it was cancelled.")),
      { timeout: 30_000 });
    expect(t.notices()).toHaveLength(1);
  }, 60_000);
});
