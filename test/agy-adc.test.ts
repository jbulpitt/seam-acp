import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION, type SessionNotification } from "@agentclientprotocol/sdk";
import { makeAgyProfile, type AgentAdapter, type AgyAdcConfig } from "@seam/adapters";
import { createOrdinaryAgyFixture } from "./helpers/agy-runtime-fixture.js";
import { loadHostAdapterInventory, inventoryFromAdapters } from "../packages/bridge/src/inventory.js";
import { readAgyAdcProfiles } from "../packages/bridge/src/agy-adc-profiles.js";
import { buildApprovedEnvironment } from "../packages/adapters/src/agy-native-runtime.js";
import { createUsageProviderPort } from "../packages/core/src/core/quota/usage-provider.js";
import { quotaMcp } from "../packages/core/src/plugins/quota/mcp.js";
import { QuotaRegistry } from "../packages/core/src/core/quota/quota-registry.js";
import { harnessPreamble } from "../packages/core/src/core/agent-conventions.js";
import { canaryTargets } from "../packages/core/src/core/canary.js";

const fixtures = fileURLToPath(new URL("./fixtures/agy-native-capabilities/", import.meta.url));
const source = fileURLToPath(new URL("./fixtures/fake-agy-adc.mjs", import.meta.url));
const closes: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const f of closes.splice(0).reverse()) await f(); vi.restoreAllMocks(); });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-adc-profile-"));
  closes.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const consumerHome = path.join(root, "consumer");
  fs.mkdirSync(path.join(consumerHome, ".gemini/antigravity-cli"), { recursive: true });
  fs.writeFileSync(path.join(consumerHome, ".gemini/antigravity-cli/consumer-sentinel"), "consumer-only");
  const consumerState = {
    "seam_sessions.json": JSON.stringify({ schemaVersion: 1, backend: "agy-native-language-server-v1", sessions: {} }),
    "settings.json": JSON.stringify({ model: "gemini-4-hydrogen-high" }),
  };
  for (const [name, text] of Object.entries(consumerState)) fs.writeFileSync(path.join(consumerHome, ".gemini/antigravity-cli", name), text);
  const log = path.join(root, "launches.jsonl");
  const configs = ["cloud-one", "cloud-two"].map((id, i) => {
    const credentialsFile = path.join(root, id + ".json");
    fs.writeFileSync(credentialsFile, JSON.stringify({ type: i ? "service_account" : "authorized_user", quota_project_id: "project-" + i }));
    return { id, projectId: "project-" + i, credentialsFile, home: path.join(root, id), location: i ? "us" : "global" };
  });
  const baseEnv = { ...process.env, HOME: consumerHome, AGY_ADC_AUTH: "true", GOOGLE_APPLICATION_CREDENTIALS: "must-not-inherit", GOOGLE_CLOUD_QUOTA_PROJECT: "must-not-inherit" };
  const fixture = (adc?: AgyAdcConfig) => {
    const f = createOrdinaryAgyFixture({ source, cwd: root, baseEnv,
      credentialScope: adc ? "adc:" + adc.projectId : "consumer:test", ...(adc ? { adc } : {}),
      environment: { SEAM_AGY_CAPABILITY_FIXTURE_DIR: fixtures, SEAM_ADC_INVOCATIONS: log },
    });
    closes.push(f.cleanup); return f;
  };
  const rows = (): Array<{ args: string[]; home: string; adc: string | null; project: string | null; credentials: string | null; location: string | null; consumer: boolean; mcpConfig: { mcpServers: Record<string, unknown> } | null }> => fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(x => JSON.parse(x)) : [];
  return { root, configs, fixture, log, rows, consumerHome, consumerState, baseEnv };
}

