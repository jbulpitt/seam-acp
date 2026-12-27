import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readSessiondProcessIdentity } from "../packages/bridge/src/sessiond-server.js";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

it("leaves the original reply for another controller when shutdown rejects a retained acquisition", async () => {
  const reply = "ORIGINAL-REPLY";
  const host = await savedSessionHost({ ...executables, promptGate: true, finalText: reply });
  const posted: string[] = [];
  const post = async (channel: unknown, content: unknown) => {
    posted.push(JSON.stringify(content));
    return { channel, id: `fixture-post-${posted.length}` };
  };
  const boot = async () => {
    const router = host.makeRouter();
    const orchestrator = host.makeOrchestrator(router, {
      sendMessage: post, sendPanel: post, editPanel: post, editMessage: post,
      findMessageByNonce: async () => ({ status: "absent" }),
    }, { SEAM_TURN_RESUME_ENABLED: true });
    await orchestrator.loadPlugins();
    return { router, orchestrator };
  };
  try {
    const first = await boot();
    const messageId = "fixture-running";
    const attemptId = `inbound-${messageId}`;
    const attempt = () => host.store.turnAttempts.get(attemptId);
    const prompts = async () => (await host.requests()).filter(row => row.method === "session/prompt");
    const original = first.orchestrator.submitUserMessage({
      messageId, channel: { platform: "discord", id: host.record.channelRef },
      authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: "hold this reply",
    }).catch(() => {});
    await vi.waitFor(async () => {
      expect(attempt()?.remoteRecovery).toBeDefined();
      expect(await prompts()).toHaveLength(1);
    }, { timeout: 10_000 });
    const { slot } = attempt()!.remoteRecovery!;
    const [{ pid: agentPid }] = await prompts();
    const readSlot = async () => (await host.client.listSlots()).health.find(row => row.slot === slot);
    const initial = await readSlot();
    expect(initial).toMatchObject({ alive: true, pid: expect.any(Number) });
    first.orchestrator.suspendForRestart();
    await first.router.disposeAll();
    await original;
    expect(attempt()?.state).toBe("suspended");
    host.reconnectController(true);

    const middle = await boot();
    const fence = middle.orchestrator["runtimeAcquisitionFence"](attemptId);
    let shutdown: Promise<void> | undefined;
    const commandCursor = host.commands.length;
    await expect(middle.router.getOrStartRuntime(host.record, undefined, () => {
      expect(host.mux.isBound(slot)).toBe(true);
      expect(middle.router.hasRuntime(host.record.id)).toBe(false);
      middle.orchestrator.suspendForRestart();
      shutdown = middle.router.disposeAll();
      fence();
    })).rejects.toMatchObject({ suspension: "shutdown", reason: expect.stringContaining("provider acquisition") });
    await shutdown;
    const afterShutdown = await readSlot();
    expect(afterShutdown).toMatchObject({ alive: true, pid: initial?.pid });
    expect(readSessiondProcessIdentity(agentPid)).toBeDefined();
    expect(host.commands.slice(commandCursor).filter(frame => frame.type === "kill")).toEqual([]);
    expect(host.mux.isBound(slot)).toBe(false);

    host.reconnectController(true);
    const next = await boot();
    const adopted = next.orchestrator["adoptRemoteRecoveryOwned"](attempt()!);
    await vi.waitFor(() => expect(next.router.getRuntime(host.record.id)?.getSlot()).toBe(slot));
    await host.releasePrompt();
    await adopted;
    await vi.waitFor(() => expect(attempt()?.state).toBe("completed"));
    expect(posted.filter(text => text.includes(reply))).toHaveLength(1);
    expect((await prompts()).map(row => row.pid)).toEqual([agentPid]);
    expect((await host.requests()).filter(row => row.method === "session/cancel")).toEqual([]);
  } finally {
    await host.close();
  }
}, 30_000);

it("stops a process created by an acquisition that was rejected before caching", async () => {
  const host = await savedSessionHost(executables);
  try {
    const router = host.makeRouter();
    const superseded = new Error("fixture acquisition lost its attempt");
    await expect(router.getOrStartRuntime(host.record, undefined, () => { throw superseded; })).rejects.toBe(superseded);
    const [{ pid }] = (await host.requests()).filter(row => row.method === "session/load");
    expect(router.hasRuntime(host.record.id)).toBe(false);
    expect(readSessiondProcessIdentity(pid)).toBeUndefined();
    expect((await host.client.listSlots()).health.filter(row => row.alive)).toEqual([]);
  } finally {
    await host.close();
  }
}, 20_000);
