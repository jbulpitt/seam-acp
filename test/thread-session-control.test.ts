import { describe, expect, it, vi } from "vitest";
import type { AgentAdapter } from "@seam/adapters";
import {
  detectSessionReset,
  type SessionConfigChanges,
} from "../packages/core/src/core/config-mutation.js";
import {
  ThreadSessionControlService,
  type SessionControlRuntime,
  type ThreadSessionControlDeps,
} from "../packages/core/src/core/thread-session-control.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import type { SessionStore } from "../packages/core/src/core/session-store.js";
import type { ModelCatalogService } from "../packages/core/src/core/model-catalog/service.js";
import type { ThreadPreset } from "../packages/core/src/config.js";
import { pino } from "pino";
import type { SessionConfigState, SessionRecord } from "../packages/core/src/core/types.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { passthroughCases, passthroughCatalog } from "./catalog-passthrough-fixture.js";

function record(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "discord:target",
    platform: "discord",
    channelRef: "target",
    parentRef: "channel",
    agentId: "claude",
    acpSessionId: "session-old",
    repoPath: "/repo",
    configJson: JSON.stringify({ model: "claude-old", reasoningEffort: "low" }),
    createdUtc: "2026-09-01T00:00:00.000Z",
    updatedUtc: "2026-09-01T00:00:00.000Z",
    ...over,
  };
}

function profile(id: string, defaultModel: string, models: string[]): AgentAdapter {
  return {
    id,
    defaultModel,
    staticModels: models.map((modelId) => ({ modelId, name: modelId })),
    effort: id === "claude"
      ? { mechanism: "meta", levels: ["low", "high"] }
      : { mechanism: "configOption", configId: "reasoning_effort", levels: ["low", "high"] },
  } as AgentAdapter;
}

function makeRuntime(
  sessionId: string,
  models: string[],
  effortValues: string[]
): SessionControlRuntime & {
  modelCalls: string[];
  optionCalls: Array<[string, string | boolean]>;
} {
  const modelCalls: string[] = [];
  const optionCalls: Array<[string, string | boolean]> = [];
  return {
    modelCalls,
    optionCalls,
    getSessionInfo: () => ({
      sessionId,
      availableModels: models.map((modelId) => ({ modelId })),
    }),
    getConfigSelectValues: (id) => id === "reasoning_effort" ? effortValues : [],
    setModel: async (modelId) => { modelCalls.push(modelId); },
    setConfigOption: async (id, value) => { optionCalls.push([id, value]); },
  };
}

