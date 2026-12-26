/** A saved effort the agent refuses no longer fails the thread's messages (#1517). */
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { pino } from "pino";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { CONFIG_SET_FIELD_NAMES, type ConfigSetRequest } from "../packages/core/src/core/config-apply-plan.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const THREAD = "111111111111111111";

async function host(effort: string, options: Partial<Parameters<typeof savedSessionHost>[0]> = {}) {
  const h = await savedSessionHost({ ...executables, ...options, threadRef: THREAD,
    configEffort: true, rejectConfig: true, models: ["other"] });
  cleanups.push(() => h.close());
  simulateRetiredOwnerProcess();
  h.store.upsert({ ...h.record, configJson: JSON.stringify({ reasoningEffort: effort }) });
  const presets = path.join(h.root, "presets.json");
  await fs.writeFile(presets, JSON.stringify({ channels: {}, threads: { [THREAD]: { location: "fixture" } } }));
  const cards: Array<{ title?: string; footer?: string; status?: { model?: string; state?: string } }> = [];

  async function boot() {
    const router = h.makeRouter();
    const orch = h.makeOrchestrator(router, {
      sendPanel: async (channel: unknown, panel: { footer?: string }) => { cards.push(panel); return { channel, id: "working-card" }; },
      editPanel: async (_ref: unknown, panel: { footer?: string }) => { cards.push(panel); },
      findMessageByNonce: async () => ({ status: "absent" }),
      editMessage: async () => {},
    }, { CHANNEL_PRESETS_FILE: presets, TURN_TIMEOUT_SECONDS: 15 });
    (orch as any).config.SEAM_TURN_RESUME_ENABLED = true;
    orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
      markSessionBridge: () => {} } as any);
    await orch.loadPlugins();
    const watcher = createRuntimeDispatchWatcher({ attempts: h.store.turnAttempts, dataDir: h.root,
      logger: pino({ level: "silent" }) as any, resumeEnabled: true, pollMs: 200, runtime: orch as any });
    orch.setDispatchWatcher(watcher);
    const stop = () => { watcher.stop(); orch.suspendForRestart(); };
    cleanups.push(stop);
    return { router, orch, stop };
  }

  /** A typed message, to the point its turn settles; returns that turn's last card footer. */
  const typed = async (orch: any, messageId: string) => {
    const before = cards.length;
    void orch.handleIncomingMessage({ messageId, channel: { platform: "discord", id: THREAD },
      authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: `continue ${messageId}` });
    await expect.poll(() => h.store.turnAttempts.get(`inbound-${messageId}`)?.state, { timeout: 20_000 })
      .toBe("completed");
    // The turn settles before its card does.
    await expect.poll(() => cards.slice(before).at(-1)?.title, { timeout: 10_000 }).toMatch(/Done/);
    return cards.at(-1)!.footer!;
  };
  const refusalNotices = () => h.notices.map(n => n.text).filter(text => text.includes("Could not apply the saved effort"));
  const refusing = path.join(h.root, "reject.config");
  const refuseEffort = (code?: number) => fs.writeFile(refusing, ["reasoning_effort", code].filter(Boolean).join(" "));
  const acceptEffort = () => fs.rm(refusing);
  const refuseModel = () => fs.writeFile(refusing, "model");
  /** The controller restarts while the agent's process carries on. */
  async function restart(running: Awaited<ReturnType<typeof boot>>, whileAway?: () => Promise<unknown>) {
    h.disconnectBridge();
    const saving = whileAway?.();
    if (saving) await new Promise(resolve => setTimeout(resolve, 500));
    running.stop();
    await running.router.disposeAll();
    await saving;
    h.reconnectController(true);
  }
  return { h, boot, restart, typed, cards, refusalNotices, refuseEffort, refuseModel, acceptEffort };
}

/** What a run on its own process additionally asks of the bridge hub. */
function spawningHub(orch: any, t: Awaited<ReturnType<typeof host>>) {
  orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => t.h.mux, onBridgeReady: () => () => {},
    markSessionBridge: () => {}, get: () => ({ mux: t.h.mux, host: { workspaceRoot: t.h.root } }),
    mcpServersForBridgeSpawn: () => null, defaultCwdForLocation: () => t.h.root, rpc: async () => ({}) } as any);
}

/** `/seam config set effort:` as the slash command applies it. */
async function setEffort(t: Awaited<ReturnType<typeof host>>, orch: any, effort: string) {
  const values = { effort };
  const request = { json: null, rebuild: false,
    values: { ...Object.fromEntries(CONFIG_SET_FIELD_NAMES.map(key => [key, null])), ...values },
    supplied: ["effort"] } as unknown as ConfigSetRequest;
  const channel = { platform: "discord", id: THREAD };
  const plan = orch.getConfigApplyPlan();
  const record = t.h.store.get(t.h.record.id)!;
  const prepared = await plan.prepareConfigSet(record, channel, request);
  if (!prepared.ok) throw new Error(prepared.message);
  return plan.applyPreparedConfigSet(record, channel, request, prepared.prepared,
    { id: "fixture-user", name: "Fixture" }, { retireRuntime: true, applyName: false });
}

