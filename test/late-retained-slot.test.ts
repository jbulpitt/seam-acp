import { pino } from "pino";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { ScheduledPromptManager } from "../packages/core/src/core/scheduled-prompts/manager.js";
import { scheduledOccurrenceKey } from "../packages/core/src/core/scheduled-prompts/occurrence-store.js";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";

const executables = await prepareSessionExecutables();
afterAll(() => executables.close());
afterEach(() => vi.restoreAllMocks());

it.each([true, false])("a scheduled continuation uses a retained slot arriving after boot inventory=%s", async late => {
  const h = await savedSessionHost(executables);
  const router = h.makeRouter();
  const panels: unknown[] = [];
  const orch = h.makeOrchestrator(router, {
    sendPanel: async (_channel: unknown, panel: unknown) => { panels.push(panel); return { channel: _channel, id: "owned-card" }; },
  });
  let manager: ScheduledPromptManager | undefined;
  try {
    const runtime = await router.getOrStartRuntime(h.record);
    const slot = runtime.getSlot()!;
    const before = (await h.client.listSlots()).health.find(row => row.slot === slot)!;
    const configurations = h.commands.filter(row => row.type === "rpc" && row.method === "spawn").length;
    const list = (h.server as any).listSlots.bind(h.server);
    const inventory = vi.spyOn(h.server as any, "listSlots");
    if (late) inventory.mockImplementationOnce(async (...args: unknown[]) => ({ ...await list(...args), slots: [], health: [] }));
    await h.restartBridge();
    inventory.mockRestore();
    await h.mux.sendCmd("listSlots", {});
    const now = new Date().toISOString();
    const row: ScheduledPrompt = { id: "owned-schedule", platform: "discord", channelRef: h.record.channelRef,
      parentRef: null, name: "Synthetic retained continuation", promptText: "continue synthetic request",
      cron: "0 0 1 1 *", timezone: "UTC", model: null, cwd: null, targetChannel: null,
      outputType: "card", sessionMode: "live", catchupSeconds: 0, enabled: true, legacyAttachmentCount: 0,
      createdBy: "fixture-user", createdUtc: now, updatedUtc: now, lastRunUtc: null, lastStatus: null,
      nextRunUtc: null, pinnedSessionId: null };
    h.store.upsertScheduled(row);
    await orch.loadPlugins();
    manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }),
      resolveExecution: record => orch.scheduleExecution(record),
      onFire: (id, occurrence) => orch.runScheduledPrompt(id, occurrence) });
    const key = scheduledOccurrenceKey(row.id);
    await manager["fire"](row.id, key);
    const attempt = h.store.turnAttempts.get(key.id);
    const requests = await h.requests();
    console.info(JSON.stringify({ late, outcome: attempt?.outcome?.status, error: attempt?.outcome?.error,
      submissions: attempt?.submissions?.map(({ phase, outcome, acceptance }) => ({ phase, outcome, acceptance })),
      nativePromptCalls: requests.filter(row => row.method === "session/prompt").length,
      deliveryDone: attempt?.deliveryDone, sameNativePid: (await h.client.listSlots()).health.find(row => row.slot === slot)?.pid === before.pid }));
    expect(attempt, JSON.stringify(attempt?.outcome)).toMatchObject({ state: "completed", deliveryDone: true,
      generation: 1, outcome: { status: "completed" } });
    expect(attempt?.submissions).toHaveLength(1);
    expect(attempt?.submissions?.[0]?.phase).toBe("local_write_completed");
    expect(h.store.getScheduled(row.id)?.lastStatus).toBe("ok");
    expect(requests.filter(row => row.method === "initialize")).toHaveLength(1);
    expect(requests.filter(row => row.method === "session/load")).toHaveLength(1);
    expect(requests.filter(row => row.method === "session/prompt")).toHaveLength(1);
    expect(requests.find(row => row.method === "session/prompt")?.params.sessionId).toBe(SAVED_SESSION);
    expect(h.notices.filter(row => row.text.includes("resumed ok"))).toHaveLength(1);
    expect(router.getRuntime(h.record.id)).toBe(runtime);
    expect((await h.client.listSlots()).health.find(row => row.slot === slot)).toMatchObject({
      pid: before.pid, alive: true, attached: true });
    expect(h.commands.filter(row => row.type === "rpc" && row.method === "spawn")).toHaveLength(configurations);
    expect(h.commands.filter(row => row.type === "kill")).toEqual([]);
  } finally { manager?.stop(); await h.close(); }
}, 25_000);