function harness(opts: {
  catalog?: ThreadSessionControlDeps["modelCatalog"];
  location?: string;
  target?: SessionRecord;
  efforts?: string[];
  profiles?: AgentAdapter[];
  failFreshStart?: boolean;
  restrictionError?: string;
} = {}) {
  const target = opts.target ?? record();
  const caller = record({ id: "discord:caller", channelRef: "caller", acpSessionId: "caller-acp" });
  const profiles = opts.profiles ?? [
    profile("claude", "claude-old", ["claude-old", "claude-new"]),
    profile("codex", "gpt-old", ["gpt-old", "gpt-new"]),
    profile("ollama-cloud", "qwen-old", ["qwen-old", "qwen-new"]),
  ];
  const byProfile = new Map(profiles.map((entry) => [entry.id, entry]));
  const records = new Map<string, SessionRecord>([[target.id, target], [caller.id, caller]]);
  const runtimes: SessionControlRuntime[] = [];
  const invalidated: string[] = [];
  const invalidationOptions: Array<{
    clearAcpSession?: boolean;
    clearStartFailure?: boolean;
    operatorIntent?: "replace-session";
  } | undefined> = [];
  const mutations: SessionConfigChanges[] = [];
  const overlays: Array<{
    agent?: string | null;
    model?: string | null;
    effort?: string | null;
    role?: string | null;
    disableThreadPrefix?: boolean | null;
  }> = [];
  const threadPresets = new Map<string, ThreadPreset>();
  const catalog = opts.catalog ?? fixtureModelCatalog(profiles);
  const identityCommitted = vi.fn(async () => { const live = records.get(target.id); if (live) records.set(target.id, { ...live, namePrefix: "managed " }); });
  let nextSession = 1;

  const deps: ThreadSessionControlDeps = {
    store: {
      get: (id) => records.get(id),
      readConfig: (value) => JSON.parse(value.configJson || "{}") as SessionConfigState,
      writeConfig: (value) => JSON.stringify(value),
      upsert: (value) => { records.set(value.id, value); },
      compareAndSwapAcpSession: (id, expected, next) => {
        const row = records.get(id);
        if (!row || row.acpSessionId !== expected) return false;
        records.set(id, { ...row, acpSessionId: next });
        return true;
      },
    },
    router: {
      describeConfig: (value, selection) => resolution.describeConfig(records.get(value.id) ?? value,
        { location: opts.location ?? "local", ...selection }),
      getProfile: (id) => byProfile.get(id),
      assertAgentAllowedForRecord: (_value, agentId) => {
        if (opts.restrictionError && agentId === "copilot") throw new Error(opts.restrictionError);
      },
      invalidate: async (id, invalidateOpts) => {
        invalidated.push(id);
        invalidationOptions.push(invalidateOpts);
      },
      getOrStartRuntime: async (value) => {
        const current = records.get(value.id) ?? value;
        if (opts.failFreshStart && !current.acpSessionId) {
          throw new Error("replacement unavailable");
        }
        const cfg = JSON.parse(current.configJson || "{}") as SessionConfigState;
        const sessionId = current.acpSessionId || `session-new-${nextSession++}`;
        if (!current.acpSessionId) records.set(current.id, { ...current, acpSessionId: sessionId });
        const selected = byProfile.get(current.agentId)!;
        const runtime = makeRuntime(
          sessionId,
          (selected as AgentAdapter & { staticModels?: Array<{ modelId: string }> }).staticModels
            ?.map((entry) => entry.modelId) ?? [],
          opts.efforts ?? ["low", "high"]
        );
        // Keep the fake's effective model represented in persistence like the
        // real router; the runtime itself records live set calls separately.
        void cfg;
        runtimes.push(runtime);
        return runtime;
      },
    },
    mutation: {
      readThreadPresetEntry: threadId => {
        const entry = threadPresets.get(threadId);
        return entry === undefined ? undefined : structuredClone(entry);
      },
      restoreThreadPresetEntry: (threadId, previous) => {
        if (previous === undefined) threadPresets.delete(threadId);
        else threadPresets.set(threadId, structuredClone(previous) as ThreadPreset);
        return { ok: true };
      },
      applyThreadOverlay: ({ threadId, changes }) => {
        overlays.push(changes);
        const entry = { ...threadPresets.get(threadId) } as Record<string, unknown>;
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) delete entry[key];
          else entry[key] = key === "fastMode" ? value : { value };
        }
        threadPresets.set(threadId, entry as ThreadPreset);
        return { ok: true, message: "updated", auditId: "audit-overlay-1" };
      },
      applySessionConfig: (value, changes) => {
        mutations.push(changes);
        const current = records.get(value.id) ?? value;
        const cfg = JSON.parse(current.configJson || "{}") as SessionConfigState;
        if (changes.model !== undefined) {
          if (changes.model === null) delete cfg.model;
          else cfg.model = changes.model;
        }
        if (changes.effort !== undefined) {
          if (changes.effort === null) delete cfg.reasoningEffort;
          else cfg.reasoningEffort = changes.effort;
        }
        if (changes.role !== undefined) {
          if (changes.role === null) delete cfg.role;
          else cfg.role = changes.role;
        }
        records.set(value.id, {
          ...current,
          ...(changes.agent ? { agentId: changes.agent } : {}),
          configJson: JSON.stringify(cfg),
        });
        return {
          ok: true,
          result: {
            ok: true,
            message: "updated",
            auditId: "audit-1",
            fields: [],
            warnings: [],
          },
        };
      },
    },
    modelCatalog: catalog,
    identityCommitted,
  };
  const resolution = new SessionRouter({
    logger: pino({ level: "silent" }), store: deps.store as SessionStore, profiles,
    modelCatalog: catalog as ModelCatalogService, defaultAgentId: "claude",
    defaultModel: "claude-old", defaultCwd: "/repo", threadPresets,
  });
  const controlRouter = Object.assign(deps.router, {
    getRuntime: resolution.getRuntime.bind(resolution),
    transitionWhenIdle: resolution.transitionWhenIdle.bind(resolution),
    queueRuntimeTransition: resolution.queueRuntimeTransition.bind(resolution),
    applySavedRuntimeSelection: resolution.applySavedRuntimeSelection.bind(resolution),
    hasPendingRuntimeTransition: resolution.hasPendingRuntimeTransition.bind(resolution),
    applyPendingRuntimeTransition: resolution.applyPendingRuntimeTransition.bind(resolution),
    holdRuntimeTransition: resolution.holdRuntimeTransition.bind(resolution),
    planRuntimeSpawn: resolution.planRuntimeSpawn.bind(resolution),
    bindRecordLocation: resolution.bindRecordLocation.bind(resolution),
  });

  return {
    deps: { ...deps, router: controlRouter },
    caller,
    target,
    records,
    runtimes,
    invalidated,
    invalidationOptions,
    mutations,
    overlays,
    threadPresets,
    identityCommitted,
    service: new ThreadSessionControlService({ ...deps, router: controlRouter }),
  };
}