async function endpoint(profile: AgentAdapter) {
  const child = profile.spawn();
  const updates: SessionNotification[] = [];
  const connection = new ClientSideConnection(() => ({
    async requestPermission() { return { outcome: { outcome: "cancelled" as const } }; },
    async sessionUpdate(update: SessionNotification) { updates.push(update); },
  }), ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  closes.push(async () => { const exit = once(child, "exit"); child.kill(); await exit; });
  await connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  return { connection, updates };
}

describe.sequential("configured ADC AGY profiles", () => {
  it("runs arbitrary identities with separate projects, credentials, native state and MCP homes", async () => {
    const f = setup();
    const profiles = f.configs.map(c => makeAgyProfile({ id: c.id, runtime: f.fixture(c).runtime, defaultModel: "gemini-4-neon-high" }));
    expect(profiles.map(profile => profile.id)).toEqual(f.configs.map(config => config.id));
    expect(profiles[0]!.catalog.scope().fingerprint).not.toBe(profiles[1]!.catalog.scope().fingerprint);
    const endpoints = await Promise.all(profiles.map(endpoint));
    const sessions: string[] = [];
    for (const [i, e] of endpoints.entries()) {
      const s = await e.connection.newSession({ cwd: f.root, mcpServers: [{ type: "http", name: "seam-mcp", url: "http://127.0.0.1:9/mcp", headers: [] }] });
      sessions.push(s.sessionId);
      expect(JSON.stringify(s.configOptions)).not.toContain("claude-opus");
      expect(JSON.stringify(s.configOptions)).toContain("gemini-4-carbon-high");
      await expect(e.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: "text", text: "capability-turn-one" }] })).resolves.toMatchObject({ stopReason: "end_turn" });
      const stateFile = path.join(f.configs[i]!.home, ".gemini/antigravity-cli/seam_sessions.json");
      expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).sessions[s.sessionId].cascadeId).toBeTruthy();
    }
    for (const [i, e] of endpoints.entries()) {
      const foreign = sessions[1 - i]!;
      await expect(e.connection.loadSession({ sessionId: foreign, cwd: f.root, mcpServers: [] })).rejects.toMatchObject({ data: { agentId: f.configs[i]!.id, errorKind: "session_gone" } });
      await expect(e.connection.resumeSession({ sessionId: foreign, cwd: f.root, mcpServers: [] })).rejects.toMatchObject({ data: { agentId: f.configs[i]!.id, errorKind: "session_gone" } });
      await e.connection.closeSession({ sessionId: sessions[i]! });
      await e.connection.resumeSession({ sessionId: sessions[i]!, cwd: f.root,
        mcpServers: [{ type: "http", name: "seam-mcp", url: "http://127.0.0.1:9/mcp", headers: [] }] });
      await expect(e.connection.prompt({ sessionId: sessions[i]!, prompt: [{ type: "text", text: "capability-turn-two" }] })).resolves.toMatchObject({ stopReason: "end_turn" });
    }
    const launches = f.rows().filter(x => x.args.includes("-p"));
    expect(launches).toHaveLength(4);
    for (const c of f.configs) {
      const mine = launches.filter(x => x.project === c.projectId);
      expect(mine).toHaveLength(2);
      expect(mine.every(x => x.adc === "true" && x.credentials === c.credentialsFile && x.location === c.location && !x.consumer)).toBe(true);
      // Closed-session temporary homes have already been removed; the active follow-up home remains.
      const active = mine.at(-1)!;
      expect(fs.realpathSync(path.join(active.home, ".gemini/antigravity-cli"))).toBe(path.join(c.home, ".gemini/antigravity-cli"));
      expect(mine.every(x => x.home.startsWith(c.home + path.sep))).toBe(true);
      expect(mine.every(x => !!x.mcpConfig?.mcpServers["seam-mcp"])).toBe(true);
      expect(mine[0]!.args).not.toContain("--conversation");
      const saved = JSON.parse(fs.readFileSync(path.join(c.home, ".gemini/antigravity-cli/seam_sessions.json"), "utf8"));
      const own = Object.values(saved.sessions)[0] as { cascadeId: string };
      expect(mine[1]!.args[mine[1]!.args.indexOf("--conversation") + 1]).toBe(own.cascadeId);
    }
    expect(fs.readFileSync(path.join(f.consumerHome, ".gemini/antigravity-cli/consumer-sentinel"), "utf8")).toBe("consumer-only");
    for (const [name, text] of Object.entries(f.consumerState)) {
      expect(fs.readFileSync(path.join(f.consumerHome, ".gemini/antigravity-cli", name), "utf8")).toBe(text);
    }
    const consumer = f.fixture();
    const proc = consumer.runtime.prepare(["models"], f.root, { stdio: ["ignore", "pipe", "pipe"] }).spawn();
    await once(proc, "close");
    expect(f.rows().at(-1)).toMatchObject({ home: f.consumerHome, adc: null, project: null, credentials: null, consumer: true });
    expect(makeAgyProfile({ runtime: consumer.runtime })).toMatchObject({ id: "agy", harness: "agy", provider: "google-antigravity" });
  }, 25_000);

  it("keeps a native ADC auth failure on the selected account without consumer fallback", async () => {
    const f = setup(); const c = f.configs[0]!;
    const profile = makeAgyProfile({ id: c.id, runtime: f.fixture(c).runtime, defaultModel: "gemini-4-neon-high" });
    const e = await endpoint(profile);
    const s = await e.connection.newSession({ cwd: f.root, mcpServers: [] });
    fs.writeFileSync(c.credentialsFile, JSON.stringify({ type: "authorized_user", quota_project_id: c.projectId, fixtureDeny: true }));
    await expect(e.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: "text", text: "capability-turn-one" }] })).rejects.toMatchObject({
      data: { agentId: c.id, errorKind: "auth_required", code: "exited_early", exitCode: 41 },
      message: expect.stringContaining("auth_required"),
    });
    const turns = f.rows().filter(x => x.args.includes("-p"));
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ adc: "true", project: c.projectId, credentials: c.credentialsFile, consumer: false });
    expect(f.rows().every(x => x.adc === "true" && x.project === c.projectId)).toBe(true);
  }, 15_000);

  it("keeps three agents advertised when a fourth entry is incomplete", () => {
    const f = setup(); const ordinary = f.fixture();
    const configured = [...f.configs, { id: "broken", projectId: "missing-other-settings" }];
    vi.spyOn(console, "error").mockImplementation(() => {});
    const env = { ...f.baseEnv, PATH: path.dirname(ordinary.executable) + path.delimiter + process.env.PATH,
      AGY_PIN: "unpinned", AGY_ENABLED: "true", AGY_DEFAULT_MODEL: "gemini-4-neon-high", AGY_ADC_PROFILES: JSON.stringify(configured) };
    const { adapters, adapterRefusals } = loadHostAdapterInventory("missing-copilot", { cwd: f.root, env, exists: x => x === "agy" });
    expect([...adapters.keys()]).toEqual(["agy", "cloud-one", "cloud-two"]);
    expect(adapterRefusals).toContainEqual({ agentId: "broken", code: "configuration_incomplete", missing: ["AGY_ADC_PROFILES[2].credentialsFile", "AGY_ADC_PROFILES[2].home"] });
    expect(inventoryFromAdapters(adapters, "missing-copilot", env).map(x => x.metadata?.harness)).toEqual(["agy", "agy", "agy"]);
  });

  it("retains the safe credential read cause across ACP without another native submission", async () => {
    const f = setup(); const c = f.configs[0]!;
    const profile = makeAgyProfile({ id: c.id, runtime: f.fixture(c).runtime, defaultModel: "gemini-4-neon-high" });
    const e = await endpoint(profile);
    const session = await e.connection.newSession({ cwd: f.root, mcpServers: [] });
    fs.unlinkSync(c.credentialsFile);
    await expect(e.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "capability-turn-one" }] })).rejects.toMatchObject({
      data: { agentId: c.id, errorKind: "auth_required" }, message: expect.stringContaining("ENOENT"),
    });
    expect(f.rows().filter(row => row.args.includes("-p"))).toHaveLength(0);
  });

  it("does not substitute credentials, HOME or a conflicting ADC quota project", () => {
    const f = setup();
    expect(readAgyAdcProfiles(JSON.stringify([{ ...f.configs[0], home: f.consumerHome }, f.configs[1]]), f.consumerHome)[0]).toHaveProperty("missing");
    const c = f.configs[0]!;
    fs.writeFileSync(c.credentialsFile, JSON.stringify({ type: "authorized_user", quota_project_id: "wrong-project" }));
    expect(() => buildApprovedEnvironment(f.baseEnv, c)).toThrow("quota_project_id differs");
    fs.unlinkSync(c.credentialsFile);
    expect(() => buildApprovedEnvironment(f.baseEnv, c)).toThrow("ENOENT");
    const normal = buildApprovedEnvironment(f.baseEnv);
    expect(normal.HOME).toBe(f.consumerHome);
    expect(normal).not.toHaveProperty("AGY_ADC_AUTH");
    expect(normal).not.toHaveProperty("GOOGLE_APPLICATION_CREDENTIALS");
  });

  it("accepts a list of any number of independent profiles", () => {
    const f = setup();
    const entries = Array.from({ length: 5 }, (_, i) => ({ id: `project-${i}`, projectId: `project-${i}`,
      credentialsFile: path.join(f.root, `credentials-${i}.json`), home: path.join(f.root, `home-${i}`) }));
    const parsed = readAgyAdcProfiles(JSON.stringify(entries), f.consumerHome);
    expect(parsed).toHaveLength(5);
    expect(parsed.every(entry => "profile" in entry)).toBe(true);
  });

  it("allows a shared service account while preserving distinct ids and HOMEs", () => {
    const f = setup();
    const sameAccount = [f.configs[1]!, { ...f.configs[1]!, id: "shared-account-peer",
      home: path.join(f.root, "shared-account-peer"), location: "eu", defaultModel: "gemini-helium" }];
    expect(readAgyAdcProfiles(JSON.stringify(sameAccount), f.consumerHome).every(entry => "profile" in entry)).toBe(true);
    expect(readAgyAdcProfiles(JSON.stringify([sameAccount[0], { ...sameAccount[1], home: sameAccount[0]!.home }]), f.consumerHome)[1]).toHaveProperty("missing");
    expect(readAgyAdcProfiles(JSON.stringify([sameAccount[0], { ...sameAccount[1], id: sameAccount[0]!.id }]), f.consumerHome)[1]).toHaveProperty("missing");
  });

  it("publishes unknown Cloud quota and retains arbitrary ids in capability, brand and canary paths", async () => {
    const f = setup(); const c = f.configs[0]!;
    const profile = makeAgyProfile({ id: c.id, runtime: f.fixture(c).runtime, defaultModel: "gemini-4-neon-high" });
    expect(profile).toMatchObject({ id: "cloud-one", harness: "agy", brand: "vertex", provider: "google-cloud", errorClassifier: "agy" });
    const catalog = await profile.catalog.fetch();
    expect(catalog.models.map(x => x.id)).toEqual(expect.arrayContaining(["gemini-4-neon-high", "gemini-4-carbon-high", "gemini-4-hydrogen-high", "gemini-3.8-flash-high", "gemini-helium", "gemini-future-model", "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"]));
    expect(catalog.models.every(x => x.id.startsWith("gemini-"))).toBe(true);
    const { id, displayName, harness, brand } = profile;
    const usage = createUsageProviderPort({ profiles: [{ id, displayName, harness, brand }] });
    expect(usage.binding(c.id)).toMatchObject({ provider: null, quotaAvailable: false });
    await expect(usage.readUsage(usage.binding(c.id))).rejects.toThrow("does not expose usage");
    const tool = quotaMcp(new QuotaRegistry(), () => [profile])[0]!;
    const answer = await tool.handle({ threadId: "fixture", args: { agentId: c.id } }, {} as never);
    const body = answer.content[0]!.text;
    expect(JSON.parse(body)).toEqual([expect.objectContaining({ agentId: c.id, ok: false,
      rolling: { label: "rolling", usedPercent: null, resetsAt: null },
      weekly: { label: "weekly", usedPercent: null, resetsAt: null }, credits: null,
    })]);
    expect(harnessPreamble([], undefined, { seamMcp: true, pluginToolInstructions: ["MCP_FIXTURE_TOOL"], inboxAwareness: true })).toContain("MCP_FIXTURE_TOOL");
    expect(canaryTargets({ controllerInstanceId: "fixture", branch: "fixture", commit: "fixture", bridges: [{ host: "fixture-host", instanceId: "fixture", ready: true, agents: [{ id: c.id, installed: true, ready: true }] }] })).toEqual(["fixture-host@" + c.id]);
  }, 15_000);
});
