import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as adapters from "@seam/adapters";
import type { AgyLaunchRuntime } from "@seam/adapters";
import { configDisabledFeatures, loadConfig, type Config } from "../packages/core/src/config.js";
import { controllerQuotaProfiles } from "../packages/core/src/core/quota/controller-profiles.js";
import { createUsageProviderPort } from "../packages/core/src/core/quota/usage-provider.js";
import { PluginHost } from "../packages/core/src/plugins/host.js";
import { createQuotaPlugin } from "../packages/core/src/plugins/quota/index.js";
import { startHealthServer } from "../packages/core/src/lib/health.js";

vi.mock("@seam/adapters", async importOriginal => ({
  ...await importOriginal<typeof import("@seam/adapters")>(),
  makeAgyNativeRuntime: vi.fn(), makeAgyUnpinnedRuntime: vi.fn(),
  fetchAgyUserStatus: vi.fn(), fetchClaudeUsage: vi.fn(), fetchCopilotUsage: vi.fn(),
}));
const logger = pino({ level: "silent" });
const hosts: PluginHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
  vi.restoreAllMocks(); vi.resetAllMocks(); vi.useRealTimers();
});
const timeoutCause = "ordinary agy --version failed (code=ETIMEDOUT, signal=SIGKILL); the unpinned binary is not usable";
const scope = "antigravity-oauth:quota-fixture";
const runtime = { identityKey: "quota-fixture", credentialScope: scope,
  descriptor: { executable: "agy (unpinned)", argv: [], cwd: "session-workspace", environment: {},
    provenance: { source: "google:antigravity-native-cli", version: "fixture" } },
} as AgyLaunchRuntime;
const invocation = { threadId: "fixture-thread", parentId: "fixture-parent", args: {} };
function config(extra: Record<string, string> = {}) {
  return loadConfig({ env: { DISCORD_BOT_TOKEN: "fixture", DISCORD_ALLOWED_USER_IDS: "123",
    REPOS_ROOT: process.cwd(), CHANNEL_PRESETS_FILE: "", CODEX_ENABLED: "false", GROK_ENABLED: "false",
    AGY_ENABLED: "true", AGY_PIN: "unpinned", AGY_CREDENTIAL_SCOPE: scope,
    AGY_DEFAULT_MODEL: "fixture-model", ...extra }, warn: () => {} });
}
async function register(cfg: Config) {
  vi.mocked(adapters.fetchAgyUserStatus).mockResolvedValue({ groups: [{ displayName: "Gemini Models", buckets: [
    { bucketId: "fixture", displayName: "Fixture", window: "5h", remainingFraction: 0.75 },
  ] }] });
  vi.mocked(adapters.fetchCopilotUsage).mockResolvedValue({ plan: "fixture-plan",
    premiumInteractions: { entitlement: 100, remaining: 75, percentRemaining: 75, unlimited: false } } as never);
  vi.mocked(adapters.fetchClaudeUsage).mockResolvedValue({ fiveHour: { utilization: 20 }, sevenDay: null } as never);
  const profiles = controllerQuotaProfiles(cfg, logger);
  const usage = createUsageProviderPort(profiles);
  const host = new PluginHost(logger); hosts.push(host);
  const plugin = createQuotaPlugin({ usage, bindings: usage.bindings, resolve: () => usage.binding("agy"), card: {} });
  await host.loadBuiltins([{ id: "quota", load: async () => plugin }], { quota: {
    QUOTA_STALE_RETENTION_MS: 0, OLLAMA_CLOUD_ENABLED: false,
  } });
  await host.jobs.startAfterAdmission(Promise.resolve());
  const lookup = async (agentId = "agy") => host.mcp.dispatch("agent_quota", { ...invocation, args: { agentId } });
  const row = async (agentId = "agy") => {
    const response = await lookup(agentId);
    expect(response.isError).not.toBe(true);
    return JSON.parse(response.content[0]!.text)[0];
  };
  const refresh = () => host.components.dispatch({ kind: "button", customId: "seam-quota:refresh",
    deferUpdate: async () => {}, followUpEphemeral: async () => {} } as never);
  const slash = async () => {
    const replies: string[] = [];
    await host.slash.dispatch("seam", "info", "usage", { ...invocation, actor: { id: "123", name: "Fixture" },
      string: () => null, boolean: () => null, acknowledge: async () => {},
      reply: async text => { replies.push(text); } });
    return replies.join("\n");
  };
  return { profiles, usage, host, lookup, row, refresh, slash };
}

