/** Quota uses the CLI-local /usage command, never an ordinary model turn. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentQuotaSources } from "./quota-source-fixture.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import {
  AGY_QUOTA_PROBE_TIMEOUT_MS,
  fetchAgyUserStatus,
  readErrorClassification,
} from "@seam/adapters";
import {
  AgentQuotaPoller,
  type AgentQuotaSource,
} from "../packages/core/src/core/quota/quota-poller.js";
import {
  QuotaRegistry,
  QUOTA_SOURCE_TIMEOUT_MS,
} from "../packages/core/src/core/quota/quota-registry.js";
import { mapAgyQuota } from "../packages/core/src/core/quota/agent-quota.js";
import type { AgentQuota } from "../packages/core/src/core/quota/agent-quota.js";
import type { AgentAdapter } from "@seam/adapters";
import type { Logger } from "../packages/core/src/lib/logger.js";
import { createOrdinaryAgyFixture } from "./helpers/agy-runtime-fixture.js";
import { quotaMcp } from "../packages/core/src/plugins/quota/mcp.js";
import type { PluginContext } from "../packages/core/src/plugins/types.js";

const silent = pino({ level: "silent" }) as unknown as Logger;
const fixtures = fileURLToPath(new URL("./fixtures/agy-native-capabilities/", import.meta.url));
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

interface Invocation { args?: string[]; prompt?: string; command?: string; conversationId?: string | null }

const commandData = {
  description: "Synthetic native-shape quota",
  groups: [
    { name: "Gemini Models", description: "Gemini pool", buckets: [
      { id: "gemini-weekly", name: "Weekly", description: "Weekly allowance", window: "weekly", remaining_fraction: 0,
        reset_time: "2026-12-08T00:00:00Z" },
      { id: "gemini-5h", name: "Five hours", window: "5h", remaining_fraction: 0.5,
        reset_time: "2026-12-01T05:00:00Z" },
    ] },
    { name: "Claude and GPT models", buckets: [
      { id: "other-weekly", name: "Weekly", window: "weekly", remaining_fraction: 1,
        reset_time: "2026-12-08T01:00:00Z" },
      { id: "other-5h", name: "Five hours", window: "5h", remaining_fraction: 0.25,
        reset_time: "2026-12-01T06:00:00Z" },
    ] },
  ],
};
const envelope = (data: unknown) => JSON.stringify({ status: "SUCCESS", conversation_id: "", num_turns: 0,
  response: "wrong human values: 99%", command: { name: "usage", data } });

function agyFixture(extraEnv: Record<string, string> = {}): {
  runtime: ReturnType<typeof createOrdinaryAgyFixture>["runtime"];
  invocations: () => Invocation[];
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-361-agy-"));
  const log = path.join(root, "invocations");
  const managed = createOrdinaryAgyFixture({
    source: path.join(fixtures, "fake-native-agy.mjs"),
    version: "agy fixture 1.1.28",
    cwd: root,
    environment: {
      SEAM_AGY_CAPABILITY_FIXTURE_DIR: fixtures,
      SEAM_AGY_CAPABILITY_INVOCATIONS: log,
      ...extraEnv,
    },
  });
  cleanups.push(() => {
    managed.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    runtime: managed.runtime,
    invocations: () =>
      fs.existsSync(log)
        ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
            .map((line) => JSON.parse(line) as Invocation)
        : [],
  };
}

/**
 * The production source, built by the production factory. An earlier draft
 * hand-rolled this and a mutation dropping the poller's signal wiring survived,
 * because the hand-rolled source did its own wiring.
 */
function agySource(runtime: Parameters<typeof fetchAgyUserStatus>[0]): AgentQuotaSource {
  const [source] = createAgentQuotaSources(
    [{ id: "agy", displayName: "Antigravity" } as AgentAdapter],
    { agyRuntime: runtime as never }
  );
  if (!source) throw new Error("createAgentQuotaSources did not build an agy source");
  return source;
}