it("runs messages after a restart when the agent refuses the effort saved while its host was away", async () => {
  const t = await host("low");
  const first = await t.boot();
  await t.typed(first.orch, "one");
  await t.restart(first, () => setEffort(t, first.orch, "high").catch(() => {}));
  await t.refuseEffort();
  let second = await t.boot();

  const footer = await t.typed(second.orch, "two");
  expect(t.refusalNotices()).toEqual([
    "⚠️ Could not apply the saved effort `high`: fixture rejected option. Continuing with `low`.",
  ]);
  expect(footer).toContain("low effort");
  expect(footer).not.toContain("high effort");

  expect(await t.typed(second.orch, "three")).toContain("low effort");
  expect(t.refusalNotices()).toHaveLength(1);

  // Another restart, the same process: it is still on `low`.
  await t.restart(second);
  second = await t.boot();
  expect(await t.typed(second.orch, "again")).toContain("low effort");
  expect(t.refusalNotices()).toHaveLength(1);

  // A new agent process refuses it again, silently. It is on its own default.
  await second.router.invalidate(t.h.record.id);
  expect(await t.typed(second.orch, "four")).toContain("default effort");
  expect(t.refusalNotices()).toHaveLength(1);

  // Once a level is accepted on the running agent (`configure_thread`), the card
  // shows it and a later refusal is news.
  await t.acceptEffort();
  const record = t.h.store.get(t.h.record.id)!;
  expect(await second.orch.getRuntimeTransition().configure(record, record, { effort: "low" }))
    .toMatchObject({ ok: true, runtimeReloaded: false });
  expect(await t.typed(second.orch, "five")).toContain("low effort");
  await setEffort(t, second.orch, "high");
  await second.router.invalidate(t.h.record.id);
  await t.refuseEffort();
  await t.typed(second.orch, "six");
  expect(t.refusalNotices()).toHaveLength(2);
}, 90_000);

it("runs the message when a starting agent refuses the saved effort, and says so once across a restart", async () => {
  const t = await host("high");
  await t.refuseEffort();
  const first = await t.boot();
  expect(await t.typed(first.orch, "one")).toContain("default effort");
  first.stop();
  await first.router.disposeAll();
  const second = await t.boot();
  expect(await t.typed(second.orch, "two")).toContain("default effort");
  expect(t.refusalNotices()).toEqual([
    "⚠️ Could not apply the saved effort `high`: fixture rejected option. Continuing with the agent's current effort.",
  ]);
}, 60_000);

it("reports the effort Copilot kept once across a controller restart", async () => {
  const t = await host("high", { agentId: "copilot", effortReply: "medium",
    promptChunks: [{ text: "ok", messageId: "reply" }] });
  const first = await t.boot();
  expect(await t.typed(first.orch, "one")).toContain("medium effort");
  await t.restart(first);
  const second = await t.boot();
  expect(await t.typed(second.orch, "two")).toContain("medium effort");

  expect(t.refusalNotices()).toEqual([expect.stringMatching(/requested `high`.*reported `medium`.*Continuing with `medium`/s)]);
  const saved = t.h.store.readConfig(t.h.store.get(t.h.record.id)!);
  expect(saved).toMatchObject({ reasoningEffort: "high", keptSettings: { effort: "medium" },
    effortRefusalTold: expect.stringContaining(":high") });
}, 60_000);

it("fails an explicit Copilot config set when the reply reports a different effort", async () => {
  const t = await host("default", { agentId: "copilot", effortReply: "medium",
    promptChunks: [{ text: "ok", messageId: "reply" }] });
  const { orch } = await t.boot();
  await t.typed(orch, "one");

  expect(await setEffort(t, orch, "high")).toMatchObject({
    ok: false, message: expect.stringMatching(/requested `high`.*reported `medium`/),
  });
  expect(t.h.store.readConfig(t.h.store.get(t.h.record.id)!).reasoningEffort).toBe("default");
  expect(t.refusalNotices()).toEqual([]);
}, 60_000);

it("fails `/seam effort` and `/seam config set` with the agent's reason when a running agent refuses", async () => {
  const t = await host("low");
  const { orch } = await t.boot();
  const saved = () => t.h.store.readConfig(t.h.store.get(t.h.record.id)!).reasoningEffort;
  await t.typed(orch, "one");
  await t.refuseEffort();

  expect(await setEffort(t, orch, "high")).toMatchObject({ ok: false,
    message: expect.stringContaining("fixture rejected option") });
  expect(saved()).toBe("low");

  await t.typed(orch, "two");
  await expect(orch.getRuntimeTransition().applyEffortChange(t.h.store.get(t.h.record.id)!, "high"))
    .rejects.toThrow("fixture rejected option");
  // As before, `/seam effort` keeps the level, and the next message still runs.
  expect(saved()).toBe("high");
  expect(await t.typed(orch, "three")).toContain("default effort");
}, 90_000);