describe("#366 existing claude@macos-a thread configuration", () => {
  it("agent-only switch to a cold binding uses provider default", async () => {
    const cache = await passthroughCatalog(false);
    try {
      const h = harness({ catalog: cache.catalog, location: "macos-a",
        target: record({ agentId: "codex", configJson: JSON.stringify({ model: "gpt-old" }) }) });
      expect(await h.service.configure(h.caller, h.target, { agent: "claude" })).toMatchObject({
        ok: true, verification: "unverified", applied: { agent: "claude", model: "default" },
      });
    } finally { cache.close(); }
  });
  it.each(passthroughCases)("$name", async fixture => {
    const cache = await passthroughCatalog(fixture.warm);
    try {
      if (!fixture.warm) expect(cache.generationRows()).toBe(0);
      const h = harness({ catalog: cache.catalog, location: "macos-a" });
      const result = await h.service.configure(h.caller, h.target, { model: fixture.typed });
      expect(result.ok).toBe(fixture.allowed);
      if (!result.ok) {
        expect(result.error).toContain("unavailable");
        expect(h.mutations).toHaveLength(0);
        expect(h.runtimes).toHaveLength(0);
        return;
      }
      const expected = fixture.name === "available-alias" ? "known" : fixture.typed;
      expect(result.verification).toBe(fixture.name === "available-alias" ? "binding" : "unverified");
      expect(result.applied.model).toBe(expected);
      expect(JSON.parse(h.records.get(h.target.id)!.configJson).model).toBe(expected);
      expect(h.overlays.at(-1)?.model).toBe(expected);
    } finally { cache.close(); }
  });
});

describe("detectSessionReset", () => {
  it.each([
    ["claude", "codex", false, undefined, true, "agent-switch"],
    ["claude", "claude", true, "reload", false, undefined],
    ["copilot", "copilot", true, "live", false, undefined],
    ["codex", "codex", true, "freshSession", true, "model-switch"],
    ["ollama-cloud", "ollama-cloud", true, "freshSession", true, "model-switch"],
    ["codex", "codex", false, "freshSession", false, undefined],
  ])(
    "%s -> %s (modelChanged=%s) resets=%s",
    (previousAgentId, nextAgentId, modelChanged, modelApplicationMode, expected, reason) => {
      expect(detectSessionReset({
        previousAgentId,
        nextAgentId,
        modelChanged,
        modelApplicationMode: modelApplicationMode as "live" | "reload" | "freshSession" | undefined,
      })).toEqual({
        sessionReset: expected,
        ...(reason ? { resetReason: reason } : {}),
      });
    }
  );
});

