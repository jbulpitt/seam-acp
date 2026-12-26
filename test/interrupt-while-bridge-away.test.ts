/** Which force-kills wait for an absent bridge, on a real router, mux and sessiond (#1406). */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

/** A typed turn the agent is still working on. */
async function activeTurn(timeoutSeconds = 60) {
  const h = await savedSessionHost({ ...executables, promptGate: true });
  cleanups.push(() => h.close());
  const router = h.makeRouter();
  const orch = h.makeOrchestrator(router, {
    sendPanel: async (channel: unknown) => ({ channel, id: "working-card" }),
  });
  const internal = orch as any;
  internal.config.TURN_TIMEOUT_SECONDS = timeoutSeconds;
  await orch.loadPlugins();
  const now = new Date().toISOString();
  const message = { messageId: "1406-held-turn", channel: { platform: "discord", id: h.record.channelRef },
    authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: "long work" };
  h.store.admitInbound({ ...message, platform: "discord", channelRef: h.record.channelRef,
    parentRef: null, sessionRecordId: h.record.id, attachments: [], createdUtc: now });
  h.store.claimInbound(message.messageId, 0, now);
  const run = (internal.handleIncomingMessageInner(message) as Promise<void>).catch(() => {});
  await vi.waitFor(async () => expect((await h.requests())
    .filter(row => row.method === "session/prompt")).toHaveLength(1), { timeout: 10_000 });
  const alive = async () => (await h.client.listSlots()).health.filter(row => row.alive).map(row => row.slot);
  const kills = () => h.commands.filter(frame => frame.type === "kill");
  const [slot] = await alive();
  return { h, router, orch, internal, run, alive, kills, slot };
}

function forceCancel(channelId: string) {
  return {
    commandName: "seam", channelId, user: { id: "fixture-user" },
    options: { getString: () => null, getBoolean: (name: string) => name === "force" ? true : null,
      getSubcommand: () => "cancel", getSubcommandGroup: () => null },
    deferred: false, replied: false, ephemeral: false,
    deferReply: vi.fn(async () => {}), editReply: vi.fn(async () => {}),
    followUp: vi.fn(async () => {}), deleteReply: vi.fn(async () => {}), reply: vi.fn(),
  };
}

describe("a force-kill while the bridge is away", () => {
  it("leaves the agent running when a silence timeout asked for it", async () => {
    const t = await activeTurn(5);
    t.h.disconnectBridge();
    await t.run;
    expect(t.router.hasRuntime(t.h.record.id)).toBe(false);
    t.h.reconnectController();
    await pause(500);
    expect(t.kills()).toEqual([]);
    expect(await t.alive()).toEqual([t.slot]);
  }, 40_000);

  it("kills after reconnect when a person asked, and the next start waits for that", async () => {
    const t = await activeTurn();
    t.h.disconnectBridge();
    vi.spyOn(t.internal, "recordFromInteraction").mockReturnValue(t.h.record);
    await t.orch.handleSlashInteraction(forceCancel(t.h.record.channelRef) as never);
    await t.run;
    expect(t.kills()).toEqual([]);
    expect(await t.alive()).toEqual([t.slot]);

    // Hold the kill open so the next start finds the old slot still alive.
    let exited = false;
    const kill = t.h.slots.kill.bind(t.h.slots);
    vi.spyOn(t.h.slots, "kill").mockImplementationOnce(async (slot, forceAfterGrace) => {
      await pause(1_500);
      await kill(slot, forceAfterGrace);
      exited = true;
    });
    t.h.reconnectController();
    await t.router.getOrStartRuntime(t.h.store.get(t.h.record.id)!);
    expect(exited).toBe(true);
    expect(t.kills()).toEqual([{ slot: t.slot, type: "kill", forceAfterGrace: true }]);
    await vi.waitFor(async () => {
      const slots = await t.alive();
      expect(slots).toHaveLength(1);
      expect(slots).not.toContain(t.slot);
    }, { timeout: 10_000 });
  }, 40_000);
});