function quota(agentId: string, displayName: string): AgentQuota {
  return {
    agentId, displayName, ok: true, plan: "fixture",
    rolling: { usedPercent: 1, resetsAt: 2, label: "rolling" },
    weekly: { usedPercent: 3, resetsAt: 4, label: "weekly" },
    credits: null, fetchedAt: 5,
  };
}

describe("CLI-local quota command", () => {
  it("reads fresh quota after the old models listener would have exited", async () => {
    const { runtime, invocations } = agyFixture({
      SEAM_AGY_MODELS_HOLD_MS: "700", SEAM_AGY_QUOTA_500S: "9999",
      SEAM_AGY_QUOTA_COMMAND_DELAY_MS: "1000", SEAM_AGY_QUOTA_COMMAND_OUTPUT: envelope(commandData),
    });
    const usage = await fetchAgyUserStatus(runtime);
    expect(usage).toMatchObject({ description: commandData.description, groups: [
      { displayName: "Gemini Models", description: "Gemini pool", buckets: [
        { bucketId: "gemini-weekly", displayName: "Weekly", description: "Weekly allowance", window: "weekly",
          remainingFraction: 0, resetTime: "2026-12-08T00:00:00Z" },
        { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-01T05:00:00Z" },
      ] },
      { displayName: "Claude and GPT models", buckets: [
        { bucketId: "other-weekly", remainingFraction: 1 }, { bucketId: "other-5h", remainingFraction: 0.25 },
      ] },
    ] });
    const mapped = mapAgyQuota({ agentId: "agy", displayName: "Antigravity" }, usage);
    expect(mapped).toMatchObject({ ok: true, weekly: { usedPercent: 100, resetsAt: Date.parse("2026-12-08T00:00:00Z") / 1000 },
      rolling: { usedPercent: 75, resetsAt: Date.parse("2026-12-01T06:00:00Z") / 1000 } });
    const launches = invocations().filter(row => row.args);
    expect(launches).toHaveLength(1);
    const args = launches[0]!.args!;
    expect(args).toEqual(["--disable-slash-commands=false", "--log-file", expect.any(String), "--output-format", "json", "--print", "/usage"]);
    expect(launches[0]).toMatchObject({ command: "usage", prompt: "", conversationId: null });
    expect(args).not.toContain("--model");
    expect(args).not.toContain("--conversation");
    expect(args).not.toContain("--csrf_token");
    expect(args).not.toContain("models");
  }, 30_000);

  it("preserves quota labels split across UTF-8 chunks", async () => {
    const data = { groups: [{ name: "Gemini modèles", buckets: [
      { name: "Quota hebdomadaire", window: "weekly", remaining_fraction: 0.5 },
    ] }] };
    const { runtime } = agyFixture({
      SEAM_AGY_QUOTA_COMMAND_OUTPUT: envelope(data),
      SEAM_AGY_QUOTA_SPLIT_UTF8: "1",
    });
    expect((await fetchAgyUserStatus(runtime)).groups[0]?.displayName).toBe("Gemini modèles");
  });

  it("keeps zero remaining distinct from a missing fraction", async () => {
    const data = { groups: [{ name: "Gemini Models", buckets: [
      { name: "Weekly", window: "weekly", remaining_fraction: 0 },
      { name: "Five hours", window: "5h" },
    ] }] };
    const { runtime } = agyFixture({ SEAM_AGY_QUOTA_COMMAND_OUTPUT: envelope(data) });
    const usage = await fetchAgyUserStatus(runtime);
    expect(usage.groups[0]!.buckets).toEqual([{ displayName: "Weekly", window: "weekly", remainingFraction: 0 }]);
    expect(mapAgyQuota({ agentId: "agy", displayName: "Antigravity" }, usage)).toMatchObject({
      weekly: { usedPercent: 100 }, rolling: { usedPercent: null },
    });
  });

  it.each([
    ["not JSON", "not JSON"],
    [JSON.stringify({ status: "ERROR", error: "quota backend HTTP 500: unavailable" }), "quota backend HTTP 500: unavailable"],
    [JSON.stringify({ status: "SUCCESS", response: "100% left" }), "usage command data missing"],
  ])("preserves an unusable command result as a failure: %s", async (output, message) => {
    const { runtime } = agyFixture({ SEAM_AGY_QUOTA_COMMAND_OUTPUT: output });
    await expect(fetchAgyUserStatus(runtime)).rejects.toThrow(message);
  });

  it("does not turn missing windows into a current healthy reading", async () => {
    const { runtime } = agyFixture({ SEAM_AGY_QUOTA_COMMAND_OUTPUT: envelope({ groups: [{ name: "Gemini Models", buckets: [] }] }) });
    const usage = await fetchAgyUserStatus(runtime);
    expect(mapAgyQuota({ agentId: "agy", displayName: "Antigravity" }, usage).ok).toBe(false);
  });

  it("caches successful readings within one runtime scope, without borrowing another", async () => {
    const a = agyFixture(), b = agyFixture({ SEAM_AGY_QUOTA_COMMAND_OUTPUT: envelope(commandData) });
    const first = await fetchAgyUserStatus(a.runtime);
    expect(await fetchAgyUserStatus(a.runtime)).toBe(first);
    expect(a.invocations().filter(row => row.args)).toHaveLength(1);
    expect((await fetchAgyUserStatus(b.runtime)).groups).toHaveLength(2);
    expect(b.invocations().filter(row => row.args)).toHaveLength(1);
  });

  it("preserves the CLI's real exit and backend diagnostic", async () => {
    const { runtime } = agyFixture({ SEAM_AGY_QUOTA_COMMAND_EXIT: "7" });
    const caught = await fetchAgyUserStatus(runtime).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toContain("code=7");
    expect(String(caught)).toContain("ECONNREFUSED");
    expect(readErrorClassification(caught)?.agentId).toBe("agy");
  });

  it("carries command failures into agent_quota and the existing refresh log", async () => {
    const { runtime } = agyFixture({ SEAM_AGY_QUOTA_COMMAND_EXIT: "7" });
    const registry = new QuotaRegistry(), logs: string[] = [];
    const logger = pino({}, { write: line => { logs.push(line); } }) as unknown as Logger;
    const poller = new AgentQuotaPoller({ logger, registry, sources: [agySource(runtime)] });
    await poller.refreshAll(true);
    const result = await quotaMcp(registry)[0]!.handle({ threadId: "quota-fixture", args: { agentId: "agy" } }, {} as PluginContext);
    const [reading] = JSON.parse(result.content[0]!.text);
    const failure = logs.map(line => JSON.parse(line)).find(row => row.msg === "agent quota refresh failed");
    expect(reading.ok).toBe(false);
    for (const message of [reading.error, failure?.error.message]) expect(message).toContain("ECONNREFUSED");
  });
});

describe("Quota command failure remains isolated", () => {
  it("reports a failed command honestly while other sources still report", async () => {
    // A failed quota command must not make a healthy source unavailable.
    const registry = new QuotaRegistry();

    // First, a healthy refresh so there is a last-known-good to preserve.
    const healthyAgy = agyFixture();
    const warm = new AgentQuotaPoller({
      logger: silent,
      registry,
      sources: [agySource(healthyAgy.runtime)],
      sourceTimeoutMs: 25_000,
      staleRetentionMs: 3_600_000,
    });
    const first = await warm.refreshAll(true);
    expect(first.sources[0]).toMatchObject({ agentId: "agy", outcome: "refreshed" });
    const lastKnownGood = registry.get("agy");
    expect(lastKnownGood?.ok).toBe(true);

    // Use a separate runtime scope because successful reads are cached for 60s.
    const missed = agyFixture({ SEAM_AGY_QUOTA_COMMAND_EXIT: "7" });
    let healthyCalls = 0;
    const otherAgent: AgentQuotaSource = {
      agentId: "claude",
      displayName: "Claude",
      eventDriven: false,
      fetch: async () => { healthyCalls++; return quota("claude", "Claude"); },
    };
    const cold = new AgentQuotaPoller({
      logger: silent,
      registry,
      sources: [agySource(missed.runtime), otherAgent],
      sourceTimeoutMs: 25_000,
      staleRetentionMs: 3_600_000,
    });
    const second = await cold.refreshAll(true);
    const byAgent = new Map(second.sources.map((row) => [row.agentId, row]));

    // agy refuses ONE reading — and does it by reporting, not by throwing out
    // of the poller. It is still a source, with a row that says it cannot tell.
    expect(byAgent.has("agy")).toBe(true);
    expect(byAgent.get("agy")?.quota.ok).toBe(false);
    expect(byAgent.get("agy")?.outcome).not.toBe("refreshed");

    // The registry still reports this agent, with the failed reading above.
    expect(registry.get("agy")?.agentId).toBe("agy");

    // The negative assertion: nothing else is collateral.
    expect(healthyCalls).toBe(1);
    expect(byAgent.get("claude")).toMatchObject({ outcome: "refreshed" });
    expect(registry.get("claude")?.ok).toBe(true);
  }, 60_000);

  it("bounds the probe under the poller's own per-source deadline", () => {
    // Arithmetic, not timing: #361's other half was that the old path's nested
    // bounds (30s + 15s + 10s, sequential) could outlive the 30s refusal meant
    // to contain it. No behavioural test sees that without burning 30 real
    // seconds, so the inequality is asserted directly.
    expect(AGY_QUOTA_PROBE_TIMEOUT_MS).toBeLessThan(QUOTA_SOURCE_TIMEOUT_MS);
  });

  it("does not spawn at all for a refresh that was already abandoned", async () => {
    const { runtime, invocations } = agyFixture();
    const controller = new AbortController();
    controller.abort(new Error("already abandoned"));
    await expect(fetchAgyUserStatus(runtime, controller.signal)).rejects.toThrow();
    expect(invocations()).toEqual([]);
  }, 20_000);

  it("stops the probe process when the refresh is aborted mid-flight", async () => {
    // #361's other half: the old nested bounds were 30s + 15s + 10s and could
    // outlive the poller's own 30s deadline. The signal now reaches the spawn.
    // The command must NEVER finish, or the probe finishes before the
    // deadline can fire and the child is torn down by ordinary cleanup — which
    // would make this test pass with or without the signal. An earlier draft
    // did exactly that and a mutation dropping the poller's wiring survived it.
    const { runtime, invocations } = agyFixture({
      SEAM_AGY_MODELS_HOLD_MS: "30000",
      SEAM_AGY_QUOTA_COMMAND_DELAY_MS: "30000",
      SEAM_AGY_QUOTA_500S: "9999",
    });
    const registry = new QuotaRegistry();
    const poller = new AgentQuotaPoller({
      logger: silent,
      registry,
      sources: [agySource(runtime)],
      sourceTimeoutMs: 400,
      staleRetentionMs: 0,
    });

    const realSetTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refresh = poller.refreshAll(true);
      const pid = await new Promise<number>((resolve, reject) => {
        const deadline = Date.now() + 8_000;
        const tick = (): void => {
          const row = invocations().find((entry) => (entry as { pid?: number }).pid);
          const value = (row as { pid?: number } | undefined)?.pid;
          if (value) return resolve(value);
          if (Date.now() >= deadline) return reject(new Error("fixture never recorded a pid"));
          realSetTimeout(tick, 25);
        };
        tick();
      });
      const alive = (value: number): boolean => {
        try { process.kill(value, 0); return true; } catch { return false; }
      };
      // Reach the real child before delivering the poller's unchanged deadline.
      await vi.advanceTimersByTimeAsync(399);
      expect(alive(pid)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);

      const result = await refresh;
      // The deadline really fired — otherwise the rest proves nothing.
      expect(result.sources[0]).toMatchObject({ agentId: "agy", outcome: "timed_out" });
      // The probe's own 15s deadline stays beyond the death assertion.
      await expect.poll(() => alive(pid), { timeout: 6_000, interval: 25 }).toBe(false);
    } finally {
      poller.stop();
      try {
        // A failing signal-wiring mutation must still release its real child.
        await vi.advanceTimersByTimeAsync(AGY_QUOTA_PROBE_TIMEOUT_MS);
        await poller.drain();
      } finally {
        vi.useRealTimers();
      }
    }
  }, 40_000);
});
