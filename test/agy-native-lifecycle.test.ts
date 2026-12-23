import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import Database from "better-sqlite3";
import { pino } from "pino";
import { afterEach, describe, it, expect, vi } from "vitest";
import { AgySessionStore, makeAgyProfile, readErrorClassification } from "@seam/adapters";
import { AgentRuntime, type AgentEvent } from "../packages/core/src/agents/agent-runtime.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import { createManagedAgyFixture, createOrdinaryAgyFixture } from "./helpers/agy-runtime-fixture.js";
import { createRung1Recovery } from "../packages/bridge/src/rung1-recovery.js";
import { AgyTurnLifecycle } from "../packages/adapters/src/agy-lifecycle.js";
import { ModelCatalogService } from "../packages/core/src/core/model-catalog/service.js";
import { ModelCatalogStore } from "../packages/core/src/core/model-catalog/store.js";
import * as processGroup from "../packages/adapters/src/process-group.js";

const fixtures = fileURLToPath(new URL("./fixtures/agy-native-capabilities/", import.meta.url));
const logger = pino({ level: "silent" }) as unknown as Logger;
type Row = { scenario?: string; pid?: number; prompt?: string; conversationId?: string; resumedConversation?: string | null; args?: string[]; home?: string; signal?: string; mcpConfig?: unknown };
type ReplayRow = Row & { request: { conversationId: string; subscriberId: string; initialStepsPageBounds?: { startIndex: number; endIndexExclusive?: number } };
  unboundedBytes: number; selectedBytes: number; validJson: boolean; historicalCount: number; selectedIndices: number[] };
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const activeFixtures = new Set<() => Promise<void>>();
afterEach(async () => { for (const close of [...activeFixtures]) await close(); });

vi.mock("../packages/core/src/core/recovery-directive.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../packages/core/src/core/recovery-directive.js")>();
  return { ...actual, runBoundedRecovery: (opts: Parameters<typeof actual.runBoundedRecovery>[0]) => {
    let elapsed = 0;
    // Advance recovery's clock only; native process deadlines and I/O stay real.
    return actual.runBoundedRecovery({ ...opts, now: () => Date.now() + elapsed,
      sleep: async ms => { elapsed += ms; } });
  } };
});

async function fixture(timeoutSeconds = 10, fixtureLogger: Logger = logger, stopAfterNativeFailure = false,
  replay?: { stored: number; database?: number }, managed = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-r5-"));
  const log = path.join(root, "invocations");
  const ordinary = (managed ? createManagedAgyFixture : createOrdinaryAgyFixture)({
    source: path.join(fixtures, "fake-native-agy.mjs"), version: "agy fixture 1.1.28", cwd: root,
    environment: { SEAM_AGY_CAPABILITY_FIXTURE_DIR: fixtures, SEAM_AGY_CAPABILITY_INVOCATIONS: log,
      SEAM_AGY_CAPABILITY_BRAIN_DIR: path.join(process.env.HOME!, ".gemini/antigravity-cli/brain") },
  });
  const profile = makeAgyProfile({
    runtime: ordinary.runtime, dataDir: root, defaultModel: "Fixture Native Model",
    printTimeoutSeconds: timeoutSeconds, exposeGlobalStaging: false,
    mcpServers: [{ type: "http", name: "must-not-inherit", url: "http://127.0.0.1:9", headers: [] }],
  });
  const runtime = new AgentRuntime({ logger: fixtureLogger, profile, spawnFn: profile.spawn.bind(profile) });
  const events: AgentEvent[] = [];
  runtime.onEvent(async event => {
    events.push(event);
    if (stopAfterNativeFailure && event.kind === "recovery") await runtime.cancel();
  });
  const rows = (): Row[] => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n")
    .filter(Boolean).map(line => JSON.parse(line) as Row) : [];
  let closing: Promise<void> | undefined;
  let conversationDb: string | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    try { await runtime.dispose(); }
    finally {
      // The invocation log belongs to this fixture, including resistant children.
      for (const row of rows()) if (row.pid && alive(row.pid)) {
        try { process.kill(row.pid, "SIGKILL"); } catch { /* already exited */ }
      }
      ordinary.cleanup();
      if (conversationDb) fs.rmSync(conversationDb, { force: true });
      fs.rmSync(root, { recursive: true, force: true });
      activeFixtures.delete(close);
    }
  })();
  activeFixtures.add(close);
  try {
    const restoredSession = randomUUID();
    if (replay) {
      const cascadeId = randomUUID();
      await new AgySessionStore(path.join(root, "agy-sessions.json")).put(restoredSession, {
        cascadeId, maxStepIndex: replay.stored, cwd: root, modelId: "fixture-native-model",
      });
      if (replay.database !== undefined) {
        const dir = path.join(process.env.HOME!, ".gemini/antigravity-cli/conversations");
        fs.mkdirSync(dir, { recursive: true });
        conversationDb = path.join(dir, `${cascadeId}.db`);
        const db = new Database(conversationDb);
        try {
          db.exec("CREATE TABLE steps (idx INTEGER)");
          db.prepare("INSERT INTO steps (idx) VALUES (?)").run(replay.database);
        } finally { db.close(); }
      }
    }
    await runtime.start();
    if (replay) await runtime.loadSession({ sessionId: restoredSession, cwd: root, model: "fixture-native-model", strictModel: true });
    else await runtime.newSession({ cwd: root, model: "fixture-native-model", strictModel: true });
  } catch (error) { await close(); throw error; }
  return { root, runtime, ordinary, events, rows, close };
}

