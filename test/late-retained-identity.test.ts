import { pino } from "pino";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { ScheduledPromptManager } from "../packages/core/src/core/scheduled-prompts/manager.js";
import { scheduledOccurrenceKey } from "../packages/core/src/core/scheduled-prompts/occurrence-store.js";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";
import type { OutputLog } from "../packages/bridge/src/output-log.js";

const executables = await prepareSessionExecutables();
afterAll(() => executables.close());
afterEach(() => vi.restoreAllMocks());
function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() };
}

it.each([1, 3])("refreshes expired late identity before %s cold inventory readers publish", async readers => {
  const h = await savedSessionHost(executables);
  const previous = h.makeRouter();
  let manager: ScheduledPromptManager | undefined;
  const release = deferred();
  try {
    const old = await previous.getOrStartRuntime(h.record);
    const slot = old.getSlot()!;
    const before = (await h.client.listSlots()).health.find(row => row.slot === slot)!;
    await old.detach();
    const log = (h.server as unknown as { outputLog: OutputLog }).outputLog;
    const frames = log.since(slot, 0).frames;
    expect(frames.length).toBeGreaterThan(0);
    const throughSeq = frames.at(-1)!.seq;
    await h.client.ack({ slot, throughSeq });
    expect(log.since(slot, 0, Date.now() + 5 * 60_000 + 1).frames).toEqual([]);
    const list = (h.server as any).listSlots.bind(h.server);
    const boot = vi.spyOn(h.server as any, "listSlots").mockImplementationOnce(async (...args: unknown[]) =>
      ({ ...await list(...args), slots: [], health: [] }));
    await h.restartBridge();
    boot.mockRestore();
    const oldMux = h.mux;
    h.reconnectController(true);
    expect(h.mux).not.toBe(oldMux);
    const router = h.makeRouter();
    expect(router.hasRuntime(h.record.id)).toBe(false);
    const write = h.client.write.bind(h.client), entered = deferred();
    let reports = 0;
    vi.spyOn(h.client, "write").mockImplementation(async (id, bytes) => {
      if (id === slot && JSON.parse(String(bytes)).type === "report_recovery") {
        reports++; entered.resolve(); await release.promise;
      }
      return write(id, bytes);
    });
    const subscribe = vi.spyOn(h.client, "subscribe");
    const listed = deferred(), rawList = h.client.listSlots.bind(h.client);
    let inventoryReplies = 0;
    vi.spyOn(h.client, "listSlots").mockImplementation(async params => {
      const reply = await rawList(params);
      if (++inventoryReplies === readers) listed.resolve();
      return reply;
    });
    const published: any[] = [];
    const inventories = Array.from({ length: readers }, () => h.mux.sendCmd("listSlots", {})
      .then(row => { published.push(row); return row; }));
    await Promise.race([entered.promise, Promise.all(inventories)]);
    await listed.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(published, JSON.stringify(published)).toHaveLength(0);
    expect(reports).toBe(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    release.resolve();
    const results = await Promise.all(inventories);
    for (const result of results) expect(result.health.find((row: any) => row.slot === slot)).toMatchObject({
      pid: before.pid, alive: true, session: { acpSessionId: SAVED_SESSION, busy: false },
    });
    expect(reports).toBe(1);
    const configurations = h.commands.filter(row => row.type === "rpc" && row.method === "spawn").length;
    const now = new Date().toISOString();
    const row: ScheduledPrompt = { id: "cold-owned-schedule", platform: "discord", channelRef: h.record.channelRef,
      parentRef: null, name: "Cold synthetic continuation", promptText: "continue synthetic request",
      cron: "0 0 1 1 *", timezone: "UTC", model: null, cwd: null, targetChannel: null,
      outputType: "card", sessionMode: "live", catchupSeconds: 0, enabled: true, legacyAttachmentCount: 0,
      createdBy: "fixture-user", createdUtc: now, updatedUtc: now, lastRunUtc: null, lastStatus: null,
      nextRunUtc: null, pinnedSessionId: null };
    h.store.upsertScheduled(row);
    const orch = h.makeOrchestrator(router);
    await orch.loadPlugins();
    manager = new ScheduledPromptManager({ store: h.store, logger: pino({ level: "silent" }),
      resolveExecution: record => orch.scheduleExecution(record),
      onFire: (id, occurrence) => orch.runScheduledPrompt(id, occurrence) });
    const key = scheduledOccurrenceKey(row.id);
    await manager["fire"](row.id, key);
    const attempt = h.store.turnAttempts.get(key.id);
    expect(attempt, JSON.stringify(attempt?.outcome)).toMatchObject({ state: "completed", generation: 1,
      deliveryDone: true, outcome: { status: "completed" } });
    expect(attempt?.submissions).toHaveLength(1);
    const requests = await h.requests();
    expect(requests.filter(row => row.method === "initialize")).toHaveLength(1);
    expect(requests.filter(row => row.method === "session/load")).toHaveLength(1);
    expect(requests.filter(row => row.method === "session/new")).toHaveLength(0);
    expect(requests.filter(row => row.method === "session/prompt")).toHaveLength(1);
    expect(requests.find(row => row.method === "session/prompt")?.params.sessionId).toBe(SAVED_SESSION);
    expect(h.notices.filter(row => row.text.includes("resumed ok"))).toHaveLength(1);
    expect(router.getRuntime(h.record.id)).not.toBe(old);
    expect(router.getRuntime(h.record.id)?.getSlot()).toBe(slot);
    expect((await h.client.listSlots()).health.find(row => row.slot === slot)).toMatchObject({
      pid: before.pid, alive: true, attached: true });
    expect(h.commands.filter(row => row.type === "rpc" && row.method === "spawn")).toHaveLength(configurations);
    expect(h.commands.filter(row => row.type === "kill")).toEqual([]);
  } finally { release.resolve(); manager?.stop(); await h.close(); }
}, 25_000);