it("fails a fresh session asked for by a person when its agent refuses the saved effort", async () => {
  const t = await host("high");
  await t.refuseEffort();
  const { orch } = await t.boot();
  await t.typed(orch, "one");
  await expect(orch.getRuntimeTransition().reset(t.h.store.get(t.h.record.id)!))
    .rejects.toThrow("fixture rejected option");
}, 60_000);

it("counts Codex's and Copilot's refusal codes, and not session-not-found", async () => {
  const t = await host("low");
  const { router, orch } = await t.boot();
  await t.typed(orch, "one");
  const apply = () => router.getRuntime(t.h.record.id)!.applyEffort("reasoning_effort", "high");
  await t.refuseEffort(-32603);
  await expect(apply()).resolves.toBeUndefined();
  await t.refuseEffort(-32002);
  await expect(apply()).rejects.toMatchObject({ code: -32002 });
}, 60_000);

it("fails a run on its own process with the agent's reason, as schedules, ingest and pipeline stages are", async () => {
  const t = await host("high");
  await t.refuseEffort();
  const { router, orch } = await t.boot();
  spawningHub(orch, t);
  const result = await (orch as any).injectTurn(t.h.store.get(t.h.record.id)!, "continue on its own", {
    session: "isolated", profile: router.getProfile("codex"), cwd: t.h.root, location: "fixture", effort: "high" });
  expect(result.error).toContain("fixture rejected option");
  expect((await t.h.requests()).filter(row => row.method === "session/prompt")).toEqual([]);
}, 60_000);

it("says a refusal again after the default, and for another model", async () => {
  const t = await host("high");
  await t.refuseEffort();
  const { router, orch } = await t.boot();
  const record = () => t.h.store.get(t.h.record.id)!;
  await t.typed(orch, "one");
  expect(t.refusalNotices()).toHaveLength(1);

  await orch.getRuntimeTransition().applyEffortChange(record(), "default");
  await router.invalidate(t.h.record.id);
  await orch.getRuntimeTransition().applyEffortChange(record(), "high");
  await t.typed(orch, "two");
  expect(t.refusalNotices()).toHaveLength(2);

  await router.invalidate(t.h.record.id);
  t.h.store.upsert({ ...record(), configJson: JSON.stringify({ ...t.h.store.readConfig(record()), model: "other" }) });
  await t.typed(orch, "three");
  expect(t.refusalNotices()).toHaveLength(3);
}, 90_000);

it("runs on the model and effort the re-attached agent has when it refuses the saved model", async () => {
  // Copilot switches model on the running process. Every prompt ends at once, its `/context` probe too.
  const t = await host("low", { agentId: "copilot", promptChunks: [{ text: "ok", messageId: "reply" }] });
  const first = await t.boot();
  await t.typed(first.orch, "one");
  await t.restart(first, async () => {
    const values = { model: "other", effort: "high" };
    const request = { json: null, rebuild: false,
      values: { ...Object.fromEntries(CONFIG_SET_FIELD_NAMES.map(key => [key, null])), ...values },
      supplied: ["model", "effort"] } as unknown as ConfigSetRequest;
    const channel = { platform: "discord", id: THREAD };
    const plan = first.orch.getConfigApplyPlan();
    const record = t.h.store.get(t.h.record.id)!;
    const prepared = await plan.prepareConfigSet(record, channel, request);
    if (!prepared.ok) throw new Error(prepared.message);
    await plan.applyPreparedConfigSet(record, channel, request, prepared.prepared,
      { id: "fixture-user", name: "Fixture" }, { retireRuntime: true, applyName: false }).catch(() => {});
  });
  await t.refuseModel();
  const second = await t.boot();
  const notices = () => t.h.notices.map(n => n.text).filter(text => text.includes("saved model"));
  const running = (footer: string) => {
    expect(t.cards.at(-1)).toMatchObject({ status: { model: "default" } });
    expect(footer).toContain("low effort");
  };

  await t.typed(second.orch, "two");
  running(await t.typed(second.orch, "three"));
  // The same process again: the turns since have recorded the saved model.
  await t.restart(second);
  const third = await t.boot();
  running(await t.typed(third.orch, "four"));

  expect(notices()).toEqual([expect.stringMatching(/`other`.*fixture rejected option.*Continuing with `default`\./)]);
  expect(t.refusalNotices()).toEqual([]);
  const requests = await t.h.requests();
  const prompts = requests.filter(row => row.method === "session/prompt"
    && row.params.prompt.some((part: any) => part.text?.includes("continue t")
      || part.text?.includes("continue f")));
  // All three ran, on the process that was re-attached, and it was never given the new effort.
  expect(new Set(prompts.map(row => row.pid)).size).toBe(1);
  expect(prompts).toHaveLength(3);
  expect(requests.filter(row => row.method === "session/set_config_option"
    && row.params.configId === "reasoning_effort" && row.params.value === "high")).toEqual([]);
}, 120_000);
