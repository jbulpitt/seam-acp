import fs from "node:fs";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import {
  AGENT_ADAPTER_VERSION,
  PROTOCOL_VERSION,
  fetchAgyUserStatus,
  makeAgyNativeRuntime,
  makeAgyProfile,
} from "@seam/adapters";
import { fileURLToPath } from "node:url";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { inventoryFromAdapters, loadHostAdapters } from "../packages/bridge/src/inventory.js";
import { ConfigMutationService } from "../packages/core/src/core/config-mutation.js";
import { publishLocalAgyRuntimeProvenance } from "../packages/core/src/core/agy-runtime-provenance.js";
import { BridgeHub } from "../packages/core/src/core/bridge-hub.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { formatConfigAuditDetail } from "../packages/core/src/platforms/discord/config-audit-view.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import { createManagedAgyFixture } from "./helpers/agy-runtime-fixture.js";

const logger = pino({ level: "silent" }) as unknown as Logger;
const here = path.dirname(fileURLToPath(import.meta.url));
const capabilityFixtureDir = path.join(here, "fixtures", "agy-native-capabilities");
const capabilityCli = path.join(capabilityFixtureDir, "fake-native-agy.mjs");
const shellCli = path.join(here, "fixtures", "fake-agy-shell.sh");

async function childOutput(proc: ChildProcess): Promise<string> {
  let stdout = "";
  proc.stdout?.on("data", (chunk) => { stdout += chunk.toString(); });
  await once(proc, "close");
  return stdout;
}