describe("ThreadSessionControlService", () => {
  it("refuses configure_thread before it persists an agent barred from the target channel (#308)", async () => {
    const h = harness({
      profiles: [
        profile("claude", "claude-old", ["claude-old", "claude-new"]),
        profile("copilot", "gpt", ["gpt"]),
      ],
      restrictionError:
        'Refused: agent "copilot" cannot run in channel "channel". Rule: "copilot" is allowed only in channel(s): allowed.',
    });
    const result = await h.service.configure(h.caller, h.target, { agent: "copilot" });
    expect(result).toEqual({
      ok: false,
      error:
        'Refused: agent "copilot" cannot run in channel "channel". Rule: "copilot" is allowed only in channel(s): allowed.',
    });
    // This is deliberately before the mutation: deleting the configure guard
    // makes this production path persist/restart a restricted agent.
    expect(h.mutations).toEqual([]);
    expect(h.overlays).toEqual([]);
  });

  it("changes a Claude model and reloads the runtime so meta effort takes effect", async () => {
    const h = harness();
    const result = await h.service.configure(h.caller, h.target, {
      model: "claude-new",
      effort: "high",
    });

    expect(result).toMatchObject({
      ok: true,
      applied: { agent: "claude", model: "claude-new", effort: "high" },
      sessionReset: false,
      runtimeReloaded: true,
    });
    expect(h.invalidated).toEqual([h.target.id]);
    expect(h.invalidationOptions).toEqual([{ clearAcpSession: false }]);
    expect(h.runtimes[0]!.modelCalls).toEqual([]);
    expect(h.runtimes[0]!.optionCalls).toEqual([]);
    expect(h.overlays).toEqual([{ model: "claude-new", effort: "high" }]);
  });

  it("forges a fresh Codex session on model change", async () => {
    const h = harness({
      target: record({
        agentId: "codex",
        configJson: JSON.stringify({ model: "gpt-old", reasoningEffort: "low" }),
      }),
    });
    const result = await h.service.configure(h.caller, h.target, { model: "gpt-new" });

    expect(result).toMatchObject({
      ok: true,
      applied: { model: "gpt-new", effort: "default" },
      sessionReset: true,
      resetReason: "model-switch",
      newSessionId: "session-new-1",
      runtimeReloaded: false,
    });
    expect(h.invalidated).toEqual([h.target.id]);
    expect(h.overlays).toEqual([{ model: "gpt-new", effort: "default" }]);
  });

  it("fails closed instead of claiming an unsupported effort was applied", async () => {
    const h = harness({ efforts: ["low"] });
    const result = await h.service.configure(h.caller, h.target, { effort: "ultra" });

    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.error).toContain("not supported");
    expect(h.runtimes).toEqual([]);
    expect(h.overlays).toEqual([]);
  });

  it("refuses runtime/catalog drift when live config options contradict the catalog", async () => {
    const h = harness({
      target: record({
        agentId: "codex",
        configJson: JSON.stringify({ model: "gpt-old", reasoningEffort: "low" }),
      }),
      efforts: ["low"],
    });
    const result = await h.service.configure(h.caller, h.target, { effort: "high" });
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.error).toContain("Runtime/catalog drift");
    expect(h.runtimes[0]?.optionCalls).toEqual([]);
  });

  it("agent switches always reset and default the model to the new profile", async () => {
    const h = harness();
    const result = await h.service.configure(h.caller, h.target, { agent: "codex" });

    expect(result).toMatchObject({
      ok: true,
      applied: { agent: "codex", model: "gpt-old", effort: "default" },
      sessionReset: true,
      resetReason: "agent-switch",
      newSessionId: "session-new-1",
      runtimeReloaded: false,
    });
    // Removing the intent tag makes agent switches strand the outgoing session's work.
    expect(h.invalidationOptions).toEqual([{ operatorIntent: "replace-session" }]);
    expect(h.overlays[0]).toEqual({ agent: "codex", model: null, effort: null });
    expect(JSON.parse(h.records.get(h.target.id)!.configJson)).not.toHaveProperty("model");
    expect(JSON.parse(h.records.get(h.target.id)!.configJson)).not.toHaveProperty("reasoningEffort");
  });

  it("returns an exact no-change identity without touching the runtime", async () => {
    const h = harness();
    const result = await h.service.configure(h.caller, h.target, {
      agent: "claude",
      model: "claude-old",
      effort: "low",
    });

    expect(result).toEqual({
      ok: true,
      verification: "binding",
      applied: {
        agent: "claude",
        model: "claude-old",
        effort: "low",
        role: "auto",
        disableThreadPrefix: false,
        fastMode: false,
      },
      changes: {
        agent: { before: "claude", after: "claude", changed: false },
        model: { before: "claude-old", after: "claude-old", changed: false },
        effort: { before: "low", after: "low", changed: false },
        role: { before: "auto", after: "auto", changed: false },
        disableThreadPrefix: { before: "enabled", after: "enabled", changed: false },
        fastMode: { before: "off", after: "off", changed: false },
      },
      sessionReset: false,
      runtimeReloaded: false,
      threadIdentityUpdated: true,
      warnings: [],
    });
    expect(h.invalidated).toEqual([]);
    expect(h.runtimes).toEqual([]);
    expect(h.overlays).toEqual([]);
    expect(h.identityCommitted).toHaveBeenCalledOnce();
  });

  it("changes role without starting or resetting the runtime and invokes naming once", async () => {
    const h = harness();
    const result = await h.service.configure(h.caller, h.target, { role: "analyst" });

    expect(result).toMatchObject({
      ok: true,
      applied: { agent: "claude", model: "claude-old", effort: "low", role: "analyst" },
      changes: { role: { before: "auto", after: "analyst", changed: true } },
      sessionReset: false,
      runtimeReloaded: false,
    });
    expect(h.overlays).toEqual([{ role: "analyst" }]);
    expect(h.runtimes).toEqual([]);
    expect(h.identityCommitted).toHaveBeenCalledOnce();
  });

  it("toggles the naming opt-out without touching sibling runtime state", async () => {
    const h = harness();
    const result = await h.service.configure(h.caller, h.target, {
      disableThreadPrefix: true,
    });

    expect(result).toMatchObject({
      ok: true,
      applied: { disableThreadPrefix: true },
      changes: {
        disableThreadPrefix: { before: "enabled", after: "disabled", changed: true },
      },
      sessionReset: false,
      runtimeReloaded: false,
    });
    expect(h.overlays).toEqual([{ disableThreadPrefix: true }]);
    expect(h.runtimes).toEqual([]);
    expect(h.identityCommitted).toHaveBeenCalledOnce();
  });

  it("reset forges a new session while preserving effective agent and model", async () => {
    const h = harness();
    const result = await h.service.reset(h.target);

    expect(result).toEqual({
      ok: true,
      sessionReset: true,
      newSessionId: "session-new-1",
      agent: "claude",
      model: "claude-old",
    });
    expect(h.invalidated).toEqual([h.target.id]);
    // Removing the intent tag leaves old-session dispatches eligible for boot warnings forever.
    expect(h.invalidationOptions).toEqual([{ operatorIntent: "replace-session" }]);
    expect(h.mutations).toEqual([]);
    expect(h.identityCommitted).toHaveBeenCalledOnce();
  });

  it("prepares and activates a self migration as a fresh session", async () => {
    const h = harness();
    const prepared = await h.service.prepareSelfMigration(h.target, {
      agent: "codex",
      model: "gpt-new",
      effort: "high",
      manifest: "Continue from the completed parser and run the remaining tests.",
    });

    expect(prepared).toEqual({
      ok: true,
      migration: {
        agent: "codex",
        model: "gpt-new",
        effort: "high",
        previousAgent: "claude",
        previousModel: "claude-old",
        previousSessionId: "session-old",
      },
    });
    if (!prepared.ok) throw new Error(prepared.error);

    const executed = await h.service.executeSelfMigration(h.target, prepared.migration);
    expect(executed).toMatchObject({
      ok: true,
      agent: "codex",
      model: "gpt-new",
      effort: "high",
      newSessionId: "session-new-1",
      record: {
        agentId: "codex",
        acpSessionId: "session-new-1",
      },
    });
    expect(h.invalidated).toEqual([h.target.id]);
    expect(h.overlays).toEqual([
      { agent: "codex", model: "gpt-new", effort: "high" },
    ]);
    expect(JSON.parse(h.records.get(h.target.id)!.configJson)).toMatchObject({ model: "gpt-new", reasoningEffort: "high" });
    expect(h.runtimes[0]!.optionCalls).toEqual([]);
    expect(h.identityCommitted).toHaveBeenCalledOnce();
  });

  it.each([false, true])("stages an unlisted migration without requiring a catalog (warm=%s)", async warm => {
    const cache = await passthroughCatalog(warm);
    try {
      const h = harness({ catalog: cache.catalog, location: "macos-a" });
      const prepared = await h.service.prepareSelfMigration(h.target, {
        model: "My-Typed-Model", manifest: "Continue on the typed provider model.",
      });
      expect(prepared).toMatchObject({ ok: true, migration: { agent: "claude", model: "My-Typed-Model" } });
      if (!prepared.ok) throw new Error(prepared.error);
      expect(prepared.warnings).toEqual([expect.stringContaining("the provider will validate the typed id")]);
      expect(prepared.migration.effort).toBeUndefined();
      expect(h.mutations).toEqual([]);
      expect(h.invalidated).toEqual([]);
      expect(await h.service.executeSelfMigration(h.target, prepared.migration)).toMatchObject({
        ok: true, model: "My-Typed-Model", effort: "auto", newSessionId: "session-new-1",
      });
    } finally { cache.close(); }
  });

  it("always forges a fresh session for migrate_self, including a Claude model switch", async () => {
    const h = harness();
    const prepared = await h.service.prepareSelfMigration(h.target, {
      model: "claude-new",
      manifest: "Continue on the replacement model.",
    });
    if (!prepared.ok) throw new Error(prepared.error);

    const result = await h.service.executeSelfMigration(h.target, prepared.migration);

    expect(result).toMatchObject({
      ok: true,
      agent: "claude",
      model: "claude-new",
      newSessionId: "session-new-1",
    });
    expect(h.invalidated).toEqual([h.target.id]);
    expect(h.records.get(h.target.id)?.acpSessionId).toBe("session-new-1");
  });

  it("restores the prior agent, model, and ACP session when replacement start fails", async () => {
    const h = harness({ failFreshStart: true });
    const prepared = await h.service.prepareSelfMigration(h.target, {
      agent: "codex",
      model: "gpt-new",
      manifest: "Continue safely.",
    });
    if (!prepared.ok) throw new Error(prepared.error);

    const result = await h.service.executeSelfMigration(h.target, prepared.migration);

    expect(result).toEqual({ ok: false, error: "replacement unavailable", cause: expect.any(Error) });
    // Publishing the restored identity saves its thread prefix again.
    expect(h.records.get(h.target.id)).toEqual({ ...h.target, namePrefix: "managed " });
    expect(h.threadPresets.has(h.target.channelRef)).toBe(false);
    expect(h.invalidated).toEqual([h.target.id, h.target.id]);
    expect(h.invalidationOptions[1]).toEqual({ clearStartFailure: true });
  });

  it("rejects no-op and stale self migrations before changing state", async () => {
    const h = harness();
    await expect(h.service.prepareSelfMigration(h.target, {
      model: "claude-old",
      manifest: "Continue.",
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("already matches") });

    const prepared = await h.service.prepareSelfMigration(h.target, {
      model: "claude-new",
      manifest: "Continue.",
    });
    if (!prepared.ok) throw new Error(prepared.error);
    h.records.set(h.target.id, { ...h.target, acpSessionId: "newer-session" });
    await expect(h.service.executeSelfMigration(h.target, prepared.migration)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("changed after migration was staged"),
    });
    expect(h.mutations).toEqual([]);
    expect(h.invalidated).toEqual([]);
  });
});

