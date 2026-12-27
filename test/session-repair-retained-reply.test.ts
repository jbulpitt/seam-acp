import { promises as fs } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { claudeProjectSlug } from "../packages/adapters/src/claude-project-slug.js";
import { makeClaudeProfile } from "../packages/adapters/src/profiles/claude.js";
import { readSessiondProcessIdentity } from "../packages/bridge/src/sessiond-server.js";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

it.each(["attached", "suspended", "reattached"] as const)("preserves the reply when Repair is confirmed while %s", async phase => {
  const answer = "ORIGINAL-REPAIR-REPLY";
  const host = await savedSessionHost({ ...executables, agentId: "claude", promptGate: true, finalText: answer });
  const controllers: Array<Awaited<ReturnType<typeof boot>>> = [];
  const posted: string[] = [];
  const post = async (channel: unknown, payload: unknown) => {
    posted.push(JSON.stringify(payload));
    return { channel, id: `fixture-post-${posted.length}` };
  };
  async function boot() {
    const router = host.makeRouter();
    const orchestrator = host.makeOrchestrator(router, {
      sendMessage: post, sendPanel: post, editMessage: post, editPanel: post,
      findMessageByNonce: async () => ({ status: "absent" }),
    }, { SEAM_TURN_RESUME_ENABLED: true });
    orchestrator.setBridgeHub({
      connectedIds: () => new Set(["fixture"]), isBridgeReady: () => true,
      muxFor: () => host.mux, onBridgeReady: () => () => {},
    } as never);
    await orchestrator.loadPlugins();
    return { router, orchestrator };
  }
  let submitted: Promise<void> | undefined;
  let adopted: Promise<boolean> | undefined;
  try {
    const messageId = "repair-fixture";
    const attempt = () => host.store.turnAttempts.get(`inbound-${messageId}`);
    const prompts = async () => (await host.requests()).filter(row => row.method === "session/prompt");
    const first = await boot();
    controllers.push(first);
    submitted = first.orchestrator.submitUserMessage({
      messageId, channel: { platform: "discord", id: host.record.channelRef },
      authorId: "fixture-user", authorName: "Fixture", authorIsBot: false, text: "hold this reply",
    }).catch(() => {});
    await vi.waitFor(async () => {
      expect(attempt()?.remoteRecovery).toBeDefined();
      expect(await prompts()).toHaveLength(1);
    }, { timeout: 10_000 });
    const [{ pid }] = await prompts();
    const { slot, acpSessionId } = attempt()!.remoteRecovery!;

    let current = first;
    if (phase !== "attached") {
      first.orchestrator.suspendForRestart();
      await first.router.disposeAll();
      await submitted;
      expect(attempt()?.state).toBe("suspended");
      host.reconnectController(true);
      current = await boot();
      controllers.push(current);
      if (phase === "reattached") {
        adopted = current.orchestrator["adoptRemoteRecoveryOwned"](attempt()!);
        await vi.waitFor(() => expect(current.router.getRuntime(host.record.id)?.getSlot()).toBe(slot));
      }
    }
    const record = host.store.get(host.record.id)!;
    const claudeDir = path.join(host.root, "claude-repair");
    const project = path.join(claudeDir, "projects", claudeProjectSlug(host.root));
    const history = path.join(project, `${acpSessionId}.jsonl`);
    const original = ["assistant", "user"].map(type =>
      JSON.stringify({ type, message: { content: [{ type: "text", text: type }] } }),
    ).join("\n");
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(history, original);
    const profile = makeClaudeProfile({ defaultModel: "default", configDir: claudeDir });
    const actions = current.orchestrator["makeSessionActions"](record, profile, profile.sessionManager!,
      { agentId: "claude", location: "fixture" }, host.root);

    await expect(actions.repair(acpSessionId)).rejects.toThrow("A reply is still in progress");
    expect(await fs.readFile(history, "utf8")).toBe(original);
    expect((await host.client.listSlots()).health.find(row => row.slot === slot)?.alive).toBe(true);
    expect(readSessiondProcessIdentity(pid)).toBeDefined();
    expect(host.commands.filter(frame => frame.type === "kill")).toEqual([]);

    if (phase === "suspended") {
      adopted = current.orchestrator["adoptRemoteRecoveryOwned"](attempt()!);
      await vi.waitFor(() => expect(current.router.getRuntime(host.record.id)?.getSlot()).toBe(slot));
    }
    await host.releasePrompt();
    await (adopted ?? submitted);
    await vi.waitFor(() => expect(attempt()?.state).toBe("completed"));
    expect(posted.filter(text => text.includes(answer))).toHaveLength(1);
    expect((await prompts()).map(row => row.pid)).toEqual([pid]);
  } finally {
    for (const { orchestrator, router } of controllers.reverse()) {
      orchestrator.suspendForRestart();
      await router.disposeAll();
    }
    await Promise.allSettled([submitted, adopted]);
    await host.close();
  }
}, 35_000);
