import { testSessionRouter } from "./helpers/session-fixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeClaudeProfile } from "../packages/adapters/src/profiles/claude.js";
import { fetchCopilotUsage, makeCopilotProfile } from "../packages/adapters/src/profiles/copilot.js";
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

describe("whoami through the real readers", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "seam-whoami-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); fs.rmSync(home, { recursive: true, force: true }); });

  const write = (name: string, text: string) => fs.writeFileSync(path.join(home, name), text);
  const copilot = () => makeCopilotProfile({ cliPath: "copilot", configDir: home, defaultModel: "default" });
  const claude = () => makeClaudeProfile({ configDir: home, defaultModel: "default", directAnthropic: true });
  // As Copilot CLI 1.0.129 writes it: comment lines, then values that hold `//`.
  const signedIn = `// User settings belong in settings.json.
  // This file is managed automatically.
{ "lastLoggedInUser": { "host": "https://github.com", "login": "test-user" },
  "copilotTokens": { "https://github.com:test-user": "not-a-real-token" } }
`;

  it("reads Copilot's account past its comment lines", async () => {
    write("config.json", signedIn);
    await expect(copilot().whoami!()).resolves.toEqual({ login: "test-user", host: "https://github.com" });
  });

  it("says the account couldn't be read, without quoting the file", async () => {
    write("config.json", `// managed\n{ "copilotTokens": { "k": not-a-real-token } }`);
    const profile = copilot();
    const h = fixture("copilot", "remote", undefined, () => profile.whoami!());
    await h.orch.cmdWhoami(h.interaction);
    expect(h.interaction.editReply).toHaveBeenCalledWith({
      content: "Couldn't read the Copilot account: config.json is not valid JSON.",
    });
    fs.rmSync(path.join(home, "config.json"));
    fs.mkdirSync(path.join(home, "config.json"));
    await expect(profile.whoami!()).rejects.toThrow("config.json could not be opened (EISDIR)");
  });

  it("still reports Copilot usage when the file can't be read", async () => {
    write("config.json", "{ broken");
    await expect(fetchCopilotUsage(home)).resolves.toMatchObject({ login: null, plan: null });
  });

  it.each([
    ["copilot", copilot, "config.json", signedIn],
    ["claude", claude, ".credentials.json", JSON.stringify({ email: "test-user@example.invalid" })],
  ])("sees a %s sign-in made after it first answered", async (_agent, make, file, text) => {
    const profile = make();
    await expect(profile.whoami!()).resolves.toBeNull();
    write(file, text);
    await expect(profile.whoami!()).resolves.toMatchObject({ login: expect.stringContaining("test-user") });
  });

  it.each([
    ["copilot", copilot, "config.json", (who: string) => signedIn.replaceAll("test-user", who)],
    ["claude", claude, ".credentials.json", (who: string) => JSON.stringify({ email: `${who}@example.invalid` })],
  ])("shows the %s account as it is now, not the one it read before", async (_agent, make, file, account) => {
    const profile = make();
    write(file, account("first-user"));
    await expect(profile.whoami!()).resolves.toMatchObject({ login: expect.stringContaining("first-user") });
    write(file, account("second-user"));
    await expect(profile.whoami!()).resolves.toMatchObject({ login: expect.stringContaining("second-user") });
    fs.rmSync(path.join(home, file));
    await expect(profile.whoami!()).resolves.toBeNull();
  });

  it("says a token host signs in with a token, with no login hint and no value", async () => {
    write(".credentials.json", JSON.stringify({ email: "stored@example.invalid" }));
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "not-a-real-token");
    const profile = claude();
    const h = fixture("claude", "remote", undefined, () => profile.whoami!());
    await h.orch.cmdWhoami(h.interaction);
    expect(h.interaction.editReply).toHaveBeenCalledWith({
      content: "Agent `claude` signs in with a token on this host (`CLAUDE_CODE_OAUTH_TOKEN` is set).",
    });
  });

  it("does not say that about Claude on Vertex, which does not use the token", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "not-a-real-token");
    const vertex = makeClaudeProfile({ id: "claude-vertex", configDir: home, defaultModel: "default",
      extraEnv: { CLAUDE_CODE_USE_VERTEX: "1" } });
    await expect(vertex.whoami!()).resolves.toBeNull();
  });
});
