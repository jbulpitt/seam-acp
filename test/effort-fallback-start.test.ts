/** A saved effort the model in use lacks no longer stops the thread from starting (#1465). */
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { pino } from "pino";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { parseExecutionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const NOTE = "⚠️ Effort `max` isn't available for `big`, so this thread is using `default`.";

/** The agent offers `low` and `high`; the thread has `max` saved. */
async function host(options: Parameters<typeof savedSessionHost>[0] = {}) {
  const h = await savedSessionHost({ ...executables, metaEffort: true, models: ["big"], ...options });
  cleanups.push(() => h.close());
  simulateRetiredOwnerProcess();
  h.store.upsert({ ...h.record, configJson: JSON.stringify({ model: "big", reasoningEffort: "max" }) });

  async function boot() {
    const router = h.makeRouter();
    const orch = h.makeOrchestrator(router, {
      sendPanel: async (channel: unknown) => ({ channel, id: "working-card" }),
      findMessageByNonce: async () => ({ status: "absent" }),
      editMessage: async () => {},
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

  const typed = async (orch: any, messageId: string) => {
    await orch.handleIncomingMessage({ messageId, channel: { platform: "discord", id: h.record.channelRef },
      authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: `continue ${messageId}` });
    await expect.poll(() => h.store.turnAttempts.get(`inbound-${messageId}`)?.state, { timeout: 30_000 })
      .toBe("completed");
  };
  const handoff = (orch: any, id: string) => orch.dispatchInjectTurn({ id, target: h.record.channelRef,
    prompt: `continue ${id}`, session: "live", kind: "handoff", stream: false,
    createdUtc: new Date().toISOString() });
  const notes = () => h.notices.map(notice => notice.text).filter(text => text.includes("isn't available"));
  const saved = () => h.store.readConfig(h.store.get(h.record.id)!);
  /** Effort sent to the agent each time its session was opened. */
  const opened = async () => (await h.requests())
    .filter(row => row.method === "session/new" || row.method === "session/load")
    .map(row => row.params._meta?.claudeCode?.options?.effort);
  const prompts = async () => (await h.requests().catch(() => []))
    .filter(row => row.method === "session/prompt").map(row => row.params.prompt[0].text as string);
  const pids = async () => (await fs.readFile(path.join(h.root, "agent.pids"), "utf8")).trim().split("\n").map(Number);
  /** The level the turn was recorded with, which recovery compares. */
  const recorded = (id: string) => parseExecutionIdentity(h.store.turnAttempts.get(id)!.identity)!.effort;
  const save = (reasoningEffort: string) => {
    const row = h.store.get(h.record.id)!;
    h.store.upsert({ ...row, configJson: h.store.writeConfig({ ...saved(), reasoningEffort }) });
  };
  return { h, boot, typed, handoff, notes, saved, opened, recorded, save, prompts, pids };
}

/** What a run on its own process additionally asks of the bridge hub. */
function spawningHub(orch: any, h: Awaited<ReturnType<typeof savedSessionHost>>) {
  orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
    markSessionBridge: () => {}, get: () => ({ mux: h.mux, host: { workspaceRoot: h.root } }),
    mcpServersForBridgeSpawn: () => null, defaultCwdForLocation: () => h.root, rpc: async () => ({}) } as any);
}

describe("a saved effort the model in use lacks", () => {
  it("starts on the default, keeps the saved level and says so once across restarts", async () => {
    const t = await host();
    const first = await t.boot();
    await t.typed(first.orch, "one");
    await t.typed(first.orch, "two");
    await first.router.disposeAll();
    const second = await t.boot();
    await t.typed(second.orch, "three");
    // The new controller re-attached the running agent; this one starts it again.
    await second.router.invalidate(t.h.record.id);
    await t.typed(second.orch, "four");

    expect(t.notes()).toEqual([NOTE]);
    expect(t.saved().reasoningEffort).toBe("max");
    const efforts = await t.opened();
    expect(efforts.length).toBeGreaterThanOrEqual(2);
    expect(efforts).not.toContain("max");
    // Turns record the saved level, so availability changing cannot make one look reconfigured.
    expect(t.recorded("inbound-one")).toBe("max");
    expect(t.recorded("inbound-four")).toBe("max");
  }, 90_000);

  it("runs a handoff nobody is watching and notes it in the thread once", async () => {
    const t = await host();
    const { orch } = await t.boot();
    for (const id of ["first-handoff", "second-handoff"]) {
      await expect(t.handoff(orch, id)).resolves.toMatchObject({ output: expect.stringContaining("resumed ok") });
    }
    expect(t.notes()).toEqual([NOTE]);
    expect(await t.opened()).not.toContain("max");
  }, 90_000);

  it("seeds a replacement session without the level", async () => {
    const t = await host();
    const { orch } = await t.boot();
    spawningHub(orch, t.h);
    await (orch as any).seedNewSession({ profile: t.h.makeRouter().getProfile("codex"), restrictionChannelId: t.h.record.channelRef,
      cwd: t.h.root, location: "fixture", sessionId: t.h.record.id, model: "big", effort: "max", summary: "continue from the seed" });
    expect(await t.opened()).toEqual([undefined]);
  }, 90_000);

  it("runs an isolated handoff, without a note", async () => {
    const t = await host();
    const { orch } = await t.boot();
    spawningHub(orch, t.h);
    await expect(orch.dispatchInjectTurn({ id: "isolated-handoff", target: t.h.record.channelRef,
      prompt: "continue isolated-handoff", session: "isolated", kind: "handoff", stream: false,
      createdUtc: new Date().toISOString() })).resolves.toMatchObject({ output: expect.stringContaining("resumed ok") });
    expect(t.notes()).toEqual([]);
    expect(await t.opened()).not.toContain("max");
    expect(t.recorded("isolated-handoff")).toBe("max");
    // Ingest records its identity from these spawn options.
    expect((orch as any).remoteDispatchSpawnOpts({ spec: { id: "ingest-probe" }, record: t.h.store.get(t.h.record.id)!,
      effectiveSession: "isolated", workerLocation: "local", cwd: t.h.root, model: "big", effort: "max" }))
      .toMatchObject({ model: "big", effort: "max" });
  }, 90_000);

  /** A channel save leaves the running agent as it was, so there is nothing to say yet. */
  it("says nothing about a running agent until one is started without the level", async () => {
    const t = await host();
    const { orch, router } = await t.boot();
    t.save("high");
    await t.typed(orch, "one");
    t.save("max");
    await t.typed(orch, "two");
    expect(t.notes()).toEqual([]);
    await router.invalidate(t.h.record.id);
    await t.typed(orch, "three");
    expect(t.notes()).toEqual([NOTE]);
  }, 90_000);

  it.each(["returns", "disappears"] as const)("continues an interrupted turn when the level %s meanwhile", async change => {
    const levels = change === "returns" ? ["low", "high"] : ["low", "high", "max"];
    const t = await host({ effortLevels: levels, legacy: true, promptGate: true });
    const first = await t.boot();
    // A typed message: its restart recovery refuses a turn whose recorded effort changed.
    const message = { messageId: "interrupted", channel: { platform: "discord", id: t.h.record.channelRef },
      authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: "ORIGINAL-WORK" };
    const now = new Date().toISOString();
    t.h.store.admitInbound({ ...message, platform: "discord", channelRef: t.h.record.channelRef,
      parentRef: null, sessionRecordId: t.h.record.id, attachments: [], createdUtc: now });
    t.h.store.claimInbound(message.messageId, 0, now);
    const id = `inbound-${message.messageId}`;
    const run = ((first.orch as any).handleIncomingMessageInner(message) as Promise<void>).catch(() => {});
    await expect.poll(async () => (await t.prompts()).length, { timeout: 30_000 }).toBe(1);
    const openedBefore = await t.opened();
    expect(openedBefore.at(-1)).toBe(change === "returns" ? undefined : "max");

    // The controller stops and the agent process is lost with it.
    first.watcher.stop();
    first.orch.suspendForRestart();
    await first.router.disposeAll();
    await run;
    // With no recovery record on the bridge, the next controller continues the turn itself
    // and first checks that its recorded model and effort are unchanged.
    const suspended = t.h.store.turnAttempts.get(id)!;
    expect(suspended).toMatchObject({ state: "suspended", promptStarted: true });
    const sql = new Database(t.h.db);
    sql.prepare("UPDATE turn_attempts SET runtime_json=json_remove(runtime_json, '$.remoteRecovery') WHERE id=?").run(id);
    sql.close();
    for (const pid of await t.pids()) { try { process.kill(pid, "SIGKILL"); } catch {} }
    // Until sessiond has seen the exit, the next controller would attach to the dying process.
    await expect.poll(async () => (await t.h.slots.listSlots()).health.some(slot => slot.alive),
      { timeout: 10_000 }).toBe(false);
    if (change === "returns") levels.push("max"); else levels.pop();
    await t.h.releasePrompt();
    t.h.reconnectController(true);
    const second = await t.boot();
    await second.orch.recoverInterruptedTurns();
    await expect.poll(() => t.h.store.turnAttempts.get(id)?.state, { timeout: 30_000 }).toBe("completed");

    expect(t.h.store.turnAttempts.get(id)!.outcome).toMatchObject({ status: "completed" });
    expect((await t.prompts()).at(-1)).toMatch(/\bcontinue\b/i);
    // A second claim of the same turn, which is where its recorded effort is compared.
    expect(t.h.store.turnAttempts.get(id)!.generation).toBeGreaterThan(1);
    expect((await t.opened()).at(-1)).toBe(change === "returns" ? "max" : undefined);
    expect(t.recorded(id)).toBe("max");
    expect(t.saved().reasoningEffort).toBe("max");
    expect(t.notes()).toEqual([NOTE]);
  }, 90_000);

  it("says nothing about a re-attached agent still running a level the catalog dropped", async () => {
    const levels = ["low", "high", "max"];
    const t = await host({ effortLevels: levels });
    const first = await t.boot();
    await t.typed(first.orch, "one");
    await first.router.disposeAll();
    levels.pop();
    const second = await t.boot();
    await t.typed(second.orch, "two");
    expect(t.notes()).toEqual([]);
    expect(await t.opened()).toEqual(["max"]);
  }, 90_000);

  it("restarts a re-attached agent before saying which level it runs", async () => {
    const t = await host();
    const first = await t.boot();
    t.save("high");
    await t.typed(first.orch, "one");
    await first.router.disposeAll();
    t.save("max");
    const second = await t.boot();
    await t.typed(second.orch, "two");
    expect(t.notes()).toEqual([NOTE]);
    // The process the note describes was opened without the old level.
    expect((await t.opened()).at(-1)).toBeUndefined();
  }, 90_000);
});