describe("configured controller AGY quota recovery", () => {
  it("retains the unavailable source, exact cause and account through boot, cached lookup and manual refresh", async () => {
    let failing = true;
    vi.mocked(adapters.makeAgyUnpinnedRuntime).mockImplementation(() => {
      if (failing) throw new Error(timeoutCause);
      return runtime as ReturnType<typeof adapters.makeAgyUnpinnedRuntime>;
    });
    const cfg = config(); cfg.disabledFeatures = [{ feature: "other-fixture", cause: "unrelated cause" }];
    const f = await register(cfg);
    const health = startHealthServer(0, logger, { disabledFeatures: () => configDisabledFeatures(cfg) });
    try {
      await once(health, "listening");
      expect(await f.row()).toMatchObject({ agentId: "agy", ok: false, error: timeoutCause });
      expect(f.usage.binding("agy")).toMatchObject({ provider: "agy", account: scope, location: "local" });
      expect(cfg.AGY_ENABLED).toBe(true);
      expect(cfg.agyDisabledReason).toBeUndefined();
      const url = `http://127.0.0.1:${(health.address() as AddressInfo).port}/health`;
      const before = await fetch(url);
      expect(before.status).toBe(200);
      expect(await before.json()).toMatchObject({ status: "ok", disabledFeatures: [
        { feature: "other-fixture", cause: "unrelated cause" }, { feature: "agy-quota", cause: timeoutCause },
      ] });
      const attempts = vi.mocked(adapters.makeAgyUnpinnedRuntime).mock.calls.length;
      for (let i = 0; i < 3; i++) expect(await f.row()).toMatchObject({ ok: false, error: timeoutCause });
      expect(adapters.makeAgyUnpinnedRuntime).toHaveBeenCalledTimes(attempts);
      expect(await f.row("copilot")).toMatchObject({ agentId: "copilot", ok: true, plan: "fixture-plan", weekly: { usedPercent: 25 } });
      expect(adapters.fetchCopilotUsage).toHaveBeenCalled();
      failing = false;
      await f.refresh();
      expect(await f.row()).toMatchObject({ agentId: "agy", ok: true });
      expect(f.usage.binding("agy").account).toBe(scope);
      expect(adapters.makeAgyUnpinnedRuntime).toHaveBeenCalledTimes(attempts + 1);
      expect(adapters.fetchAgyUserStatus).toHaveBeenCalledExactlyOnceWith(runtime, expect.any(AbortSignal));
      expect((await (await fetch(url)).json()).disabledFeatures).toEqual([{ feature: "other-fixture", cause: "unrelated cause" }]);
      expect(await f.slash()).toContain("Gemini Models");
      expect(adapters.makeAgyUnpinnedRuntime).toHaveBeenCalledTimes(attempts + 1);
      console.info("AGY_QUOTA_RECOVERY", JSON.stringify({ sourceRetained: true, cause: timeoutCause,
        constructionAttemptsBeforeRecovery: attempts, constructionAttemptsAfterRecovery: attempts + 1,
        sameAccount: true, normalRefreshRecovered: true, unrelatedSourceServed: true, quotaHealthCleared: true }));
    } finally { await new Promise<void>((resolve, reject) => health.close(error => error ? reject(error) : resolve())); }
  });

  it("recovers on the existing failed-source timer without restarting or choosing another account", async () => {
    vi.useFakeTimers();
    let failing = true;
    vi.mocked(adapters.makeAgyUnpinnedRuntime).mockImplementation(() => {
      if (failing) throw new Error(timeoutCause);
      return runtime as ReturnType<typeof adapters.makeAgyUnpinnedRuntime>;
    });
    const cfg = config(); const f = await register(cfg);
    expect(await f.row()).toMatchObject({ ok: false, error: timeoutCause });
    failing = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await f.row()).toMatchObject({ ok: true });
    expect(f.usage.binding("agy").account).toBe(scope);
    expect(adapters.fetchAgyUserStatus).toHaveBeenCalledExactlyOnceWith(runtime, expect.any(AbortSignal));
  });

  it("keeps persistent failure available for refresh and scopes health to quota", async () => {
    vi.mocked(adapters.makeAgyUnpinnedRuntime).mockImplementation(() => { throw new Error(timeoutCause); });
    const cfg = config(); const f = await register(cfg);
    expect(await f.row()).toMatchObject({ ok: false, error: timeoutCause });
    expect(await f.slash()).toContain(timeoutCause);
    const attempts = vi.mocked(adapters.makeAgyUnpinnedRuntime).mock.calls.length;
    await f.refresh();
    expect(adapters.makeAgyUnpinnedRuntime).toHaveBeenCalledTimes(attempts + 1);
    expect(await f.row()).toMatchObject({ ok: false, error: timeoutCause });
    expect(configDisabledFeatures(cfg)).toEqual([{ feature: "agy-quota", cause: timeoutCause }]);
    expect(adapters.makeAgyNativeRuntime).not.toHaveBeenCalled();
    expect(adapters.fetchAgyUserStatus).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves disabled configuration and its legitimate reason (invalid=%s)", async invalid => {
    const cfg = config(invalid ? { AGY_PIN: "pinned", AGY_CLI_PATH: "", AGY_VERSION: "", AGY_SHA256: "" }
      : { AGY_ENABLED: "false" });
    expect(cfg.AGY_ENABLED).toBe(false);
    const disabled = configDisabledFeatures(cfg);
    const f = await register(cfg); await f.refresh();
    expect(f.usage.bindings().some(binding => binding.agentId === "agy")).toBe(false);
    expect((await f.lookup()).isError).toBe(true);
    expect(adapters.makeAgyUnpinnedRuntime).not.toHaveBeenCalled();
    expect(adapters.makeAgyNativeRuntime).not.toHaveBeenCalled();
    expect(configDisabledFeatures(cfg)).toEqual(disabled);
    if (invalid) expect(disabled).toContainEqual({ feature: "agy", cause: expect.any(String) });
  });

  it("retains the selected pinned verifier and never falls back to ordinary AGY after verification fails", async () => {
    const actual = await vi.importActual<typeof import("@seam/adapters")>("@seam/adapters");
    vi.mocked(adapters.makeAgyNativeRuntime).mockImplementation(actual.makeAgyNativeRuntime);
    const cfg = config({ AGY_PIN: "pinned", AGY_CLI_PATH: "/missing-fixture/agy", AGY_RUNTIME_ROOT: "/missing-fixture",
      AGY_VERSION: "fixture-version", AGY_SHA256: "a".repeat(64) });
    const f = await register(cfg);
    expect(await f.row()).toMatchObject({ ok: false, error: "AGY_RUNTIME_ROOT does not exist: /missing-fixture" });
    await f.refresh();
    expect(await f.row()).toMatchObject({ ok: false, error: "AGY_RUNTIME_ROOT does not exist: /missing-fixture" });
    expect(adapters.makeAgyNativeRuntime).toHaveBeenLastCalledWith({ executable: cfg.AGY_CLI_PATH,
      runtimeRoot: cfg.AGY_RUNTIME_ROOT, version: cfg.AGY_VERSION, sha256: cfg.AGY_SHA256,
      credentialScope: scope, cwd: process.cwd(), baseEnv: process.env });
    expect(adapters.makeAgyUnpinnedRuntime).not.toHaveBeenCalled();
    expect(adapters.fetchAgyUserStatus).not.toHaveBeenCalled();
  });
});
