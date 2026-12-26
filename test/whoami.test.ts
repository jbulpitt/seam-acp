import { testSessionRouter } from "./helpers/session-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { asLocalAdapter } from "@seam/adapters";
import { dispatchBridgeRpc } from "../packages/bridge/src/rpc.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

function fixture(agentId: string, location: string, rpcOverride?: () => Promise<unknown>, whoami?: () => Promise<any>) {
  const profile = asLocalAdapter({
    id: agentId, displayName: agentId, defaultModel: "default", whoami,
    spawn: () => { throw new Error("unused spawn"); },
  });
  const rpc = vi.fn(rpcOverride ?? (async () => dispatchBridgeRpc("whoami", {}, agentId, {
    adapters: new Map([[agentId, profile]]), workspaceRoot: "/repo",
  })));
  const orch = Object.assign(Object.create(Orchestrator.prototype), {
    config: { REPOS_ROOT: "/repo" },
    router: testSessionRouter({
      ensureSessionRecord: () => ({}),
      describeConfig: () => ({ agent: { value: agentId }, location: { value: location } }),
      getProfile: () => profile,
    }),
    bridgeHub: { rpc },
  });
  const interaction = {
    channelId: "thread", channel: { isThread: () => true, parentId: "parent" },
    deferred: true, replied: false, ephemeral: true, editReply: vi.fn(async () => {}),
  };
  return { orch, interaction, rpc };
}

describe("/seam whoami", () => {
  it("keeps the old-bridge cause through the real SessionRouter with missing host metadata", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-whoami-metadata-"));
    const store = new SessionStore(path.join(dir, "sessions.db"));
    try {
      const spawn = vi.fn(() => { throw new Error("provider must not start"); });
      const profiles = [asLocalAdapter({ id: "codex", harness: "codex", displayName: "codex", defaultModel: "default", spawn })];
      const router = new SessionRouter({ logger: pino({ level: "silent" }) as any, store, profiles,
        modelCatalog: fixtureModelCatalog(profiles), profileMetadata: () => undefined,
        defaultAgentId: "codex", defaultModel: "default", defaultCwd: dir,
        threadPresets: new Map([["thread", { location: "remote" }]]) });
      expect(router.getProfile("codex", "remote")?.harness).toBe("unknown");
      const h = fixture("codex", "remote", async () => null);
      Object.assign(h.orch, { router, config: { REPOS_ROOT: dir } });
      await h.orch.cmdWhoami(h.interaction);
      expect(h.rpc).toHaveBeenCalledWith("remote", "whoami", {}, "codex");
      expect(h.interaction.editReply).toHaveBeenCalledWith({ content: "Agent `codex` (codex) does not expose account info." });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      store.close(); fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["codex", "agy", "grok"])("reports %s's absent account-info capability on either host", async agentId => {
    for (const location of ["local", "remote"]) {
      const { orch, interaction, rpc } = fixture(agentId, location);
      await orch.cmdWhoami(interaction);
      expect(rpc).toHaveBeenCalledWith(location, "whoami", {}, agentId);
      expect(interaction.editReply).toHaveBeenCalledWith({
        content: `Agent \`${agentId}\` (${agentId}) does not expose account info.`,
      });
    }
  });

  it.each(["codex", "agy", "grok"])("retains the true cause for %s on an old bridge returning null", async agentId => {
    const { orch, interaction } = fixture(agentId, "remote", async () => null);
    await orch.cmdWhoami(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: `Agent \`${agentId}\` (${agentId}) does not expose account info.`,
    });
  });

  it("keeps Copilot's signed-in and signed-out results distinct", async () => {
    const signedIn = fixture("copilot", "remote", undefined, async () => ({ login: "test-user", host: "github.com" }));
    await signedIn.orch.cmdWhoami(signedIn.interaction);
    expect(signedIn.interaction.editReply).toHaveBeenCalledWith({
      content: "Agent `copilot` (copilot) is signed in as **test-user** (github.com).",
    });
    const signedOut = fixture("copilot", "remote", undefined, async () => null);
    await signedOut.orch.cmdWhoami(signedOut.interaction);
    expect(signedOut.interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining("no logged-in account found"),
    });
  });

  it.each([
    ["copilot", " Run `copilot login` on the host."],
    ["claude", " Run `claude /login` on the host."],
    ["claude-vertex", ""],
  ])("gives a signed-out %s only its own sign-in hint", async (agentId, hint) => {
    const { orch, interaction } = fixture(agentId, "remote", undefined, async () => null);
    await orch.cmdWhoami(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: `Agent \`${agentId}\` (${agentId}) — no logged-in account found.${hint}`,
    });
  });

  it("passes a host RPC failure through instead of replacing it with login advice", async () => {
    const { orch, interaction } = fixture("copilot", "remote", async () => { throw new Error("EACCES: account file unreadable"); });
    await orch.cmdWhoami(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith({ content: "EACCES: account file unreadable" });
  });
});
