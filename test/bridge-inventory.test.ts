import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi } from "vitest";
import {
  inventoryFromAdapters,
  loadHostAdapterInventory,
  loadHostAdapters,
  resolveCopilotHostLaunch,
} from "../packages/bridge/src/inventory.js";
import { createManagedAgyFixture } from "./helpers/agy-runtime-fixture.js";
import { copilotProbeMcpArgs } from "../packages/adapters/src/profiles/copilot.js";
import { EventEmitter } from "node:events";
import { pino } from "pino";
import { BridgeHub } from "../packages/core/src/core/bridge-hub.js";
import { bridgeHello } from "../packages/bridge/src/hello.js";
import { dispatchBridgeRpc } from "../packages/bridge/src/rpc.js";
import { PROTOCOL_VERSION } from "@seam/adapters";

describe("loadHostAdapters", () => {
  it("reports an installed optional adapter's factory failure and keeps other agents ready", () => {
    const onAdapterRefused = vi.fn();
    const onAdapterUnavailable = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const adapters = loadHostAdapters("copilot", {
        env: { PATH: process.env.PATH, AGY_ENABLED: "false", GROK_CLI_PATH: "grok", GROK_CATALOG_MODE: "invalid" },
        exists: bin => bin === "copilot" || bin === "grok",
        onAdapterRefused, onAdapterUnavailable,
      });
      const cause = "GROK_CATALOG_MODE must be subscription or api-key";
      expect([...adapters.keys()]).toEqual(["copilot"]);
      expect(onAdapterRefused).toHaveBeenCalledExactlyOnceWith("grok", cause);
      expect(onAdapterUnavailable).toHaveBeenCalledExactlyOnceWith({ agentId: "grok", code: "runtime_refused" });
      expect(log).toHaveBeenCalledWith(`[bridge] adapter grok refused to load: ${cause}`);
    } finally { log.mockRestore(); }
  });

  it("keeps the host and its other agents ready when Grok's subscription scope throws", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "seam-inventory-scope-"));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const env = {
        HOME: temporary, PATH: process.env.PATH, AGY_ENABLED: "false",
        CLAUDE_CLI_PATH: process.execPath, GROK_CLI_PATH: process.execPath,
        GROK_CATALOG_MODE: "subscription",
      };
      const adapters = loadHostAdapters(process.execPath, { env, exists: bin => bin === process.execPath });
      const agents = inventoryFromAdapters(adapters, process.execPath, env);
      const cause = "Grok subscription account identity is unavailable";
      expect(agents.map(row => row.agentId)).toEqual(["copilot", "claude", "grok"]);
      expect(agents.find(row => row.agentId === "grok")).toMatchObject({
        installed: true, ready: false, reason: cause,
      });
      expect(agents.find(row => row.agentId === "grok")!.metadata).not.toHaveProperty("catalogScope");
      expect(errorLog).toHaveBeenCalledWith(`[bridge] adapter grok catalog scope failed: ${cause}`);

      const mux = {
        helloAck: vi.fn(),
        rpc: vi.fn(async (method, params, options) => dispatchBridgeRpc(method, params, options.agentId, {
          adapters, workspaceRoot: temporary, cwd: temporary,
        })),
      };
      const hub = Object.assign(Object.create(BridgeHub.prototype), {
        config: { GROK_ENABLED: true },
        connections: new Map(), readyEvents: new EventEmitter(), logger: pino({ level: "silent" }),
      });
      await hub.onHello("local", mux, bridgeHello({
        bridgeId: "local", instanceId: "scope-fixture", protocolVersion: PROTOCOL_VERSION,
        host: { os: "linux", arch: "x64" }, agents,
      }));
      expect(mux.helloAck).toHaveBeenCalledWith(true);
      expect(mux.rpc.mock.calls.map(call => call[2].agentId)).toEqual(["copilot", "claude"]);
      expect(hub.listConnected()[0].agents.get("grok")).toMatchObject({ ready: false, reason: cause });
      expect(hub.listConnected()[0].agents.get("claude")).toMatchObject({ ready: true });
      expect(hub.listConnected()[0].agents.get("copilot")).toMatchObject({ ready: true });
      expect(hub.isBridgeReady("local")).toBe(true);
    } finally {
      errorLog.mockRestore();
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("uses current Copilot and Codex defaults without model overrides", () => {
    const adapters = loadHostAdapters("copilot", {
      env: { PATH: process.env.PATH, AGY_ENABLED: "false" },
      exists: (bin) => bin === "copilot" || bin === "codex-acp",
    });
    expect(adapters.get("copilot")?.defaultModel).toBe("gpt-6.1-sol");
    expect(adapters.get("codex")?.defaultModel).toBe("gpt-6.1-sol");
  });

  it("surfaces the legacy agy-on-PATH upgrade loss while keeping other adapters", () => {
    const legacyAdvertised = ["copilot", "agy"].filter((bin) => bin === "copilot" || bin === "agy");
    const { adapters, adapterRefusals: refusals } = loadHostAdapterInventory("copilot", {
      env: { PATH: process.env.PATH },
      exists: (bin) => bin === "copilot" || bin === "agy",
    });

    // The predecessor auto-detected the installed binary. Current code must
    // not silently collapse that state into an ordinary disabled adapter.
    expect(legacyAdvertised).toContain("agy");
    expect([...adapters.keys()]).toEqual(["copilot"]);
    expect(refusals).toEqual([{
      agentId: "agy",
      code: "configuration_incomplete",
      missing: [
        "AGY_ENABLED=true",
        "AGY_CLI_PATH (absolute)",
        "AGY_DEFAULT_MODEL",
        "AGY_VERSION",
        "AGY_SHA256",
        "AGY_RUNTIME_ROOT (absolute)",
      ],
    }]);
  });

  it("loads AGY_PIN=unpinned from PATH while ignoring stale pins", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-unpinned-bridge-"));
    const executable = path.join(dir, "agy");
    fs.writeFileSync(executable, "#!/bin/sh\necho 1.2.8\n", { mode: 0o755 });
    try {
      const env = {
        PATH: dir,
        HOME: os.homedir(),
        AGY_ENABLED: "true",
        AGY_PIN: "unpinned",
        AGY_DEFAULT_MODEL: "gemini-high",
      };
      const loaded = loadHostAdapters("copilot", {
        env,
        exists: (bin) => bin === "agy" || bin === "copilot",
      });
      expect(loaded.get("agy")?.id).toBe("agy");
      const stale = loadHostAdapterInventory("copilot", {
        env: { ...env, AGY_SHA256: "ab" },
        exists: () => true,
      });
      expect(stale.adapters.has("agy")).toBe(true);
      expect(stale.adapterRefusals.find((row) => row.agentId === "agy")).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats explicit AGY_ENABLED=false as a deliberate clean removal", () => {
    const refusals: unknown[] = [];
    const adapters = loadHostAdapters("copilot", {
      env: { PATH: process.env.PATH, AGY_ENABLED: "false" },
      exists: (bin) => bin === "copilot" || bin === "agy",
      onAdapterUnavailable: (refusal) => refusals.push(refusal),
    });

    expect([...adapters.keys()]).toEqual(["copilot"]);
    expect(refusals).toEqual([]);
  });

  it("skips adapters whose CLI is not on PATH (agy must not spawn ENOENT)", () => {
    // Pin the env: this asserts copilot loads, so it must not inherit a host
    // config where the operator has disabled it (COPILOT_ENABLED=false).
    const onAdapterRefused = vi.fn();
    const adapters = loadHostAdapters("copilot", {
      env: { PATH: process.env.PATH, AGY_ENABLED: "false" },
      exists: (bin) => bin === "copilot",
      onAdapterRefused,
    });
    expect([...adapters.keys()]).toEqual(["copilot"]);
    expect(adapters.has("agy")).toBe(false);
    expect(onAdapterRefused).not.toHaveBeenCalled();
  });

  it("does not replace Copilot's stored sign-in with an ambient gh token", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "seam-fake-gh-"));
    const gh = path.join(temporary, "gh");
    const priorPath = process.env.PATH;
    fs.writeFileSync(gh, "#!/bin/sh\nprintf 'ambient-gh-token\\n'\n", { mode: 0o755 });
    try {
      process.env.PATH = temporary;
      const configuredEnv = {
        HOME: "/copilot-profile",
        PATH: "/configured/runtime/bin",
      };
      const launch = resolveCopilotHostLaunch(
        "/configured/bin/copilot",
        "/remote/workspace",
        configuredEnv,
      );
      expect(launch.env).toEqual(configuredEnv);
      expect(launch.env.GH_TOKEN).toBeUndefined();
    } finally {
      process.env.PATH = priorPath;
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("binds remote catalog fetches to the configured Copilot launch tuple", async () => {
    const priorArgs = process.env.COPILOT_ARGS;
    const priorToken = process.env.GH_TOKEN;
    // The assertion below compares against resolveCopilotHostLaunch, which reads
    // process.env directly — so the adapter must see the SAME env, and a host
    // that has disabled copilot would otherwise remove the adapter under test.
    const priorEnabled = process.env.COPILOT_ENABLED;
    process.env.COPILOT_ARGS = "--acp --remote-mode";
    process.env.GH_TOKEN = "remote-credential-token";
    process.env.COPILOT_ENABLED = "true";
    let launch: {
      cliPath: string;
      args: string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
    } | undefined;
    try {
      const command = "/configured/bin/copilot --tenant enterprise";
      const adapters = loadHostAdapters(command, {
        cwd: "/remote/workspace",
        exists: (bin) => bin === command,
        copilotCatalogProbe: async (value) => {
          launch = value;
          return {
            defaultModel: "remote-model",
            models: [{
              modelId: "remote-model",
              displayName: "Remote Model",
              effortChoices: ["low", "high"],
              effortDefault: "high",
              priceCategory: "premium",
            }],
          };
        },
      });
      const candidate = await adapters.get("copilot")!.catalog.fetch();
      expect(candidate.models.map((model) => model.id)).toEqual(["remote-model"]);
      expect(candidate.scope.credentialProfile).toMatch(/^github-token-sha256:[a-f0-9]{64}$/);
      expect(candidate.scope.credentialProfile).not.toContain("remote-credential-token");
      const runtimeLaunch = resolveCopilotHostLaunch(command, "/remote/workspace");
      // The probe launches the runtime tuple with MCP servers off (#622).
      expect(launch).toEqual({
        ...runtimeLaunch,
        args: [...runtimeLaunch.args, ...copilotProbeMcpArgs(undefined, runtimeLaunch.env)],
      });
      expect(runtimeLaunch).toMatchObject({
          cliPath: "/configured/bin/copilot",
          args: ["--tenant", "enterprise", "--acp", "--remote-mode"],
          cwd: "/remote/workspace",
        });
      expect(runtimeLaunch.env.GH_TOKEN).toBe("remote-credential-token");
    } finally {
      if (priorArgs === undefined) delete process.env.COPILOT_ARGS;
      else process.env.COPILOT_ARGS = priorArgs;
      if (priorToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = priorToken;
      if (priorEnabled === undefined) delete process.env.COPILOT_ENABLED;
      else process.env.COPILOT_ENABLED = priorEnabled;
    }
  });

  it("forwards the bridge host's exact Grok executable, default, cwd, and subscription environment", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "seam-bridge-grok-"));
    const executable = path.join(temporary, "configured-grok");
    const log = path.join(temporary, "spawn.json");
    fs.writeFileSync(executable, `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(process.env.GROK_BRIDGE_LOG, JSON.stringify({
  argv: process.argv.slice(2), cwd: process.cwd(), marker: process.env.GROK_RUNTIME_MARKER,
  hasApiKey: Boolean(process.env.XAI_API_KEY),
}));
`, { mode: 0o755 });
    try {
      const env = {
        PATH: process.env.PATH,
        HOME: temporary,
        GROK_CLI_PATH: executable,
        GROK_DEFAULT_MODEL: "grok-configured-default",
        GROK_CATALOG_MODE: "subscription",
        GROK_RUNTIME_MARKER: "exact-environment",
        GROK_BRIDGE_LOG: log,
        XAI_API_KEY: "ambient-key-must-not-reach-subscription",
      };
      const adapters = loadHostAdapters("missing-copilot", {
        cwd: temporary,
        env,
        exists: (bin) => bin === executable,
      });
      const grok = adapters.get("grok");
      expect(grok?.defaultModel).toBe("grok-configured-default");
      const child = grok!.spawn(undefined, "xhigh");
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", () => resolve());
      });
      expect(JSON.parse(fs.readFileSync(log, "utf8"))).toEqual({
        argv: ["agent", "--model", "grok-configured-default", "--reasoning-effort", "xhigh", "stdio"],
        cwd: temporary,
        marker: "exact-environment",
        hasApiKey: false,
      });
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });


  it("the deprecated rollback flag registers native agy, never agy-old", () => {
    const managed = createManagedAgyFixture({ version: "1.1.28" });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGY_ENABLED: "false",
      AGY_PACKAGE_ENABLED: "false",
      AGY_OLD_ROLLBACK_ENABLED: "true",
      AGY_CLI_PATH: undefined,
      AGY_BIN: undefined,
      AGY_OLD_CLI_PATH: managed.executable,
      AGY_VERSION: "1.1.28",
      AGY_SHA256: managed.sha256,
      AGY_RUNTIME_ROOT: managed.runtimeRoot,
      AGY_DEFAULT_MODEL: "gemini-high",
    };
    const adapters = loadHostAdapters("copilot", { env, exists: () => true });
    expect(adapters.has("agy-old")).toBe(false);
    expect(adapters.has("agy-package")).toBe(false);
    expect(adapters.get("agy")?.id).toBe("agy");
    const missing = loadHostAdapters("copilot", {
      env: { ...env, AGY_CLI_PATH: "agy", AGY_OLD_CLI_PATH: undefined, AGY_BIN: undefined },
      exists: () => true,
    });
    expect(missing.has("agy")).toBe(false);
    managed.cleanup();
  });
});
