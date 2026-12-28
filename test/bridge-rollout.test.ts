import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { activationRefusal, artifactName, firstActivationFromBaselineAllowed, buildArtifact, commandRunner, makeScpCommand, makeSshCommand, parseArgs, parseKeyValues, receiptEventStreamsAcceptable, resolveTarget, rollbackPlan, runActivation, runPreflight, validateReadyReceipt, validateTargetMap, verifyChecksum } from "../scripts/lib/bridge-rollout.mjs";

const root = path.resolve(import.meta.dirname, "..");
const configured = JSON.parse(fs.readFileSync(path.join(root, "ops/bridge/targets.example.json"), "utf8"));
const targets = validateTargetMap(configured);
const token = "c".repeat(64);

function preflightReport(target: ReturnType<typeof resolveTarget>, overrides: Record<string, string> = {}): string {
  return Object.entries({
    reachable: "yes",
    bridge_id: target.bridgeId,
    pm2_app: target.pm2App,
    launcher: target.launcher ?? "pm2",
    identity_bound: "yes",
    remote_mutation: "no",
    pid: "123",
    platform: "darwin-arm64",
    artifact_mode: "managed",
    artifact_identity: `${"a".repeat(40)}:${"b".repeat(64)}`,
    artifact_source_sha: "a".repeat(40),
    checkout_source_sha: "not-applicable",
    artifact_checksum: "b".repeat(64),
    entrypoint_sha256: "c".repeat(64),
    bridge_version: "0.1.0",
    protocol_version: "1",
    drain_SIGUSR2: "yes",
    describeModelCatalog: "yes",
    fetchModelCatalog: "yes",
    rollout_ready: "yes",
    verification_agent: target.verifyAgent,
    process_started_at: "2026-09-11T14:00:00.000Z",
    enrolled: "no",
    enrollment_id: "none",
    baseline_digest: "none",
    baseline_rollback_proof: "none",
    node_path: target.nodePath,
    node_version: "v24.15.0",
    node_abi: "127",
    npm_version: "11.6.2",
    disk_path: target.checkoutPath,
    disk_bytes_available: "1024",
    release_parent: "ready",
    native_dependency: "better-sqlite3@11.10.0",
    native_install_strategy: "locked-prebuild",
    native_prebuild: "better-sqlite3@11.10.0-node-v127-darwin-arm64",
    native_install_ready: "yes",
    ...overrides,
  }).map(([key, value]) => `${key}=${value}`).join("\n") + "\n";
}