describe("a change the agent does not take (#1490)", () => {
  const copilot = { ...profile("copilot", "qwen-old", ["qwen-old", "qwen-new"]),
    effort: { mechanism: "configOption", configId: "reasoning_effort", levels: ["low", "high"] },
    fastMode: { configId: "fast-mode", onValue: "on", offValue: "off", applicationMode: "live" } } as AgentAdapter;
  const refused = async () => { throw new Error("not taken"); };
  const refusesOn = async (on: boolean) => { if (on) throw new Error("not taken"); };
  async function thread(patch: Record<string, unknown>, efforts?: string[]) {
    const h = harness({ profiles: [copilot], ...(efforts ? { efforts } : {}), target: record({ agentId: "copilot",
      configJson: JSON.stringify({ model: "qwen-old", reasoningEffort: "low" }) }) });
    const start = h.deps.router.getOrStartRuntime;
    h.deps.router.getOrStartRuntime = async value =>
      Object.assign(await start(value), { getConfigCurrentValue: () => "low", ...patch });
    const saved = () => ({ ...JSON.parse(h.records.get(h.target.id)!.configJson),
      fast: h.threadPresets.get("target")?.fastMode ?? false });
    return { ...h, saved };
  }
  const before = { model: "qwen-old", reasoningEffort: "low", fast: false };
  const outcome = (h: Awaited<ReturnType<typeof thread>>, change: Parameters<typeof h.service.configure>[2]) =>
    h.service.configure(h.caller, h.target, change).then(
      result => result.ok ? "ok" : result.error, (error: Error) => error.message);

  it.each([
    ["effort", { setConfigOption: refused }, { effort: "high" }],
    ["model and effort", { setModel: refused }, { model: "qwen-new", effort: "high" }],
    ["effort and Fast", { setFastMode: refusesOn }, { effort: "high", fastMode: true }],
  ])("puts the refused %s back", async (_what, patch, change) => {
    const h = await thread(patch);
    expect(await outcome(h, change)).toContain("not taken");
    expect(h.saved()).toEqual(before);
    expect(h.records.get(h.target.id)!.acpSessionId).toBe("session-old");
  });

  it("sends an effort to a re-attached agent that has listed no options", async () => {
    const setConfigOption = vi.fn(async () => {});
    const h = await thread({ setConfigOption }, []);
    expect(await outcome(h, { effort: "high" })).toBe("ok");
    expect(setConfigOption).toHaveBeenCalledWith("reasoning_effort", "high");
    expect(h.saved()).toEqual({ ...before, reasoningEffort: "high" });
  });

  it("puts an effort the live session does not offer back", async () => {
    const h = await thread({}, ["low"]);
    expect(await outcome(h, { effort: "high" })).toContain("is not advertised");
    expect(h.saved()).toEqual(before);
  });

  it("puts a change that replaces the conversation back, even during shutdown", async () => {
    const h = harness({ failFreshStart: true,
      target: record({ agentId: "codex", configJson: JSON.stringify({ model: "gpt-old", reasoningEffort: "low" }) }) });
    Object.assign(h.deps.router, { detaching: true });
    await expect(h.service.configure(h.caller, h.target, { model: "gpt-new" })).rejects.toThrow("replacement unavailable");
    expect(JSON.parse(h.records.get(h.target.id)!.configJson).model).toBe("gpt-old");
    expect(h.records.get(h.target.id)!.acpSessionId).toBe("session-old");
  });

  // Starting the agent for the change puts it on the saved effort before anything is refused.
  it.each([
    ["Fast", { setFastMode: refusesOn }, { effort: "high", fastMode: true }],
    ["model", { setModel: refused }, { model: "qwen-new", effort: "high" }],
  ])("keeps an effort the agent is already on when %s is refused", async (_what, patch, change) => {
    const h = await thread({ ...patch, getConfigCurrentValue: () => "high" });
    expect(await outcome(h, change)).toContain("not taken");
    expect(h.saved()).toEqual({ ...before, reasoningEffort: "high" });
  });
});