describe("native AGY R2 runtime identity", () => {
  it("drives local and bridge inventory from the same verified native tuple", async () => {
    const fixture = createManagedAgyFixture({
      version: "agy-test 1.0",
      credentialScope: "antigravity-oauth:fixture-seven",
    });
    try {
      const local = makeAgyProfile({
        runtime: fixture.runtime,
        defaultModel: "fixture-model",
        staticModels: [{ modelId: "fixture-model", name: "Fixture Model", contextLimit: 200_000 }],
      });
      const candidate = await local.catalog.fetch();
      expect(candidate.cliVersion).toBe("agy-test 1.0");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: os.homedir(),
        PATH: process.env.PATH,
        AGY_ENABLED: "true",
        AGY_CLI_PATH: fixture.executable,
        AGY_BIN: fixture.executable,
        AGY_RUNTIME_ROOT: fixture.runtimeRoot,
        AGY_VERSION: "agy-test 1.0",
        AGY_SHA256: fixture.sha256,
        AGY_DEFAULT_MODEL: "fixture-model",
        AGY_CREDENTIAL_SCOPE: "antigravity-oauth:fixture-seven",
      };
      const bridged = loadHostAdapters("missing-copilot", {
        cwd: os.tmpdir(),
        env,
        exists: (candidate) => candidate === fixture.executable,
      });
      const remote = inventoryFromAdapters(bridged, "missing-copilot", env)
        .find((row) => row.agentId === "agy");
      expect(remote?.runtime).toEqual(local.describe().runtime);
      expect(remote?.runtime).toMatchObject({
        identity: expect.stringMatching(/^[a-f0-9]{64}$/),
        executable: "managed-artifact",
        argv: [],
        cwd: "session-workspace",
        environment: {},
        topology: "virtual-acp-native-cli",
        cwdPolicy: "session",
        provenance: {
          source: "google:antigravity-native-cli",
          version: "agy-test 1.0",
          sha256: fixture.sha256,
        },
      });
      expect(remote?.runtime?.environmentKeys).toEqual(expect.arrayContaining(["HOME", "PATH"]));
      const inventory = JSON.stringify(remote);
      expect(inventory).not.toContain(fixture.executable);
      expect(inventory).not.toContain(fixture.runtimeRoot);
      expect(inventory).not.toContain("fixture-seven");
    } finally {
      fixture.cleanup();
    }
  });

  it("uses the same verified runtime for quota and the real native turn consumer", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-r2-consumers-"));
    const invocationLog = path.join(root, "invocations.ndjson");
    const fixture = createManagedAgyFixture({
      source: capabilityCli,
      version: "agy fixture 1.1.28",
      credentialScope: "antigravity-oauth:r2-consumer",
      cwd: root,
      environment: {
        SEAM_AGY_CAPABILITY_FIXTURE_DIR: capabilityFixtureDir,
        SEAM_AGY_CAPABILITY_INVOCATIONS: invocationLog,
      },
    });
    const profile = makeAgyProfile({
      runtime: fixture.runtime,
      dataDir: root,
      defaultModel: "Fixture Native Model",
      exposeGlobalStaging: false,
    });
    const agent = new AgentRuntime({ profile, logger, spawnFn: profile.spawn.bind(profile) });
    try {
      const usage = await fetchAgyUserStatus(fixture.runtime);
      expect(usage).toEqual({
        description: "Sanitized fixture quota",
        groups: [{
          displayName: "Fixture plan",
          buckets: [{
            bucketId: "fixture-weekly",
            displayName: "Weekly",
            window: "weekly",
            remainingFraction: 0.75,
          }],
        }],
      });

      await agent.start();
      await agent.newSession({ cwd: root, model: "fixture-native-model", strictModel: true });
      const marker = path.join(root, "replacement-executed");
      const releaseDir = path.dirname(fixture.executable);
      fs.chmodSync(fixture.runtimeRoot, 0o700);
      fs.chmodSync(releaseDir, 0o700);
      fs.chmodSync(fixture.executable, 0o700);
      fs.writeFileSync(fixture.executable, `#!/bin/sh\nprintf touched > ${JSON.stringify(marker)}\n`, { mode: 0o500 });
      fs.chmodSync(fixture.executable, 0o500);
      fs.chmodSync(releaseDir, 0o500);
      fs.chmodSync(fixture.runtimeRoot, 0o500);
      await expect(agent.prompt("capability-turn-one")).rejects.toThrow("Internal error");
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      await agent.dispose();
      fixture.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("executes the verified descriptor snapshot after the configured path is renamed and replaced", async () => {
    const fixture = createManagedAgyFixture({ version: "agy-test 1.0" });
    const marker = path.join(os.tmpdir(), `agy-r2-replacement-${process.pid}-${Date.now()}`);
    const originalRoot = `${fixture.runtimeRoot}-verified`;
    try {
      const prepared = fixture.runtime.prepare(["models"], "/tmp", {
        stdio: ["ignore", "pipe", "pipe"],
      });
      fs.renameSync(fixture.runtimeRoot, originalRoot);
      const replacementExecutable = path.join(
        fixture.runtimeRoot,
        fixture.sha256,
        process.platform === "win32" ? "agy.exe" : "agy",
      );
      fs.mkdirSync(path.dirname(replacementExecutable), { recursive: true });
      fs.writeFileSync(
        replacementExecutable,
        `#!/bin/sh\nprintf touched > ${JSON.stringify(marker)}\n`,
        { mode: 0o500 },
      );
      const proc = prepared.spawn();
      let stdout = "";
      proc.stdout?.on("data", (chunk) => { stdout += chunk.toString(); });
      await once(proc, "close");
      expect(fs.existsSync(marker)).toBe(false);
      expect(stdout).toContain("model-a Model A");
    } finally {
      fs.rmSync(marker, { force: true });
      if (fs.existsSync(originalRoot)) {
        fs.rmSync(fixture.runtimeRoot, { recursive: true, force: true });
        fs.renameSync(originalRoot, fixture.runtimeRoot);
      }
      fixture.cleanup();
    }
  });

  it("binds the production fd-executable branch to verified non-Node bytes", async () => {
    const fixture = createManagedAgyFixture({
      source: shellCli,
      version: "agy-shell-test 1.0",
    });
    const marker = path.join(os.tmpdir(), `agy-r2-shell-replacement-${process.pid}-${Date.now()}`);
    const originalRoot = `${fixture.runtimeRoot}-verified`;
    try {
      const prepared = fixture.runtime.prepare(["models"], "/tmp", {
        stdio: ["ignore", "pipe", "pipe"],
      });
      fs.renameSync(fixture.runtimeRoot, originalRoot);
      const replacementExecutable = path.join(
        fixture.runtimeRoot,
        fixture.sha256,
        process.platform === "win32" ? "agy.exe" : "agy",
      );
      fs.mkdirSync(path.dirname(replacementExecutable), { recursive: true });
      fs.writeFileSync(
        replacementExecutable,
        `#!/bin/sh\nprintf touched > ${JSON.stringify(marker)}\n`,
        { mode: 0o500 },
      );
      const stdout = await childOutput(prepared.spawn());
      expect(fs.existsSync(marker)).toBe(false);
      expect(stdout).toBe("shell-model Shell Model\n");
    } finally {
      fs.rmSync(marker, { force: true });
      if (fs.existsSync(originalRoot)) {
        fs.rmSync(fixture.runtimeRoot, { recursive: true, force: true });
        fs.renameSync(originalRoot, fixture.runtimeRoot);
      }
      fixture.cleanup();
    }
  });

  it("reuses one retained verified artifact through independent concurrent descriptors", async () => {
    const fixture = createManagedAgyFixture({
      source: shellCli,
      version: "agy-shell-test 1.0",
    });
    const writes = vi.spyOn(fs, "writeFileSync");
    try {
      const first = fixture.runtime.prepare(["models"], "/tmp", {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const second = fixture.runtime.prepare(["models"], "/tmp", {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const output = await Promise.all([
        childOutput(first.spawn()),
        childOutput(second.spawn()),
      ]);
      expect(output).toEqual([
        "shell-model Shell Model\n",
        "shell-model Shell Model\n",
      ]);
      const snapshotWrites = writes.mock.calls.filter(([file]) =>
        typeof file === "string" && file.includes("seam-agy-exec-")
      );
      expect(snapshotWrites).toEqual([]);
    } finally {
      writes.mockRestore();
      fixture.cleanup();
    }
  });

  it("rejects replacement bytes present before a descriptor-bound launch", async () => {
    const fixture = createManagedAgyFixture({ version: "agy-test 1.0" });
    try {
      const releaseDir = path.dirname(fixture.executable);
      fs.chmodSync(fixture.runtimeRoot, 0o700);
      fs.chmodSync(releaseDir, 0o700);
      fs.chmodSync(fixture.executable, 0o700);
      fs.appendFileSync(fixture.executable, "\n# replaced\n");
      fs.chmodSync(fixture.executable, 0o500);
      fs.chmodSync(releaseDir, 0o500);
      fs.chmodSync(fixture.runtimeRoot, 0o500);
      await expect(fixture.runtime.spawn(["models"], "/tmp", {
        stdio: ["ignore", "pipe", "pipe"],
      })).rejects.toThrow(/sha256 does not match/);
    } finally {
      fixture.cleanup();
    }
  });


  it("requires version and digest to move together for a deliberate upgrade", async () => {
    const fixture = createManagedAgyFixture({ version: "actual-version" });
    try {
      expect(() => makeAgyNativeRuntime({
        executable: fixture.executable,
        runtimeRoot: fixture.runtimeRoot,
        version: "stale-version",
        sha256: fixture.sha256,
        credentialScope: "antigravity-oauth:test",
        cwd: "/tmp",
      })).toThrow(/version does not match AGY_VERSION.*expected.*stale-version.*observed.*actual-version/);
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps the pinned version probe's stderr, exit status and expected version", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-version-cause-"));
    const source = path.join(root, "probe.mjs");
    const flag = path.join(root, "fail");
    fs.writeFileSync(source, `#!/usr/bin/env node\nimport fs from 'node:fs';
if (fs.existsSync(${JSON.stringify(flag)})) {
  process.stderr.write('synthetic loader: required library missing\\n'); process.exitCode = 7;
} else { process.stdout.write('probe-version\\n'); }\n`);
    const fixture = createManagedAgyFixture({ source, version: "probe-version" });
    try {
      fs.writeFileSync(flag, "fail");
      expect(() => makeAgyNativeRuntime({
        executable: fixture.executable, runtimeRoot: fixture.runtimeRoot, sha256: fixture.sha256,
        version: "expected-next-version", credentialScope: "synthetic-version-probe", cwd: root,
      })).toThrow(/expected-next-version.*exit=7.*synthetic loader: required library missing/);
    } finally {
      fixture.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { name: "plain", prefix: "agy changed ", secret: "synthetic-mismatch-secret-1222" },
    { name: "crosses character 256", prefix: "agy changed " + "x ".repeat(114), secret: "synthetic-mismatch-secret-1222" },
    { name: "quote and backslash", prefix: "agy changed ", secret: 'synthetic-"quoted"\\secret-1222' },
  ])("redacts raw successful version-probe output before shortening or escaping: $name", ({ name, prefix, secret }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-version-mismatch-"));
    const source = path.join(root, "probe.mjs"), flag = path.join(root, "changed");
    const receipt = path.join(root, "stdout.txt");
    const baseEnv = { ...process.env, SEAM_THREAD_ID: secret };
    fs.writeFileSync(source, `#!/usr/bin/env node\nimport fs from 'node:fs';
if (fs.existsSync(${JSON.stringify(flag)})) {
  const output = ${JSON.stringify(prefix)} + process.env.SEAM_THREAD_ID + '\\n';
  fs.writeFileSync(${JSON.stringify(receipt)}, output);
  process.stdout.write(output);
} else { process.stdout.write('probe-version\\n'); }\n`);
    const fixture = createManagedAgyFixture({ source, version: "probe-version", baseEnv });
    try {
      fs.writeFileSync(flag, "changed");
      let failure: unknown;
      try {
        makeAgyNativeRuntime({ executable: fixture.executable, runtimeRoot: fixture.runtimeRoot, sha256: fixture.sha256,
          version: "expected-next-version", credentialScope: "synthetic-mismatch-redaction", cwd: root, baseEnv });
      } catch (error) { failure = error; }
      const raw = prefix + secret;
      expect(fs.readFileSync(receipt, "utf8")).toBe(raw + "\n");
      if (name === "crosses character 256") {
        expect(prefix.length).toBeLessThan(256);
        expect(raw.length).toBeGreaterThan(256);
      }
      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toContain('version does not match AGY_VERSION: expected "expected-next-version"');
      expect(message).toContain(`observed ${JSON.stringify((prefix + "[redacted]").slice(0, 256))}`);
      expect(message).not.toContain(secret);
      expect(message).not.toContain(secret.slice(0, 12));
      expect(message).not.toContain(JSON.stringify(secret).slice(1, -1));
      expect(message).not.toContain("exit=");
    } finally {
      fixture.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not share cached evidence across semantic credential scopes", () => {
    const fixture = createManagedAgyFixture();
    const alternate = createManagedAgyFixture();
    try {
      const otherAccount = makeAgyNativeRuntime({
        executable: fixture.executable,
        runtimeRoot: fixture.runtimeRoot,
        version: "agy-test 1.0",
        sha256: fixture.sha256,
        credentialScope: "antigravity-oauth:other-account",
        cwd: "/tmp",
      });
      const otherEnvironment = makeAgyNativeRuntime({
        executable: fixture.executable,
        runtimeRoot: fixture.runtimeRoot,
        version: "agy-test 1.0",
        sha256: fixture.sha256,
        credentialScope: "antigravity-oauth:test",
        cwd: "/tmp",
        baseEnv: { ...process.env, HOME: "/tmp/agy-other-home" },
      });
      expect(otherAccount.identityKey).not.toBe(fixture.runtime.identityKey);
      expect(otherEnvironment.identityKey).not.toBe(fixture.runtime.identityKey);
      expect(alternate.runtime.identityKey).not.toBe(fixture.runtime.identityKey);
      expect(JSON.stringify(otherAccount.descriptor)).not.toContain("other-account");
      expect(JSON.stringify(otherEnvironment.descriptor)).not.toContain("agy-other-home");
    } finally {
      alternate.cleanup();
      fixture.cleanup();
    }
  });

  it("fails missing artifacts actionably and leaves incomplete hosts unavailable", () => {
    expect(() => makeAgyNativeRuntime({
      executable: "/definitely/missing/agy",
      runtimeRoot: "/definitely/missing/runtime",
      version: "fixture-version",
      sha256: "a".repeat(64),
      credentialScope: "antigravity-oauth:test",
      cwd: "/tmp",
    })).toThrow(/AGY_RUNTIME_ROOT does not exist/);

    const adapters = loadHostAdapters("missing-copilot", {
      exists: () => true,
      env: {
        HOME: os.homedir(),
        PATH: process.env.PATH,
        AGY_ENABLED: "true",
        AGY_CLI_PATH: "/definitely/missing/agy",
        AGY_DEFAULT_MODEL: "fixture-model",
      },
    });
    expect(adapters.has("agy")).toBe(false);
  });

  it("publishes redacted provenance through local startup and bridge hello into the rendered audit", async () => {
    const auditSentinel = "raw-audit-environment-value";
    const auditScope = "antigravity-oauth:raw-audit-scope";
    const fixture = createManagedAgyFixture({
      version: "audited-version",
      credentialScope: auditScope,
      baseEnv: { ...process.env, LANG: auditSentinel },
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-r2-audit-"));
    const store = new SessionStore(path.join(dir, "seam.db"));
    const server = createServer();
    let hub: BridgeHub | undefined;
    try {
      const mutation = new ConfigMutationService({
        store,
        describeConfig: () => { throw new Error("not used"); },
        modelCatalog: { model: () => undefined },
        presetsFile: undefined,
        tierCEnabled: false,
        reloadPresets: () => ({ ok: true }),
        reschedule: () => {},
        defaultTimezone: "UTC",
        logger,
      });
      publishLocalAgyRuntimeProvenance({
        getConfigMutation: () => mutation,
      } as never, fixture.runtime);

      hub = new BridgeHub({
        logger,
        config: {
          bridgePresets: new Map(),
          SEAM_BRIDGE_PUBLIC_URL: undefined,
        } as never,
        httpServer: server,
        mutation,
        healthPort: 3000,
        dataDir: dir,
        localBridgeTokenHash: "a".repeat(64),
      });
      const helloAck = vi.fn();
      const mux = {
        helloAck,
        rpc: vi.fn(async () => ({})),
        sendFrame: vi.fn(),
      };
      await (hub as any).onHello("bridge-fixture", mux, {
        v: PROTOCOL_VERSION,
        type: "hello",
        bridgeId: "bridge-fixture",
        instanceId: "bridge-instance-fixture",
        protocolVersion: PROTOCOL_VERSION,
        host: { os: "fixture-os", arch: "fixture-arch" },
        agents: [{
          agentId: "agy",
          version: AGENT_ADAPTER_VERSION,
          installed: true,
          ready: false,
          runtime: fixture.runtime.descriptor,
        }],
      });
      expect(helloAck).toHaveBeenCalledWith(true);

      const rows = store.listConfigMutations(2);
      expect(rows.map((row) => row.scope).sort()).toEqual([
        "runtime:agy@bridge-fixture",
        "runtime:agy@local",
      ]);
      const localRow = rows.find((row) => row.scope === "runtime:agy@local")!;
      expect(localRow).toMatchObject({
        tier: "runtime-provenance",
        scope: "runtime:agy@local",
        actorId: "seam-runtime",
        summary: "verified agy@local runtime provenance",
      });
      const after = JSON.parse(localRow.afterJson) as Record<string, any>;
      expect(after).toMatchObject({
        agentId: "agy",
        location: "local",
        runtime: {
          identity: expect.stringMatching(/^[a-f0-9]{64}$/),
          topology: "virtual-acp-native-cli",
          cwdPolicy: "session",
          provenance: { version: "audited-version", sha256: fixture.sha256 },
        },
      });
      for (const row of rows) {
        expect(row.beforeJson).toBe("{}");
        const persisted = JSON.parse(row.afterJson) as Record<string, any>;
        expect(Object.keys(persisted).sort()).toEqual(["agentId", "location", "runtime"]);
        expect(Object.keys(persisted.runtime).sort()).toEqual([
          "cwdPolicy",
          "environmentKeys",
          "identity",
          "provenance",
          "topology",
        ]);
        expect(Object.keys(persisted.runtime.provenance).sort()).toEqual([
          "sha256",
          "source",
          "version",
        ]);
        expect(persisted.runtime.environmentKeys).toContain("LANG");
      }
      const rendered = rows.map((row) =>
        formatConfigAuditDetail(row, new Date("2026-09-10T12:00:00.000Z")).after
      ).join("\n");
      const durableBytes = rows.map((row) => [
        row.beforeJson,
        row.afterJson,
        row.summary,
        row.scope,
      ].join("\n")).join("\n");
      for (const privateValue of [
        fixture.executable,
        path.dirname(fixture.executable),
        fixture.runtimeRoot,
        auditScope,
        auditSentinel,
        os.tmpdir(),
      ]) {
        expect(durableBytes).not.toContain(privateValue);
        expect(rendered).not.toContain(privateValue);
      }
      expect(() => mutation.recordRuntimeProvenance({
        agentId: "agy",
        location: "hostile",
        runtime: { ...fixture.runtime.descriptor, cwd: fixture.executable },
      })).toThrow(/private or invalid launch data/);

      const rejectedAck = vi.fn();
      await (hub as any).onHello("hostile-bridge", {
        helloAck: rejectedAck,
        rpc: vi.fn(async () => ({})),
        sendFrame: vi.fn(),
      }, {
        v: PROTOCOL_VERSION,
        type: "hello",
        bridgeId: "hostile-bridge",
        instanceId: "hostile-bridge-instance",
        protocolVersion: PROTOCOL_VERSION,
        host: { os: "fixture-os", arch: "fixture-arch" },
        agents: [{
          agentId: "agy",
          version: AGENT_ADAPTER_VERSION,
          installed: true,
          ready: false,
          runtime: { ...fixture.runtime.descriptor, immutableRoot: fixture.runtimeRoot },
        }],
      });
      expect(rejectedAck).toHaveBeenCalledWith(
        false,
        "native AGY runtime inventory contains private or invalid launch data",
      );
      expect(store.listConfigMutations(3)).toHaveLength(2);

      const bootstrapSource = fs.readFileSync(
        path.join(here, "..", "packages", "core", "src", "index.ts"),
        "utf8",
      );
      // #575: the local bridge owns local adapter inventory/provenance. The
      // controller must not publish a second, potentially disagreeing copy.
      expect(bootstrapSource).not.toContain(
        "publishLocalAgyRuntimeProvenance(orchestrator, agyRuntime);",
      );
    } finally {
      hub?.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fixture.cleanup();
    }
  });
});