describe("bridge rollout target safety (#241)", () => {
  it("pins the full operator-owned deployment identity", () => {
    expect(resolveTarget(targets, "workstation")).toMatchObject({ bridgeId: "workstation", sshAlias: "workstation", pm2App: "remote-agent-bridge", expectedUid: 501, checkoutPath: "/Users/operator/seam-acp", entrypointPath: "/Users/operator/seam-acp/packages/bridge/dist/index.js", releaseRoot: "/Users/operator/.seam/bridge-rollouts" });
    expect(configured.targets["workstation"]).not.toHaveProperty("pidFilePath");
    expect(resolveTarget(targets, "portable-a")).toMatchObject({ bridgeId: "portable-a", sshAlias: "portable-a", pm2App: "seam-bridge", expectedUid: 501, workspaceArg: "/Users/operator" });
  });

  it("keeps the AGY laptops excluded for the surveyed reason, not a shared PM2-contract claim", () => {
    expect(configured.targets["excluded-portable-a"].sshAlias).toBe("excluded-portable-a");
    expect(configured.targets["excluded-portable-c"].sshAlias).toBe("excluded-portable-c");
    expect(configured.targets["excluded-portable-b"].sshAlias).toBe("excluded-portable-b");
    expect(() => resolveTarget(targets, "excluded-portable-a")).toThrow(/explicitly excluded.*privileged management/);
    expect(() => resolveTarget(targets, "excluded-portable-c")).toThrow(/explicitly excluded.*different account/);
    expect(() => resolveTarget(targets, "excluded-portable-b")).toThrow(/explicitly excluded.*different account/);
  });

  it("refuses every mutating phase for an explicitly unmanaged host, before command construction (#281, #282)", () => {
    // Deliberately synthetic. This guard used to read `portable-b` out of the
    // live target map, so enrolling that host once it HAD a verified SSH path
    // (#342) invalidated the guard rather than the rule — the assertion broke
    // while the behaviour it protects was untouched. The rule is about the
    // unmanaged STATE, so assert it against an entry no rollout decision can
    // reclassify.
    const map = validateTargetMap({
      schemaVersion: configured.schemaVersion,
      targets: {
        "unmanaged-host": {
          sshAlias: null,
          pm2App: null,
          verifyAgent: null,
          rolloutEnabled: false,
          unmanagedReason: "no verified SSH management path",
        },
      },
    });
    const target = map.get("unmanaged-host")!;
    expect(target.sshAlias).toBeNull();
    expect(target.unmanagedReason).toMatch(/no verified SSH management path/);
    for (const argv of [
      ["--target", "unmanaged-host", "--stage", "--apply"],
      ["--target", "unmanaged-host", "--activate", "--sha", "a".repeat(40), "--checksum", "b".repeat(64), "--stage-id", token, "--apply"],
    ]) {
      const parsed = parseArgs(argv);
      expect(() => resolveTarget(map, parsed.target)).toThrow(/explicitly excluded.*no verified SSH management path/);
    }
    expect(() => makeSshCommand(target, ["preflight"], "fixed-script")).toThrow(/explicitly excluded/);
    // #281: enrollment must refuse the same state. Recording a baseline for a
    // host with no verified management path would produce a rollback target
    // nobody could ever restore to — the inversion of the primitive's purpose.
    for (const argv of [
      ["--target", "unmanaged-host", "--enroll", "--apply"],
      ["--target", "unmanaged-host", "--rebaseline", "--apply"],
      ["--target", "unmanaged-host", "--restore-baseline", "--enrollment-id", token, "--apply"],
    ]) {
      const parsed = parseArgs(argv);
      expect(() => resolveTarget(map, parsed.target)).toThrow(/explicitly excluded/);
    }
    expect(() => makeSshCommand(target, ["enroll", token, token], "fixed-script")).toThrow(/explicitly excluded/);
    expect(() => makeScpCommand(target, "/tmp/release.tgz", `${artifactName("a".repeat(40), "b".repeat(64))}.upload-${token}`)).toThrow(/explicitly excluded/);
  });

  it("records portable-b as managed now that it has a verified SSH path (#342)", () => {
    // The state change the guard above deliberately no longer encodes.
    // Enrolling was only legitimate BECAUSE the path now exists: a chisel
    // reverse tunnel on port 2228 under pm2, with key auth from the server.
    // #281's invariant — never record a baseline for a host nobody could
    // restore to — is preserved by that fact, not by the host staying marked
    // unmanaged.
    const target = resolveTarget(targets, "portable-b");
    expect(target.sshAlias).toBe("portable-b");
    expect(target.rolloutEnabled).toBe(true);
    expect(target.unmanagedReason ?? null).toBeNull();
  });

  it("surfaces the enrollment-specific reason behind the activation capability gate (#281)", () => {
    const target = resolveTarget(targets, "workstation");
    // The gate itself is unchanged — it still refuses — but a legacy host no
    // longer gets a generic capability message that hides which of the four
    // legacy states it is actually in.
    const legacy = (overrides: Record<string, string>) =>
      parseKeyValues(preflightReport(target, { artifact_mode: "legacy-checkout", rollout_ready: "no", ...overrides }));
    expect(activationRefusal(legacy({ enrolled: "no" }))).toMatch(/nothing is enrolled.*legacy_previous_release_not_receipt_capable.*--enroll/s);
    expect(activationRefusal(legacy({ enrolled: "drifted", enrollment_id: "a".repeat(64), baseline_digest: "b".repeat(64), baseline_rollback_proof: "reduced-baseline" })))
      .toMatch(/enrolled_baseline_state_drift/);
    // #288: a baseline that cannot be drained still cannot host a transition,
    // and the operator is told which rung failed.
    expect(activationRefusal(legacy({ enrolled: "yes", enrollment_id: "a".repeat(64), baseline_digest: "b".repeat(64), baseline_rollback_proof: "reduced-baseline", drain_SIGUSR2: "no" })))
      .toMatch(/enrolled_baseline_not_drainable/);
    expect(activationRefusal(legacy({ enrolled: "yes", enrollment_id: "a".repeat(64), baseline_digest: "b".repeat(64), baseline_rollback_proof: "reduced-baseline", protocol_version: "2" })))
      .toMatch(/enrolled_baseline_protocol_unsupported/);
    // #288: a drainable, protocol-1 enrolled host is no longer refused at all —
    // the capability gate is decomposed, not relaxed, and the two catalog RPCs
    // are demanded of the NEW release on the new connection instead.
    const eligible = legacy({ enrolled: "yes", enrollment_id: "a".repeat(64), baseline_digest: "b".repeat(64), baseline_rollback_proof: "reduced-baseline" });
    expect(firstActivationFromBaselineAllowed(eligible)).toBe(true);
    // …and the exception is scoped to legacy hosts, so it stops applying the
    // moment the entrypoint resolves into a managed release — and applies again
    // if the host later returns to a verified legacy baseline.
    expect(firstActivationFromBaselineAllowed(parseKeyValues(preflightReport(target, { rollout_ready: "no", enrolled: "yes", enrollment_id: "a".repeat(64), baseline_digest: "b".repeat(64), baseline_rollback_proof: "receipt" })))).toBe(false);
    expect(firstActivationFromBaselineAllowed(legacy({ enrolled: "no" }))).toBe(false);
    // The exception is a DECOMPOSITION of the gate, not a hole in it: the old
    // process must still be drainable and speak protocol 1, because the
    // transition itself depends on both.
    expect(firstActivationFromBaselineAllowed(legacy({ enrolled: "yes", enrollment_id: "a".repeat(64), baseline_digest: "b".repeat(64), baseline_rollback_proof: "reduced-baseline", drain_SIGUSR2: "no" }))).toBe(false);
    expect(firstActivationFromBaselineAllowed(legacy({ enrolled: "yes", enrollment_id: "a".repeat(64), baseline_digest: "b".repeat(64), baseline_rollback_proof: "reduced-baseline", protocol_version: "2" }))).toBe(false);
    expect(firstActivationFromBaselineAllowed(legacy({ enrolled: "drifted", enrollment_id: "a".repeat(64), baseline_digest: "b".repeat(64), baseline_rollback_proof: "reduced-baseline" }))).toBe(false);
    // A managed host keeps the original message; enrollment says nothing there.
    expect(activationRefusal(parseKeyValues(preflightReport(target, { rollout_ready: "no" })))).toBe(
      "active bridge lacks the verified drain/protocol/catalog capabilities required for activation or rollback"
    );
  });

  it("rejects unknown fields, shell characters, path ambiguity, and incomplete identities", () => {
    expect(() => resolveTarget(targets, "unknown-host")).toThrow(/unknown/);
    expect(() => parseArgs(["--target", "workstation", "--app", "anything"])).toThrow(/unknown option/);
    const base = { ...configured.targets["workstation"] };
    expect(() => validateTargetMap({ schemaVersion: 3, targets: { ok: { ...base, sshAlias: "host;id" } } })).toThrow(/unsafe SSH/);
    expect(() => validateTargetMap({ schemaVersion: 3, targets: { ok: { ...base, checkoutPath: "/safe/../escape", entrypointPath: "/safe/../escape/packages/bridge/dist/index.js" } } })).toThrow(/unsafe checkout/);
    expect(() => validateTargetMap({ schemaVersion: 3, targets: { ok: { ...base, nodePath: "node" } } })).toThrow(/unsafe nodePath/);
    expect(() => validateTargetMap({ schemaVersion: 3, targets: { ok: { ...base, surprise: "x" } } })).toThrow(/unknown target property/);
    expect(() => validateTargetMap({ schemaVersion: 3, targets: { ok: { ...base, pidFilePath: "/stale/app-0.pid" } } })).toThrow(/unknown target property.*pidFilePath/);
    expect(() => validateTargetMap({ schemaVersion: 3, targets: { ok: { sshAlias: null, pm2App: null, verifyAgent: null, rolloutEnabled: false } } })).toThrow(/requires a safe reason/);
    expect(() => validateTargetMap({ schemaVersion: 3, targets: { ok: { sshAlias: "known-host", pm2App: null, verifyAgent: null, rolloutEnabled: false } } })).toThrow(/requires a safe reason/);
  });

  it("constructs argv directly with every pinned identity field", () => {
    const target = resolveTarget(targets, "workstation");
    const ssh = makeSshCommand(target, ["preflight"], "fixed-script");
    expect(ssh.file).toBe("ssh"); expect(ssh.input).toBe("fixed-script"); expect(ssh.mutates).toBe(false);
    expect(ssh.args).toContain(target.nodePath); expect(ssh.args).toContain(target.entrypointPath); expect(ssh.args).not.toContain("/Users/operator/.pm2/pids/remote-agent-bridge-0.pid"); expect(ssh.args.at(-1)).toBe("preflight");
    const name = `${artifactName("a".repeat(40), "b".repeat(64))}.upload-${token}`;
    expect(makeScpCommand(target, "/tmp/release.tgz", name).args.at(-1)).toBe(`workstation:${target.releaseRoot}/incoming/${name}`);
  });

  it("bounds connection setup separately while giving preflight the existing activation window", () => {
    const target = resolveTarget(targets, "workstation");
    const preflight = makeSshCommand(target, ["preflight"], "fixed-script");
    const activation = makeSshCommand(target, ["activate", "a".repeat(40), token, token, token, "900", token], "fixed-script");
    expect(preflight.args).toContain("ConnectTimeout=10");
    expect(preflight.timeoutMs).toBe(activation.timeoutMs);
    expect(preflight.timeoutMs).toBeGreaterThan(900_000);
    expect(preflight.mutates).toBe(false);
  });
});