describe.sequential("R5 native production lifecycle", () => {
  it("#1215 snapshots the phase at exit before close drains the diagnostic", async () => {
    const f = await fixture();
    const run = new AgyTurnLifecycle("fixture-exit-phase", 5_000);
    try {
      const prepared = f.ordinary.runtime.prepare(["-p", "r5-exit"], f.root, {
        detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
      const proc = prepared.spawn();
      run.attach(proc, false, false, [], prepared.provenance);
      proc.once("exit", () => { run.streaming = true; });
      await once(proc, "close");
      expect(run.abort.signal.reason).toMatchObject({ code: "exited_early", nativeExit: { phase: "startup" } });
    } finally { await run.close(); await f.close(); }
  }, 15_000);

  it.each([
    { managed: false, prompt: "r5-exit", phase: "startup", exitCode: 3 },
    { managed: true, prompt: "r5-exit", phase: "startup", exitCode: 3 },
    { managed: false, prompt: "r5-turn-unknown-exit", phase: "streaming", exitCode: 52 },
    { managed: true, prompt: "r5-turn-unknown-exit", phase: "streaming", exitCode: 52 },
  ])("#1215 retains actual launch facts through ACP and recovery: $phase managed=$managed", async ({ managed, prompt, phase, exitCode }) => {
    const f = await fixture(10, logger, true, undefined, managed);
    const writes: string[] = [];
    const recovery = createRung1Recovery({
      policyFor: () => ({ version: 1, retryCount: 1, backoffMs: [1], retryableErrorKinds: ["unclassified"] }),
      classify: (_slot, error) => readErrorClassification(error)?.errorKind ?? "unclassified",
      write: (_slot, value) => { writes.push(value); return true; },
      publishSnapshot: () => {}, publishResult: () => {}, publishOutput: () => {},
    });
    try {
      const caught = await f.runtime.prompt(prompt, undefined, { recoveryScope: "ephemeral" }).catch(error => error);
      const turns = f.rows().filter(row => row.args?.includes("-p"));
      expect(turns).toHaveLength(1);
      expect(alive(turns[0]!.pid!)).toBe(false);
      const saved = JSON.parse(fs.readFileSync(path.join(f.root, "agy-sessions.json"), "utf8"));
      const bound = !!saved.sessions[f.runtime.getSessionInfo()!.sessionId].cascadeId;
      expect(bound).toBe(phase === "streaming");
      expect(readErrorClassification(caught)).toMatchObject({ agentId: "agy", errorKind: "unclassified", exitCode, signal: null });
      const launch = managed
        ? { mode: expect.stringMatching(/^(descriptor|immutable-path)$/), version: "agy fixture 1.1.28", sha256: "sha256" in f.ordinary ? f.ordinary.sha256 : undefined }
        : { mode: "ordinary-path", version: null, sha256: null };
      expect(caught.data).toMatchObject({ code: "exited_early", nativeExit: { phase, launch } });
      expect(caught.message).toContain(`phase=${phase}`);
      expect(caught.message).toContain(`version=${managed ? "agy fixture 1.1.28" : "unknown"}`);
      if (!managed) expect(caught.message).not.toContain("agy fixture 1.1.28");

      // Feed the real ACP failure into the bridge's existing continuation owner.
      recovery.arm(4, { submissionId: "fixture-submission", acpSessionId: "fixture-session", continuation: "continue" });
      recovery.observeInput(4, JSON.stringify({ id: 17, method: "session/prompt", params: {
        sessionId: "fixture-session", prompt: [{ type: "text", text: "fixture brief" }],
      } }) + "\n");
      const frame = (id: string | number) => JSON.stringify({ id, error: { code: caught.code, message: caught.message, data: caught.data } }) + "\n";
      const first = recovery.observeOutput(4, frame(17));
      let forwarded = first.forward;
      if (bound) {
        expect(forwarded).toBeNull();
        await vi.waitFor(() => expect(writes).toHaveLength(1));
        const retry = JSON.parse(writes[0]!);
        expect(retry.params).toEqual({ sessionId: "fixture-session", prompt: [{ type: "text", text: "continue" }] });
        forwarded = recovery.observeOutput(4, frame(retry.id)).forward;
      } else expect(writes).toEqual([]);
      expect(JSON.parse(forwarded!)).toMatchObject({ id: 17, error: { data: caught.data, message: caught.message } });
      const cached = JSON.parse(JSON.stringify(recovery.terminalResult(4)));
      expect(cached).toMatchObject({ status: "failed", errorKind: "unclassified", error: caught.message });
      expect(cached).not.toHaveProperty("nativeExit");
      expect(cached).not.toHaveProperty("data");
      const exposed = JSON.stringify({ caught, message: String(caught), events: f.events, forwarded, cached });
      for (const secret of ["synthetic-password", "synthetic-secret-token-491", "future AGY child failure", f.root, f.ordinary.executable]) {
        expect(exposed).not.toContain(secret);
      }
    } finally { recovery.drop(4); await f.close(); }
  }, 15_000);

  it.each([
    { prompt: "r5-replay-fresh", replay: undefined, floor: -1 },
    { prompt: "r5-replay-large", replay: { stored: 512 }, floor: 512 },
    { prompt: "r5-replay-db", replay: { stored: 1, database: 4 }, floor: 4 },
    { prompt: "r5-replay-db", replay: { stored: 9, database: 4 }, floor: 4 },
  ])("bounds ordinary $prompt transport at reconciled floor $floor without losing later live work", async ({ prompt, replay, floor }) => {
    const f = await fixture(10, logger, true, replay);
    try {
      await expect(f.runtime.prompt(prompt, undefined, { recoveryScope: "ephemeral" })).resolves.toMatchObject({ stopReason: "end_turn" });
      const subscriptions = f.rows().filter(row => row.scenario === "replay-subscription") as ReplayRow[];
      expect(subscriptions).toHaveLength(1);
      const subscription = subscriptions[0]!;
      expect(subscription.request).toEqual({ conversationId: expect.any(String), subscriberId: expect.any(String),
        initialStepsPageBounds: { startIndex: floor + 1 } });
      expect(subscription.validJson).toBe(true);
      expect(subscription.selectedIndices).toEqual([floor + 1]);
      expect(subscription.selectedBytes).toBeLessThan(64 * 1024 * 1024);
      if (prompt === "r5-replay-large") {
        expect(subscription.historicalCount).toBe(513);
        expect(subscription.unboundedBytes).toBeGreaterThan(64 * 1024 * 1024);
      }
      expect(f.events.flatMap(event => event.kind === "agent-text" ? [event.text] : [])).toEqual(["Replay ", "safe🧭", " Future."]);
      expect(f.events.flatMap(event => event.kind === "agent-thought" ? [event.text] : [])).toEqual(["Inspect ", "once🧭", " Future thought."]);
      expect(f.events.filter(event => event.kind === "usage-update")).toEqual([
        { kind: "usage-update", used: 101, size: 128000 }, { kind: "usage-update", used: 122, size: 128000 },
        { kind: "usage-update", used: 144, size: 128000 },
        { kind: "usage-update", used: 144, size: 4096 },
      ]);
      const toolId = `agy-step-${floor + 2}`;
      expect(f.events.filter(event => event.kind === "tool-start" || event.kind === "tool-update")).toEqual([
        expect.objectContaining({ kind: "tool-start", toolCallId: toolId }),
        expect.objectContaining({ kind: "tool-update", toolCallId: toolId, status: "in_progress" }),
        expect.objectContaining({ kind: "tool-update", toolCallId: toolId, status: "completed" }),
      ]);
      expect(f.rows().filter(row => row.scenario === "replay-fully-idle")).toHaveLength(1);
      expect(f.events.some(event => event.kind === "agy-stdout-fallback" || event.kind === "recovery")).toBe(false);
      const turns = f.rows().filter(row => row.prompt === prompt);
      expect(turns).toHaveLength(1);
      expect(turns[0]!.args).toContain("--dangerously-skip-permissions");
      expect(alive(turns[0]!.pid!)).toBe(false);
      const saved = JSON.parse(fs.readFileSync(path.join(f.root, "agy-sessions.json"), "utf8"));
      expect(saved.sessions[f.runtime.getSessionInfo()!.sessionId].maxStepIndex).toBe(Math.max(replay?.stored ?? -1, floor + 3));
    } finally { await f.close(); }
  }, 15_000);

  it("keeps the exact cap rejection for an eligible oversized current step", async () => {
    const f = await fixture(10, logger, true);
    try {
      const error = await f.runtime.prompt("r5-replay-eligible-overflow", undefined, { recoveryScope: "ephemeral" }).catch(error => error);
      const subscription = f.rows().find(row => row.scenario === "replay-subscription") as ReplayRow;
      expect(subscription.validJson).toBe(true);
      expect(subscription.selectedBytes).toBeGreaterThan(64 * 1024 * 1024);
      expect(error.data).toMatchObject({ code: "output_overflow", errorKind: "output_overflow", overflow: {
        limit: "StreamAgentStateUpdates frame", observedBytes: subscription.selectedBytes, limitBytes: 64 * 1024 * 1024,
      } });
      expect(error.message).toBe("Internal error: native AGY output_overflow: StreamAgentStateUpdates frame 64.0 MiB exceeds 64.0 MiB limit");
      expect(f.events.some(event => event.kind === "recovery" || event.kind === "agy-stdout-fallback")).toBe(false);
      expect(f.rows().filter(row => row.prompt === "r5-replay-eligible-overflow")).toHaveLength(1);
    } finally { await f.close(); }
  }, 15_000);

  it("carries the overflowing stream limit and byte counts through the real ACP prompt error", async () => {
    const f = await fixture(10, logger, true);
    try {
      const error = await f.runtime.prompt("r5-oversized-frame", undefined, { recoveryScope: "ephemeral" }).catch(error => error);
      expect(error.data).toMatchObject({ code: "output_overflow", errorKind: "output_overflow",
        overflow: { limit: "StreamAgentStateUpdates frame", observedBytes: 64 * 1024 * 1024 + 1, limitBytes: 64 * 1024 * 1024 } });
      expect(error.data).not.toHaveProperty("nativeExit");
      expect(error.message).toBe("Internal error: native AGY output_overflow: StreamAgentStateUpdates frame 64.0 MiB exceeds 64.0 MiB limit");
      expect(error.message.length).toBeLessThanOrEqual(120);
      expect(error.message).not.toContain(f.root);
      expect(error.message).not.toContain("synthetic-password");
      expect(f.events.filter(event => event.kind === "recovery")).toEqual([]);
      expect(f.rows().filter(row => row.args?.includes("-p"))).toHaveLength(1);
    } finally { await f.close(); }
  }, 15_000);

  it("reports an unbound cold-start failure without spawning a context-free continuation", async () => {
    const f = await fixture();
    try {
      const error = await f.runtime.prompt("r5-exit", undefined, { recoveryScope: "ephemeral" }).catch(error => error);
      const turns = f.rows().filter(row => row.args?.includes("-p"));
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ prompt: "r5-exit", resumedConversation: null });
      expect(error).toMatchObject({ data: {
        code: "exited_early",
        continuationUnavailable: "AGY never bound a native conversation for this prompt, so it can't be continued.",
      } });
      expect(error.message).toContain("native AGY exited_early");
      expect(error.message).toContain("AGY never bound a native conversation");
      expect(f.events.some(event => event.kind === "recovery")).toBe(false);
    } finally { await f.close(); }
  }, 15_000);

  it("continues a bound cascade in an isolated turn without replaying its brief", async () => {
    const f = await fixture();
    try {
      const before = fs.readFileSync(path.join(f.root, "agy-sessions.json"), "utf8");
      await expect(f.runtime.prompt("r5-turn-unknown-exit-once", undefined, { recoveryScope: "ephemeral" }))
        .resolves.toMatchObject({ stopReason: "end_turn" });
      const turns = f.rows().filter(row => row.args?.includes("-p"));
      expect(turns).toHaveLength(2);
      expect(turns[0]).toMatchObject({ prompt: "r5-turn-unknown-exit-once", resumedConversation: null });
      expect(turns[1]?.prompt).toMatch(/^continue\n/);
      expect(turns[1]?.prompt).not.toContain("r5-turn-unknown-exit-once");
      expect(turns[1]?.resumedConversation).toBe(turns[0]?.conversationId);
      const after = fs.readFileSync(path.join(f.root, "agy-sessions.json"), "utf8");
      expect(Object.keys(JSON.parse(after).sessions)).toEqual(Object.keys(JSON.parse(before).sessions));
      expect(f.events.flatMap(event => event.kind === "agent-text" ? [event.text] : []).join(""))
        .toContain("Second result.");
      expect(f.events.filter(event => event.kind === "recovery")).toHaveLength(1);
    } finally { await f.close(); }
  }, 15_000);

  it("#371 completes from stdout after an unauthenticated subscription and labels degradation", async () => {
    const f = await fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(f.runtime.prompt("r5-stream-auth")).resolves.toMatchObject({ stopReason: "end_turn" });
      const emitted = JSON.stringify(f.events);
      expect(emitted).toContain("STDOUT ONLY OK🧭");
      expect(emitted).toContain("streamed thoughts, tool updates and permission prompts are unavailable");
      expect(emitted).toContain("unauthenticated: missing CSRF token");
      expect(log).toHaveBeenCalledWith(expect.stringContaining("unauthenticated: missing CSRF token; using stdout fallback"));
      expect(f.rows().filter(row => row.prompt === "r5-stream-auth")).toHaveLength(1);
      expect(f.events.filter(event => event.kind === "agy-stdout-fallback"))
        .toEqual([{ kind: "agy-stdout-fallback", code: "unauthenticated" }]);
    } finally { log.mockRestore(); await f.close(); }
  }, 15_000);

  it("#371 keeps the fallback caveat separate from structured JSON", async () => {
    const f = await fixture();
    try {
      await expect(f.runtime.prompt("r5-stream-auth", undefined, { jsonSchema: { type: "object" } })).resolves.toMatchObject({ stopReason: "end_turn" });
      const text = f.events.flatMap(event => event.kind === "agent-text" ? [event.text] : []).join("");
      expect(JSON.parse(text)).toEqual({ answer: "OK" });
      expect(f.events.some(event => event.kind === "agent-thought" && event.text.includes("Using stdout only"))).toBe(true);
      expect(f.events.filter(event => event.kind === "agy-stdout-fallback"))
        .toEqual([{ kind: "agy-stdout-fallback", code: "unauthenticated" }]);
    } finally { await f.close(); }
  }, 15_000);

  it("#545 retains a version-incompatible subscription code, not a generic auth label", async () => {
    const f = await fixture();
    try {
      await expect(f.runtime.prompt("r5-stream-unimplemented")).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(f.events.filter(event => event.kind === "agy-stdout-fallback"))
        .toEqual([{ kind: "agy-stdout-fallback", code: "unimplemented" }]);
    } finally { await f.close(); }
  }, 15_000);

  it("#371 keeps a working stream authoritative without fallback", async () => {
    const f = await fixture();
    try {
      await expect(f.runtime.prompt("capability-turn-one")).resolves.toMatchObject({ stopReason: "end_turn" });
      const emitted = JSON.stringify(f.events);
      expect(f.events.some(event => event.kind === "agent-thought")).toBe(true);
      expect(emitted).not.toContain("DO NOT USE STDOUT");
      expect(emitted).not.toContain("Using stdout only");
      expect(f.events.some(event => event.kind === "agy-stdout-fallback")).toBe(false);
    } finally { await f.close(); }
  }, 15_000);

  it("labels a cumulative planner correction instead of appending from a stale snapshot (#262)", async () => {
    const f = await fixture();
    try {
      await expect(f.runtime.prompt("capability-correction")).resolves.toMatchObject({ stopReason: "end_turn" });
      const text = f.events.flatMap(event => event.kind === "agent-text" ? [event.text] : []).join("");
      const thought = f.events.flatMap(event => event.kind === "agent-thought" ? [event.text] : []).join("");
      expect(text).toBe("Choose red\n\n[AGY corrected the preceding message]\nChoose new!");
      expect(thought).toBe("Check red path\n\n[AGY corrected the preceding thought]\nCheck new path safely");
    } finally { await f.close(); }
  }, 15_000);

  it("posts a step's held tail before the next step (bracket that is not a link)", async () => {
    const f = await fixture();
    try {
      await expect(f.runtime.prompt("capability-held-bracket")).resolves.toMatchObject({ stopReason: "end_turn" });
      let order = "";
      for (const event of f.events) {
        if (event.kind === "agent-text") order += event.text;
        else if (event.kind === "tool-start") order += "<tool>";
      }
      expect(order).toBe("Read items[0] first. <tool>Then finished.");
    } finally { await f.close(); }
  }, 15_000);

  it("posts the held tail of a turn that times out", async () => {
    const f = await fixture(5, logger, true);
    try {
      await expect(f.runtime.prompt("capability-held-bracket-hang", undefined, { recoveryScope: "ephemeral" }))
        .rejects.toThrow("timeout");
      await f.runtime.idle();
      expect(f.events.flatMap(event => event.kind === "agent-text" ? [event.text] : []).join("")).toBe("Read items[0");
    } finally { await f.close(); }
  }, 20_000);

  it("keeps generated-image IO in the ACP application layer and reports it as a tool call (#262, #1213)", async () => {
    const f = await fixture();
    try {
      await expect(f.runtime.prompt("capability-generated-image")).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(f.events.filter((event) => event.kind === "agent-file")).toEqual([
        expect.objectContaining({
          kind: "agent-file",
          source: "message",
          filename: "generated.png",
          mimeType: "image/png",
          data: "iVBORw0KGgo=",
          base64: true,
        }),
      ]);
      // Counted as a tool, so a resume never takes this turn for one that did nothing.
      expect(f.events.filter((event) => event.kind === "tool-start" && event.title === "Generate image")).toHaveLength(1);
    } finally { await f.close(); }
  }, 15_000);

  // #1321 tests written from AGY 1.6.2's recorded step shape; not run yet.
  it("posts a subagent's picture for this turn once, and no other file it names (#1321)", async () => {
    const f = await fixture();
    try {
      await expect(f.runtime.prompt("capability-subagent-image")).resolves.toMatchObject({ stopReason: "end_turn" });
      const files = () => f.events.filter((event) => event.kind === "agent-file");
      expect(files()).toEqual([expect.objectContaining({ filename: "plain_red_square_1.jpg", mimeType: "image/jpeg" })]);
      // The system message is already a tool call, so a resume sees a turn that did something.
      expect(f.events.some((event) => event.kind === "tool-start" && event.title === "system message")).toBe(true);
      // The same steps seen again by a later turn belong to the earlier one.
      await f.runtime.prompt("capability-subagent-image");
      expect(files()).toHaveLength(1);
    } finally { await f.close(); }
  }, 15_000);

  it("posts the picture when the reply only names it in an embed that posts nothing (#1321)", async () => {
    const f = await fixture();
    try {
      await expect(f.runtime.prompt("capability-subagent-image-named")).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(f.events.filter((event) => event.kind === "agent-file"))
        .toEqual([expect.objectContaining({ filename: "plain_red_square_1.jpg" })]);
    } finally { await f.close(); }
  }, 15_000);

  it("leaves the picture to a reply that attaches one itself (#1321)", async () => {
    const f = await fixture();
    try {
      await expect(f.runtime.prompt("capability-subagent-image-attached")).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(f.events.filter((event) => event.kind === "agent-file")).toEqual([]);
      expect(JSON.stringify(f.events)).toContain("seam-attach");
    } finally { await f.close(); }
  }, 15_000);

  it("#371 preserves a mid-stream rejection cause and never duplicates partial output from stdout", async () => {
    const f = await fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(f.runtime.prompt("r5-stream-partial", undefined, { recoveryScope: "ephemeral" })).rejects.toThrow("unauthenticated: missing CSRF token");
      const emitted = JSON.stringify(f.events);
      expect(emitted).toContain("PARTIAL STREAM");
      expect(emitted).not.toContain("STDOUT ONLY");
      expect(f.events.some(event => event.kind === "agy-stdout-fallback")).toBe(false);
      expect(emitted).not.toContain("Using stdout only");
      expect(log).toHaveBeenCalledWith(expect.stringContaining("unauthenticated: missing CSRF token"));
    } finally { log.mockRestore(); await f.close(); }
  }, 15_000);

  it.each([["r5-stream-exit", "exited_early"], ["r5-stream-overflow", "output_overflow"], ["r5-stream-hang", "timeout"]])(
    "#371 fallback retains native bounds and the failure policy for %s", async (prompt, code) => {
      const f = await fixture(3, logger, true);
      try {
        await expect(f.runtime.prompt(prompt, undefined, { recoveryScope: "ephemeral" })).rejects.toThrow(code);
        expect(f.rows().filter(row => row.args?.includes("-p"))).toHaveLength(1);
        expect(f.events.filter(event => event.kind === "recovery")).toHaveLength(code === "output_overflow" ? 0 : 1);
      }
      finally { await f.close(); }
    }, 15_000,
  );

  it("#491 classifies a nested child auth exit after partial output without leaking its diagnostic", async () => {
    const records: unknown[][] = [];
    const captureLogger = {
      child() { return this; },
      trace: (...args: unknown[]) => records.push(args),
      debug: (...args: unknown[]) => records.push(args),
      info: (...args: unknown[]) => records.push(args),
      warn: (...args: unknown[]) => records.push(args),
      error: (...args: unknown[]) => records.push(args),
      fatal: (...args: unknown[]) => records.push(args),
    } as unknown as Logger;
    const f = await fixture(10, captureLogger);
    const consoleErrors: unknown[][] = [];
    const consoleSpy = vi.spyOn(console, "error").mockImplementation((...args) => { consoleErrors.push(args); });
    try {
      const caught = await f.runtime.prompt(
        "r5-turn-auth-exit",
        undefined,
        { recoveryScope: "ephemeral" },
      ).then(() => undefined, (error: unknown) => error);

      const text = f.events.flatMap((event) => event.kind === "agent-text" ? [event.text] : []).join("");
      expect(text).toContain("partial");
      expect(caught).toBeInstanceOf(Error);
      expect(readErrorClassification(caught)).toMatchObject({
        agentId: "agy",
        errorKind: "auth_required",
        exitCode: 41,
        signal: null,
      });
      expect(String(caught)).toContain("auth_required");
      expect(String(caught)).toContain("child exit code=41, signal=none");

      // This is the returned error, AgentRuntime log/event surface, and direct
      // console surface together. Deleting classify-before-discard either
      // loses auth_required or tempts raw stderr across one of these borders.
      const exposed = JSON.stringify({ caught, text: String(caught), events: f.events, records, consoleErrors });
      for (const secret of [
        "synthetic-secret-token-491",
        "Authorization: Bearer",
        f.root,
        f.ordinary.executable,
      ]) {
        expect(exposed).not.toContain(secret);
      }
    } finally {
      consoleSpy.mockRestore();
      await f.close();
    }
  }, 15_000);

  it("#491 reports an unknown nested child exit as unclassified, not adapter death", async () => {
    const f = await fixture();
    try {
      const caught = await f.runtime.prompt(
        "r5-turn-unknown-exit",
        undefined,
        { recoveryScope: "ephemeral" },
      ).then(() => undefined, (error: unknown) => error);
      expect(readErrorClassification(caught)).toMatchObject({
        agentId: "agy",
        errorKind: "unclassified",
        exitCode: 52,
        signal: null,
      });
      expect(String(caught)).toContain("unclassified");
      expect(String(caught)).toContain("child exit code=52, signal=none");
      expect(String(caught)).not.toContain("future AGY child failure");
    } finally { await f.close(); }
  }, 15_000);

  it("persists only the safe native failure through the real catalog service", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-r5-durable-"));
    const ordinary = createOrdinaryAgyFixture({
      source: path.join(fixtures, "fake-native-agy.mjs"), version: "agy fixture 1.1.28", cwd: root,
      environment: { SEAM_AGY_CAPABILITY_FIXTURE_DIR: fixtures, SEAM_AGY_R5_CATALOG_MODE: "fail" },
    });
    const profile = makeAgyProfile({ runtime: ordinary.runtime, defaultModel: "Fixture Native Model" });
    const store = new ModelCatalogStore(path.join(root, "catalog.db"));
    const binding = { agentId: "agy", location: "local" };
    const service = new ModelCatalogService({
      store, logger, bindings: () => [binding], fetch: () => profile.catalog.fetch(),
      scope: () => profile.catalog.scope(), refreshCron: "0 0 1 1 *",
    });
    try {
      const result = await service.refresh(binding);
      expect(result.ok).toBe(false);
      const persisted = store.getRefreshStatus("agy@local");
      expect(persisted?.error).toBe(result.error);
      expect(result.error).toContain("exited_early");
      expect(result.error).toContain("private diagnostic password=[redacted]");
      for (const exposed of [result.error, persisted?.error]) {
        expect(exposed).not.toContain("synthetic-password");
        expect(exposed).not.toContain(root);
        expect(exposed).not.toContain(ordinary.executable);
      }
    } finally { service.stop(); store.close(); ordinary.cleanup(); fs.rmSync(root, { recursive: true, force: true }); }
  }, 15_000);

  it("closes prompt-free stdin and preserves the redacted auth cause through the catalog consumer", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-auth-probe-"));
    const invocationLog = path.join(root, "invocations");
    const ordinary = createOrdinaryAgyFixture({
      source: path.join(fixtures, "fake-native-agy.mjs"), version: "agy fixture 1.1.28", cwd: root,
      environment: {
        SEAM_AGY_CAPABILITY_FIXTURE_DIR: fixtures,
        SEAM_AGY_CAPABILITY_INVOCATIONS: invocationLog,
        SEAM_AGY_R5_CATALOG_MODE: "auth-wait",
      },
    });
    const profile = makeAgyProfile({ runtime: ordinary.runtime, defaultModel: "Fixture Native Model" });
    const store = new ModelCatalogStore(path.join(root, "catalog.db"));
    const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const captureLogger = {
      info: () => {},
      warn: (fields: Record<string, unknown>, message: string) => warnings.push({ fields, message }),
    } as unknown as Logger;
    const binding = { agentId: "agy", location: "local" };
    const service = new ModelCatalogService({
      store, logger: captureLogger, bindings: () => [binding], fetch: () => profile.catalog.fetch(),
      scope: () => profile.catalog.scope(), refreshCron: "0 0 1 1 *",
    });
    const consoleErrors: unknown[][] = [];
    const consoleSpy = vi.spyOn(console, "error").mockImplementation((...args) => { consoleErrors.push(args); });
    try {
      const started = Date.now();
      const result = await service.refresh(binding);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(result).toMatchObject({ ok: false, result: "retained" });

      const warning = warnings.find((entry) => entry.message === "model catalog refresh failed; previous snapshot retained");
      expect(warning).toBeDefined();
      const caught = warning!.fields.err;
      expect(readErrorClassification(caught)).toMatchObject({
        agentId: "agy",
        errorKind: "auth_required",
      });

      const rows = fs.readFileSync(invocationLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row);
      const launch = rows.find((row) => row.scenario === "catalog" && row.args?.includes("models"));
      expect(launch?.pid).toBeTypeOf("number");
      expect(rows.some((row) => row.scenario === "catalog-stdin-end" && row.pid === launch?.pid)).toBe(true);
      expect(alive(launch!.pid!)).toBe(false);

      const persisted = store.getRefreshStatus("agy@local");
      expect(persisted?.error).toBe(result.error);
      // Check the cause on the card, durable row and logger, not only its kind.
      const caughtRecord = caught as Error & { code?: unknown; detail?: unknown; data?: unknown };
      const exposed = JSON.stringify({
        result: result.error,
        durable: persisted?.error,
        logged: {
          text: String(caughtRecord),
          code: caughtRecord.code,
          detail: caughtRecord.detail,
          data: caughtRecord.data,
        },
        consoleErrors,
      });
      expect(exposed).toContain("auth_required");
      expect(exposed).toContain("Verification required. Please complete verification in your browser to continue.");
      for (const secret of [
        "synthetic-secret-token-481",
        "Authorization: Bearer",
        root,
        ordinary.executable,
      ]) {
        expect(exposed).not.toContain(secret);
      }
    } finally {
      consoleSpy.mockRestore();
      service.stop();
      store.close();
      ordinary.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 5_000);
  it.each([
    ["r5-exit", "exited_early"],
    ["r5-stderr", "output_overflow"],
    ["r5-malformed", "protocol_error"],
    ["r5-oversized-frame", "output_overflow"],
    ["r5-no-ls", "timeout"],
  ])("bounds %s and keeps diagnostics out of the ACP consumer", async (prompt, code) => {
    const f = await fixture(prompt === "r5-no-ls" ? 2 : 10, logger, true);
    try {
      const start = Date.now();
      const error = await f.runtime.prompt(prompt, undefined, { recoveryScope: "ephemeral" }).then(() => "unexpected success", error => String(error));
      expect(error).toContain(code);
      expect(f.events.some(event => event.kind === "agy-stdout-fallback")).toBe(false);
      expect(Date.now() - start).toBeLessThan(5000);
      const row = f.rows().find(row => row.prompt === prompt)!;
      expect(row.pid).toBeTypeOf("number");
      expect(alive(row.pid!)).toBe(false);
      expect(error + JSON.stringify(f.events)).not.toContain("synthetic-password");
      expect(error + JSON.stringify(f.events)).not.toContain(row.home);
      await expect(f.runtime.prompt("capability-turn-one")).resolves.toMatchObject({ stopReason: "end_turn" });
    } finally { await f.close(); }
  }, 15_000);

  it("cancel awaits a TERM-resistant child; disposal preserves the saved conversation", async () => {
    const f = await fixture();
    try {
      const pending = f.runtime.prompt("r5-term");
      void pending.catch(() => {});
      await vi.waitFor(() => expect(f.events.some(event => event.kind === "agent-thought")).toBe(true), { timeout: 5000 });
      const row = f.rows().find(row => row.prompt === "r5-term")!;
      const start = Date.now();
      await f.runtime.cancel();
      await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(Date.now() - start).toBeLessThan(3500);
      expect(f.rows().some(row => row.signal === "SIGTERM")).toBe(true);
      expect(alive(row.pid!)).toBe(false);
      const saved = fs.readFileSync(path.join(f.root, "agy-sessions.json"), "utf8");
      expect(saved).toContain('"cascadeId": "11111111-1111-4111-8111-111111111111"');
      await f.runtime.dispose();
      await f.runtime.dispose();
      expect(fs.readFileSync(path.join(f.root, "agy-sessions.json"), "utf8")).toBe(saved);
      expect(fs.existsSync(row.home!)).toBe(false);
    } finally { await f.close(); }
  }, 15_000);

  it("the production factory keeps default MCP servers in a private HOME", async () => {
    const f = await fixture();
    try {
      await f.runtime.prompt("capability-turn-one");
      const row = f.rows().find(row => row.prompt === "capability-turn-one")!;
      // Launch flags describe what we pass to AGY; they do not prove OS
      // confinement. Removing the dead sandbox path must not remove active MCP
      // isolation or the existing permission posture (#391).
      expect(row.args).not.toContain("--sandbox");
      expect(row.args).toContain("--dangerously-skip-permissions");
      const dirs = row.args!.flatMap((arg, i) => arg === "--add-dir" ? [row.args![i + 1]] : []);
      expect(dirs).toEqual([f.root]);
      expect(row.mcpConfig).toEqual({
        mcpServers: {
          "must-not-inherit": {
            disabled: false,
            serverUrl: "http://127.0.0.1:9",
          },
        },
      });
      expect(fs.statSync(row.home!).mode & 0o777).toBe(0o700);
    } finally { await f.close(); }
  }, 15_000);

  it("#493 retains the HOME across a successful turn and removes it when the ACP session runtime ends", async () => {
    const f = await fixture();
    let home: string | undefined;
    try {
      await expect(f.runtime.prompt("capability-turn-one")).resolves.toMatchObject({ stopReason: "end_turn" });
      home = f.rows().find(row => row.prompt === "capability-turn-one")?.home;
      expect(home).toBeTypeOf("string");
      // A successful prompt is not the end of the ACP session: deleting here
      // would break the next turn's isolated MCP config and credential links.
      expect(fs.existsSync(home!)).toBe(true);

      await f.runtime.dispose();
      expect(fs.existsSync(home!)).toBe(false);
    } finally {
      await f.close();
    }
  }, 15_000);

  it("reaps TERM-resistant descendants before a subsequent prompt starts", async () => {
    const f = await fixture();
    try {
      const pending = f.runtime.prompt("r5-tree");
      void pending.catch(() => {});
      await vi.waitFor(() => expect(f.events.some(event => event.kind === "agent-thought")).toBe(true), { timeout: 5000 });
      const descendant = f.rows().find(row => row.scenario === "descendant")!;
      expect(alive(descendant.pid!)).toBe(true);
      await f.runtime.cancel();
      await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(alive(descendant.pid!)).toBe(false);
      await expect(f.runtime.prompt("capability-turn-one")).resolves.toMatchObject({ stopReason: "end_turn" });
    } finally { await f.close(); }
  }, 15_000);

  it("cancels during LS startup without waiting for the turn deadline", async () => {
    const f = await fixture();
    const pending = f.runtime.prompt("r5-no-ls");
    void pending.catch(() => {});
    try {
      await vi.waitFor(() => expect(f.rows().some(row => row.prompt === "r5-no-ls")).toBe(true), { timeout: 5000 });
      const row = f.rows().find(row => row.prompt === "r5-no-ls")!;
      const start = Date.now();
      await f.runtime.cancel();
      await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(Date.now() - start).toBeLessThan(3500);
      expect(alive(row.pid!)).toBe(false);
    } finally { await f.close(); }
  }, 15_000);

  it("reaps partial startup through the real ACP profile and removes turn files", async () => {
    const f = await fixture();
    const prepare = f.ordinary.runtime.prepare.bind(f.ordinary.runtime);
    let pid: number | undefined;
    let logFile: string | undefined;
    const spy = vi.spyOn(f.ordinary.runtime, "prepare").mockImplementation((args, cwd, options) => {
      const launch = prepare(args, cwd, options);
      logFile = args[args.indexOf("--log-file") + 1];
      return { close: launch.close, spawn: () => {
        const child = launch.spawn();
        pid = child.pid;
        Object.defineProperty(child, "stdout", { value: null });
        return child;
      } };
    });
    try {
      await expect(f.runtime.prompt("capability-turn-one")).rejects.toThrow("spawn_failed");
      expect(pid).toBeTypeOf("number");
      expect(alive(pid!)).toBe(false);
      expect(logFile).toBeTypeOf("string");
      expect(fs.existsSync(logFile!)).toBe(false);
    } finally { spy.mockRestore(); await f.close(); }
  }, 15_000);

  it("bounds structured stdout before retaining it as a result", async () => {
    const f = await fixture(10, logger, true);
    try {
      await expect(f.runtime.prompt("r5-stdout", undefined, { jsonSchema: { type: "object" }, recoveryScope: "ephemeral" })).rejects.toThrow("output_overflow");
      const row = f.rows().find(row => row.prompt === "r5-stdout")!;
      expect(alive(row.pid!)).toBe(false);
      expect(f.events.some(event => event.kind === "agent-text")).toBe(false);
      const schema = row.args![row.args!.indexOf("--json-schema") + 1]!;
      expect(fs.existsSync(schema)).toBe(false);
    } finally { await f.close(); }
  }, 15_000);

  it("cancellation during close still awaits the child and permits repeated disposal", async () => {
    const f = await fixture();
    const pending = f.runtime.prompt("r5-closing");
    void pending.catch(() => {});
    try {
      await vi.waitFor(() => expect(f.rows().some(row => row.signal === "SIGTERM" && row.scenario === "turn-one")).toBe(true), { timeout: 5000 });
      await f.runtime.cancel();
      await pending;
      const row = f.rows().find(row => row.prompt === "r5-closing")!;
      expect(alive(row.pid!)).toBe(false);
      await f.runtime.dispose();
      await f.runtime.dispose();
    } finally { await f.close(); }
  }, 15_000);

  it.each([false, true])("cleanup reliability: same-session continuation after transient inspection fault=%s", async fault => {
    const f = await fixture();
    const sessionId = f.runtime.getSessionInfo()!.sessionId;
    const terminate = processGroup.terminateProcessGroup;
    const inspections: Array<{ pid: number | undefined; injected: boolean; reaped?: boolean }> = [];
    const concurrent: Array<{ pid: number | undefined; shared: boolean; settled?: string; sameCause?: boolean; promise: Promise<void> }> = [];
    const injectedError = Object.assign(new Error("synthetic cleanup inspection failure"), { code: "ETIMEDOUT", syscall: "spawnSync /bin/ps" });
    const children: Parameters<typeof terminate>[0][] = [];
    const spawnChecks: Array<{ oldReaped: boolean; oldAlive: boolean }> = [];
    const nativeRows = () => f.rows().filter(row => row.prompt === "capability-turn-two" || row.prompt === "continue");
    let injected = false;
    const reap = vi.spyOn(processGroup, "terminateProcessGroup").mockImplementation(async (child, grace) => {
      const row = nativeRows().find(row => row.pid === child.pid);
      if (!row) return terminate(child, grace);
      children.push(child);
      const inspection = { pid: child.pid, injected: fault && !injected, reaped: undefined as boolean | undefined };
      inspections.push(inspection);
      await Promise.resolve();
      const owner = (close.mock.contexts as AgyTurnLifecycle[]).find(run => run.proc?.pid === child.pid)!;
      const first = owner.close(), second = owner.close();
      const peers = { pid: child.pid, shared: first === second, settled: undefined as string | undefined,
        sameCause: undefined as boolean | undefined, promise: first };
      concurrent.push(peers);
      void first.then(() => { peers.settled = "fulfilled"; }, error => {
        peers.settled = "rejected"; peers.sameCause = error === injectedError;
      });
      void second.catch(() => {});
      if (inspection.injected) {
        injected = true;
        throw injectedError;
      }
      inspection.reaped = await terminate(child, grace);
      return inspection.reaped;
    });
    const close = vi.spyOn(AgyTurnLifecycle.prototype, "close");
    const prepare = f.ordinary.runtime.prepare.bind(f.ordinary.runtime);
    const launch = vi.spyOn(f.ordinary.runtime, "prepare").mockImplementation((args, cwd, options) => {
      const prepared = prepare(args, cwd, options);
      return { close: prepared.close, spawn: () => {
        const old = nativeRows()[0];
        if (old) spawnChecks.push({ oldReaped: inspections.some(call => call.pid === old.pid && call.reaped === true), oldAlive: alive(old.pid!) });
        return prepared.spawn();
      } };
    });
    const request = (text: string) => f.runtime.request<{ stopReason: string }>("session/prompt", {
      sessionId, prompt: [{ type: "text", text }],
    }).then(value => ({ ok: true as const, value }), error => ({ ok: false as const,
      error: { message: String(error.message), code: error.code, data: error.data } }));
    try {
      const first = await request("capability-turn-two");
      const owner = (close.mock.contexts as AgyTurnLifecycle[]).find(run => run.proc?.pid === nativeRows()[0]!.pid)!;
      const cached = owner.close(), repeated = owner.close();
      const cachedResults = await Promise.allSettled([cached, repeated]);
      const before = { launches: nativeRows().length, cleanupCalls: inspections.length,
        closeCalls: close.mock.calls.length, oldAlive: alive(nativeRows()[0]!.pid!) };
      const second = await request("continue");
      const receipt = { fault, injectedFaultCount: inspections.filter(call => call.injected).length,
        injectedCause: fault ? { operation: "cleanup inspection", code: "ETIMEDOUT", syscall: "spawnSync /bin/ps" } : null,
        first, before, second, nativeLaunches: nativeRows().length, cleanupCalls: inspections.length,
        closeCalls: close.mock.calls.length,
        sameClosePromise: close.mock.results[before.closeCalls]?.value !== undefined
          && close.mock.results[0]!.value === close.mock.results[before.closeCalls]!.value,
        faultClearedBeforeContinuation: !fault || injected,
        oldAliveAfterContinuation: alive(nativeRows()[0]!.pid!),
        concurrent: concurrent.map(({ promise: _promise, ...call }) => call),
        firstFailurePreserved: !fault || concurrent[0]!.sameCause === true,
        nativeInputs: nativeRows().map(row => row.prompt),
        successfulCloseIdempotent: cached === repeated && cachedResults.every(result => result.status === "fulfilled"),
        newCleanupAfterFailure: !fault || (concurrent.length > 1 && concurrent[0]!.promise !== concurrent[1]!.promise),
        inspections, spawnChecks, sameAcp: f.runtime.getSessionInfo()!.sessionId === sessionId,
        resumedSameConversation: nativeRows()[1]?.resumedConversation === nativeRows()[0]?.conversationId };
      console.info("AGY_CLEANUP_RELIABILITY", JSON.stringify(receipt));
      expect(first).toMatchObject(fault
        ? { ok: false, error: { code: -32603, data: { code: "protocol_error", errorKind: "protocol_error" } } }
        : { ok: true, value: { stopReason: "end_turn" } });
      expect(before).toMatchObject({ launches: 1, cleanupCalls: fault ? 2 : 1 });
      expect(receipt.injectedFaultCount).toBe(fault ? 1 : 0);
      expect(concurrent.every(call => call.shared)).toBe(true);
      expect(receipt.successfulCloseIdempotent).toBe(true);
      expect(receipt.newCleanupAfterFailure).toBe(true);
      expect(receipt.firstFailurePreserved).toBe(true);
      expect(inspections.filter(call => call.pid === nativeRows()[0]!.pid)).toHaveLength(fault ? 2 : 1);
      expect(second).toMatchObject({ ok: true, value: { stopReason: "end_turn" } });
      expect(nativeRows()).toHaveLength(2);
      expect(receipt.nativeInputs).toEqual(["capability-turn-two", "continue"]);
      expect(receipt.sameAcp).toBe(true);
      expect(receipt.resumedSameConversation).toBe(true);
      expect(spawnChecks).toEqual([{ oldReaped: true, oldAlive: false }]);
    } finally {
      launch.mockRestore(); close.mockRestore(); reap.mockRestore();
      for (const child of children) {
        const reaped = await terminate(child, 1_000);
        console.info("AGY_CLEANUP_TEST_TEARDOWN", JSON.stringify({ reaped }));
      }
      await f.close();
    }
  }, 15_000);

  it("surfaces not_reaped and refuses replacement when group signalling fails", async () => {
    const f = await fixture();
    const pending = f.runtime.prompt("r5-term");
    void pending.catch(() => {});
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;
    const reap = vi.spyOn(processGroup, "terminateProcessGroup");
    const close = vi.spyOn(AgyTurnLifecycle.prototype, "close");
    try {
      await vi.waitFor(() => expect(f.events.some(event => event.kind === "agent-thought")).toBe(true), { timeout: 5000 });
      const row = f.rows().find(row => row.prompt === "r5-term")!;
      const realKill = process.kill.bind(process);
      killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === -row.pid! && signal !== 0) throw Object.assign(new Error("synthetic refusal"), { code: "EPERM" });
        return realKill(pid, signal);
      });
      await f.runtime.cancel();
      await expect(pending).rejects.toThrow("not_reaped");
      expect(alive(row.pid!)).toBe(true);
      await expect(f.runtime.prompt("capability-turn-one")).rejects.toThrow("not_reaped");
      expect(f.rows().some(row => row.prompt === "capability-turn-one")).toBe(false);
      const nativeLaunches = f.rows().filter(row => row.prompt === "r5-term" || row.prompt === "capability-turn-one").length;
      console.info("AGY_CLEANUP_PERMANENT_CONTROL", JSON.stringify({ nativeLaunches, cleanupCalls: reap.mock.calls.length,
        closeCalls: close.mock.calls.length, originalAlive: alive(row.pid!), replacementLaunched: false }));
      expect(nativeLaunches).toBe(1);
      expect(reap.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally { reap.mockRestore(); close.mockRestore(); killSpy?.mockRestore(); await f.close(); }
  }, 20_000);
});