describe("bridge rollout gating and verification (#241)", () => {
  it("lets a connected preflight finish after the old 30-second cutoff", async () => {
    const target = resolveTarget(targets, "workstation");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-preflight-window-"));
    const ready = path.join(dir, "ready");
    const release = path.join(dir, "release");
    const child = `
      const fs = require('node:fs'), path = require('node:path');
      const [dir, report] = process.argv.slice(1);
      fs.writeFileSync(path.join(dir, 'ready'), '');
      const wait = setInterval(() => {
        if (!fs.existsSync(path.join(dir, 'release'))) return;
        clearInterval(wait); process.stdout.write(report);
      }, 10);
    `;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const result = runPreflight(target, "fixed-script", (command: Parameters<typeof commandRunner>[0]) =>
      commandRunner({ ...command, file: process.execPath, args: ["-e", child, dir, preflightReport(target)] }));
    // Observe rejection immediately, even when testing the old timeout.
    void result.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 5_000 });
      await vi.advanceTimersByTimeAsync(31_000);
      fs.writeFileSync(release, "");
      await expect(result).resolves.toMatchObject({ report: { reachable: "yes", remote_mutation: "no" } });
    } finally {
      fs.writeFileSync(release, "");
      await result.catch(() => undefined);
      vi.useRealTimers();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);

  it("defaults to one-host dry-run and requires immutable phase identities", () => {
    expect(parseArgs(["--target", "workstation"])).toMatchObject({ action: "preflight", apply: false });
    expect(parseArgs(["--target", "workstation", "--prune-plan"])).toMatchObject({ action: "prune-plan", apply: false });
    expect(() => parseArgs(["--target", "workstation", "--prune-plan", "--apply"])).toThrow(/read-only/);
    expect(parseArgs(["--target", "workstation", "--stage", "--apply"])).toMatchObject({ action: "stage", apply: true });
    expect(parseArgs(["--target", "workstation", "--rebaseline", "--apply"])).toMatchObject({ action: "rebaseline", apply: true });
    expect(() => parseArgs(["--target", "workstation", "--rebaseline"])).toThrow(/requires --apply/);
    expect(() => parseArgs(["--all", "--rebaseline", "--apply"])).toThrow(/--all supports only/);
    expect(() => parseArgs(["--target", "workstation", "--stage"])).toThrow(/requires --apply/);
    expect(() => parseArgs(["--target", "workstation", "--activate", "--sha", "a".repeat(40), "--checksum", "b".repeat(64), "--apply"])).toThrow(/stage-id/);
    expect(() => parseArgs(["--target", "workstation", "--rollback", "--apply"])).toThrow(/activation-id/);
    expect(() => parseArgs([])).toThrow(/exactly one host/);
  });

  it("dry-run accepts only a fully bound identity response", async () => {
    const target = resolveTarget(targets, "portable-a");
    const fake = vi.fn(async (command: { mutates: boolean }) => { expect(command.mutates).toBe(false); return { stdout: preflightReport(target), stderr: "" }; });
    expect((await runPreflight(target, "fixed-script", fake)).report.pid).toBe("123");
    const mismatch = vi.fn(async () => ({ stdout: "bridge_id=other\npm2_app=seam-bridge\nidentity_bound=yes\n", stderr: "" }));
    await expect(runPreflight(target, "fixed-script", mismatch)).rejects.toThrow(/identity/);
    // #281: enrollment evidence is part of the bound identity response, and a
    // half-reported baseline is refused rather than read as "not enrolled".
    const halfEnrolled = vi.fn(async () => ({ stdout: preflightReport(target, { enrolled: "yes" }), stderr: "" }));
    await expect(runPreflight(target, "fixed-script", halfEnrolled)).rejects.toThrow(/enrollment evidence/);
    const wrongVerifier = vi.fn(async () => ({ stdout: preflightReport(target, { verification_agent: "other-agent" }), stderr: "" }));
    await expect(runPreflight(target, "fixed-script", wrongVerifier)).rejects.toThrow(/verification identity evidence/);
    const badStartTime = vi.fn(async () => ({ stdout: preflightReport(target, { process_started_at: "not-a-time" }), stderr: "" }));
    await expect(runPreflight(target, "fixed-script", badStartTime)).rejects.toThrow(/verification identity evidence/);
  });

  it("refuses an unsupported native runtime in preflight before staging", async () => {
    const target = resolveTarget(targets, "workstation");
    const fake = vi.fn(async (command: { mutates: boolean }) => {
      expect(command.mutates).toBe(false);
      return { stdout: preflightReport(target, { node_abi: "137", native_prebuild: "better-sqlite3@11.10.0-node-v137-darwin-x64", native_install_ready: "no" }), stderr: "" };
    });
    await expect(runPreflight(target, "fixed-script", fake)).rejects.toThrow(/configured interpreter .* unsupported ABI 137.*reviewed ABIs are 108, 115, 127, 131/);
  });

  it("does not trust a remote ready flag for an unreviewed interpreter ABI", async () => {
    const target = resolveTarget(targets, "workstation");
    const fake = vi.fn(async () => ({
      stdout: preflightReport(target, { node_abi: "137", native_prebuild: "better-sqlite3@11.10.0-node-v137-darwin-x64", native_install_ready: "yes" }),
      stderr: "",
    }));
    await expect(runPreflight(target, "fixed-script", fake)).rejects.toThrow(/configured interpreter .* unsupported ABI 137/);
  });

  it("refuses a mapped SSH host whose reported bridge id differs from the target before mutation (#282)", async () => {
    const media = configured.targets["workstation"];
    const mapped = validateTargetMap({
      schemaVersion: 3,
      targets: { "portable-b": { ...media, sshAlias: "home-bridge" } },
    });
    const target = resolveTarget(mapped, "portable-b");
    const fake = vi.fn(async (command: { mutates: boolean }) => {
      expect(command.mutates).toBe(false);
      return { stdout: preflightReport(target, { bridge_id: "home-bridge" }), stderr: "" };
    });
    await expect(runPreflight(target, "fixed-script", fake)).rejects.toThrow(/remote deployment identity did not match/);
    expect(fake).toHaveBeenCalledOnce();
  });

  it("refuses checksum mismatch and MODIFIED TRACKED artifact sources", async () => {
    expect(verifyChecksum("a".repeat(64), "a".repeat(64))).toBe(true);
    expect(() => verifyChecksum("a".repeat(64), "b".repeat(64))).toThrow(/checksum mismatch/);
    // The guard that matters is unchanged: tracked source edits still refuse.
    const fake = vi.fn(async () => ({ stdout: " M packages/bridge/src/index.ts\n", stderr: "" }));
    await expect(buildArtifact("/unused", fake)).rejects.toThrow(/modified tracked/);
  });

  it("#484: an untracked scratch file no longer blocks staging", async () => {
    // It blocked twice on 2026-09-21, both times on a scratch script written
    // into scripts/. Nothing untracked can reach the artifact —
    // `collectArtifactFiles` takes fixed manifests plus the two dist trees —
    // so this is ergonomics, not a weakened guard.
    const calls: string[][] = [];
    const fake = vi.fn(async (cmd: { file: string; args: string[] }) => {
      calls.push([cmd.file, ...cmd.args]);
      if (cmd.args.includes("--untracked-files=no")) return { stdout: "", stderr: "" };
      if (cmd.args.includes("--untracked-files=all")) return { stdout: "?? scripts/scratch.mjs\n", stderr: "" };
      if (cmd.args.includes("rev-parse")) return { stdout: "not-a-sha\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    // It gets PAST the worktree gate and fails later, on the SHA — which is
    // the proof that the untracked file no longer refuses.
    await expect(buildArtifact("/unused", fake as never)).rejects.toThrow(/committed source SHA/);
    expect(calls.some((c) => c.includes("--untracked-files=no"))).toBe(true);
  });

  it("#484: still refuses when the BUILD changes the worktree", async () => {
    // The post-build check used to compare against empty. It now compares
    // against a pre-build snapshot, so a pre-existing untracked file cannot
    // masquerade as a build side effect — but a real one must still refuse.
    // Mutation found this guard had no coverage at all after the rewrite.
    let builds = 0;
    const fake = vi.fn(async (cmd: { file: string; args: string[] }) => {
      if (cmd.file === "npm") { builds += 1; return { stdout: "", stderr: "" }; }
      if (cmd.args?.includes("--untracked-files=no")) return { stdout: "", stderr: "" };
      if (cmd.args?.includes("--untracked-files=all")) {
        // Clean before the build; the build then wrote something.
        return { stdout: builds ? "?? packages/bridge/generated.js\n" : "", stderr: "" };
      }
      if (cmd.args?.includes("rev-parse")) return { stdout: `${"a".repeat(40)}\n`, stderr: "" };
      return { stdout: "", stderr: "" };
    });
    await expect(buildArtifact("/unused", fake as never)).rejects.toThrow(/build changed tracked or untracked source/);
  });

  it("#484: a pre-existing untracked file is not mistaken for a build side effect", async () => {
    let builds = 0;
    const fake = vi.fn(async (cmd: { file: string; args: string[] }) => {
      if (cmd.file === "npm") { builds += 1; return { stdout: "", stderr: "" }; }
      if (cmd.args?.includes("--untracked-files=no")) return { stdout: "", stderr: "" };
      // The same scratch file before and after — unchanged by the build.
      if (cmd.args?.includes("--untracked-files=all")) return { stdout: "?? scripts/scratch.mjs\n", stderr: "" };
      if (cmd.args?.includes("rev-parse")) return { stdout: `${"a".repeat(40)}\n`, stderr: "" };
      return { stdout: "", stderr: "" };
    });
    // Gets past both worktree gates and fails later, in artifact assembly.
    await expect(buildArtifact("/unused", fake as never)).rejects.not.toThrow(/worktree|build changed/);
    expect(builds).toBe(2);
  });

  it("requires nonce, target, PIDs, instance, ordered fresh window, controller ack and both RPCs", () => {
    const t0 = Date.parse("2026-09-08T00:00:00.000Z");
    const expected = { activationId: "a".repeat(64), bridgeId: "workstation", sha: "b".repeat(40), checksum: "c".repeat(64), stageId: "d".repeat(64), oldPid: 41, pid: 57, instanceId: "instance", protocolVersion: 1, agentId: "grok", notBefore: t0, notAfter: t0 + 10_000 };
    const good = { formatVersion: 2, activationId: expected.activationId, bridgeId: expected.bridgeId, sourceSha: expected.sha, artifactChecksum: expected.checksum, stageId: expected.stageId, oldPid: 41, pid: 57, instanceId: "instance", protocolVersion: 1, startedAt: "2026-09-08T00:00:00.000Z", helloAcceptedAt: "2026-09-08T00:00:01.000Z", controllerVerifiedAt: "2026-09-08T00:00:04.000Z", completedAt: "2026-09-08T00:00:04.000Z", catalogRpcs: { grok: { describeModelCatalogAt: "2026-09-08T00:00:02.000Z", fetchModelCatalogAt: "2026-09-08T00:00:03.000Z" } }, controllerAck: { activationId: expected.activationId, bridgeId: expected.bridgeId, instanceId: "instance", pid: 57, sourceSha: expected.sha, artifactChecksum: expected.checksum } };
    expect(validateReadyReceipt(good, expected)).toBe(true);
    expect(() => validateReadyReceipt({ ...good, activationId: "e".repeat(64) }, expected)).toThrow(/this activation/);
    expect(() => validateReadyReceipt({ ...good, pid: 41 }, expected)).toThrow(/process identity/);
    expect(() => validateReadyReceipt({ ...good, completedAt: "2026-09-09T00:00:00.000Z" }, expected)).toThrow(/stale/);
    expect(() => validateReadyReceipt({ ...good, controllerAck: undefined }, expected)).toThrow(/controller/);
    expect(() => validateReadyReceipt({ ...good, controllerAck: { ...good.controllerAck, artifactChecksum: "e".repeat(64) } }, expected)).toThrow(/controller/);
    // #489: catalog vs controller-ack may invert by milliseconds. This list
    // never included catalog times, so the plex-shaped receipt already passed
    // here; stream grouping still accepts it and still rejects a same-stream
    // inversion.
    const plexShaped = {
      ...good,
      helloAcceptedAt: "2026-09-08T00:00:01.000Z",
      catalogRpcs: { grok: { describeModelCatalogAt: "2026-09-08T00:00:01.010Z", fetchModelCatalogAt: "2026-09-08T00:00:01.020Z" } },
      controllerVerifiedAt: "2026-09-08T00:00:01.007Z",
      completedAt: "2026-09-08T00:00:01.007Z",
    };
    expect(validateReadyReceipt(plexShaped, expected)).toBe(true);
    expect(() => validateReadyReceipt({
      ...good,
      helloAcceptedAt: "2026-09-08T00:00:03.000Z",
      catalogRpcs: { grok: { describeModelCatalogAt: "2026-09-08T00:00:02.000Z", fetchModelCatalogAt: "2026-09-08T00:00:02.100Z" } },
    }, expected)).toThrow(/stale or outside/);
  });

  it("#489: grouping catalog and controller-ack streams accepts the plex 3ms inversion", () => {
    const expected = { started: Date.parse("2026-09-21T16:15:26.611Z"), deadline: Date.parse("2026-09-21T16:22:26.611Z") };
    const plex = {
      startedAt: "2026-09-21T16:15:26.611Z",
      helloAcceptedAt: "2026-09-21T16:15:32.861Z",
      catalogRpcs: { grok: { describeModelCatalogAt: "2026-09-21T16:15:33.562Z", fetchModelCatalogAt: "2026-09-21T16:15:33.830Z" } },
      controllerVerifiedAt: "2026-09-21T16:15:33.559Z",
      completedAt: "2026-09-21T16:15:33.559Z",
    };
    expect(receiptEventStreamsAcceptable(plex, expected, "grok")).toBe(true);
    // Mutation: a single total order across both streams reintroduces the false unconfirmed.
    const naive = [
      plex.startedAt, plex.helloAcceptedAt,
      plex.catalogRpcs.grok.describeModelCatalogAt, plex.catalogRpcs.grok.fetchModelCatalogAt,
      plex.controllerVerifiedAt, plex.completedAt,
    ].map(Date.parse);
    expect(naive.every((time, index) => !index || time >= naive[index - 1])).toBe(false);
    const invertedHello = {
      ...plex,
      helloAcceptedAt: "2026-09-21T16:15:33.900Z",
    };
    expect(receiptEventStreamsAcceptable(invertedHello, expected, "grok")).toBe(false);
  });

  it("bounds subprocess duration/output and redacts diagnostics", async () => {
    await expect(commandRunner({ file: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], timeoutMs: 20 })).rejects.toThrow(/timed out/);
    await expect(commandRunner({ file: process.execPath, args: ["-e", "process.stdout.write('x'.repeat(1000))"] }, { maxStdoutBytes: 10 })).rejects.toThrow(/stdout limit/);
    await expect(commandRunner({ file: process.execPath, args: ["-e", "process.stderr.write('token=super-secret');process.exit(2)"] })).rejects.not.toThrow(/super-secret/);
  });

  it("generates only an explicit version-bound rollback", () => {
    expect(rollbackPlan(resolveTarget(targets, "workstation"), token)).toEqual({ target: "workstation", command: `npm run bridge:rollout -- --target workstation --rollback --activation-id ${token} --apply`, automatic: false });
  });

  it("separates an incomplete activation from deployed-but-unconfirmed verification output (#328)", () => {
    const local = fs.readFileSync(path.join(root, "scripts/bridge-rollout.mjs"), "utf8");
    const remote = fs.readFileSync(path.join(root, "scripts/bridge-rollout-remote.mjs"), "utf8");
    expect(local).toContain("await runActivation(");
    expect(local).not.toContain('console.error("activation=failed_or_incomplete")');
    expect(local).not.toContain("activation=deployed_verification_unconfirmed");
    expect(remote).toContain("activation=verification_failed");
    expect(remote).toContain("verification_reason=catalog_rpc_not_observed");
    expect(remote).toContain('reason: "activation_hello_timeout"');
    expect(remote).not.toContain("activation_receipt_timeout");
  });

  it("detaches bridges and signals only the daemon main PID, with no secret-bearing or immediate supervisor command", () => {
    const source = ["scripts/bridge-rollout-remote.sh", "scripts/bridge-rollout-remote.mjs", "scripts/bridge-rollout.mjs", "scripts/lib/bridge-rollout.mjs"].map((file) => fs.readFileSync(path.join(root, file), "utf8")).join("\n");
    expect(source).not.toMatch(/pm2\s+(?:restart|reload|jlist|prettylist|env)\b/i);
    expect(source).not.toMatch(/systemctl\s+(?:restart|stop|kill|reload)\b/i);
    expect(source).not.toMatch(/SIGKILL.*oldPid|process\.kill\(-/);
    const cutover = source.slice(source.indexOf("async function cutoverSessiond("), source.indexOf("async function cutoverSessiond(") + 2_000);
    expect(cutover).toContain('process.kill(before.pid, "SIGTERM")');
    expect(source.match(/process\.kill\([^\n]*"SIGTERM"/g)).toEqual(['process.kill(before.pid, "SIGTERM"']);
    expect(source).toContain('process.kill(before.pid, "SIGUSR2")');
    expect(source).toContain("systemdMainPid");
    // #484 re-aimed this, and tightened it. The gate is spelled
    // `report.rollout_ready !== "yes"` since the preflight result is
    // destructured, and it now guards BOTH the single-host path and the
    // combined stage+activate path — so require it in both rather than once.
    expect(source.match(/report\.rollout_ready !== "yes"/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(source).toContain("activationRefusal(report)");
  });
});

describe("activation outcome reporting (#370)", () => {
  // All execution is injected; this target never comes from the live fleet.
  const target = resolveTarget(validateTargetMap({ schemaVersion: 3, targets: {
    "fixture-host": {
      rolloutEnabled: true, sshAlias: "fixture-host", pm2App: "fixture-bridge", verifyAgent: "grok", expectedUid: 501,
      checkoutPath: "/fixture/checkout", entrypointPath: "/fixture/checkout/packages/bridge/dist/index.js",
      nodePath: "/fixture/node", pm2ModulePath: "/fixture/pm2",
      releaseRoot: "/fixture/releases", workspaceArg: null,
    },
  } }), "fixture-host");
  const options = { sha: "d".repeat(40), checksum: "e".repeat(64), stageId: token, timeoutSeconds: 10 };
  const before = parseKeyValues(preflightReport(target));
  const activeReport = (overrides: Record<string, string> = {}) => preflightReport(target, {
    artifact_source_sha: options.sha, artifact_checksum: options.checksum,
    artifact_identity: `${options.sha}:${options.checksum}`, pid: "456", ...overrides,
  });
  async function failedAttempt(reason: string, observed: string | Error, initial = before) {
    const run = vi.fn().mockRejectedValueOnce(new Error(`ssh failed (1): error=${reason}`));
    if (observed instanceof Error) run.mockRejectedValueOnce(observed);
    else run.mockResolvedValueOnce({ stdout: observed, stderr: "" });
    const result = await runActivation({ target, options, activationId: token, operationId: "f".repeat(64), remoteScript: "fixture-script", before: initial }, run);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![0]).toMatchObject({ mutates: true });
    expect(run.mock.calls[1]![0]).toMatchObject({ mutates: false });
    expect(run.mock.calls[1]![0].args.at(-1)).toBe("preflight");
    return { ...result, report: parseKeyValues(result.stdout) };
  }

  it.each(["receipt_verification_failed", "target_lock_busy"])("reports ACTIVE after a post-swap %s, without a rollback remedy", async (reason) => {
    const result = await failedAttempt(reason, activeReport());
    expect(result.report).toMatchObject({ activation: "active_post_step_failed", release_active: "yes", recommended_action: "inspect_failed_post_step_do_not_retry_activation" });
    expect(result.report.failed_step).toContain(reason);
    expect(result.stdout).not.toContain("rollback_command=");
    expect(result.exitCode).toBe(1); // automation still sees the failed post-step
  });

  it("retains failure and optional rollback for a genuine pre-swap failure, recommending retry", async () => {
    const result = await failedAttempt("activation_envelope_failed", preflightReport(target));
    expect(result.report).toMatchObject({ activation: "not_activated", release_active: "no", recommended_action: "fix_failed_step_then_retry", rollback_applicability: "not_needed_before_swap" });
    expect(result.report.rollback_command).toBe(rollbackPlan(target, token).command);
    expect(result.exitCode).toBe(1);
  });

  it("reports a stale-lock retry separately when the prior interrupted run already activated", async () => {
    const observed = activeReport();
    const result = await failedAttempt("target_lock_busy", observed, parseKeyValues(observed));
    expect(result.report).toMatchObject({ activation: "active_post_step_failed", release_active: "yes", coordination: "lock_blocked", lock_note: "concurrency_refusal_not_activation_evidence" });
    expect(result.stdout).not.toContain("rollback_command=");
  });

  it("does not treat a lock refusal itself as proof of activation", async () => {
    const result = await failedAttempt("target_lock_busy", preflightReport(target));
    expect(result.report).toMatchObject({ activation: "not_activated", release_active: "no", coordination: "lock_blocked", recommended_action: "resolve_concurrency_then_retry" });
  });

  it("requires the exact checksum, not merely the requested source SHA", async () => {
    const checksum = "9".repeat(64);
    const result = await failedAttempt("target_lock_busy", activeReport({ artifact_checksum: checksum, artifact_identity: `${options.sha}:${checksum}` }));
    expect(result.report.release_active).toBe("no");
    expect(result.report.activation).toBe("not_activated");
  });

  it.each(["123", "", "invalid"])("does not claim a serving release from the swapped link alone (pid=%s)", async (pid) => {
    const result = await failedAttempt("replacement_timeout", activeReport({ pid }));
    expect(result.report).toMatchObject({ activation: "failed_or_incomplete", release_active: "unknown" });
    expect(result.report.rollback_command).toBe(rollbackPlan(target, token).command);
  });

  it("reports uncertainty rather than inventing activation state when the re-read fails", async () => {
    const result = await failedAttempt("target_lock_busy", new Error("identity_process_unavailable"));
    expect(result.report).toMatchObject({ activation: "failed_or_incomplete", release_active: "unknown", coordination: "lock_blocked", observation_error: "identity_process_unavailable" });
  });

  it("keeps successful activation output unchanged without any extra command", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "activation=verified\n", stderr: "" });
    await expect(runActivation({ target, options, activationId: token, operationId: "f".repeat(64), remoteScript: "fixture-script", before }, run)).resolves.toEqual({ stdout: "activation=verified\n", exitCode: 0 });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
