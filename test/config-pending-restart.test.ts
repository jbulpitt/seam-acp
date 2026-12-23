import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { pino } from "pino";
import { afterAll, expect, it, vi } from "vitest";
import type { AgentAdapter, RemoteRecoveryResult } from "@seam/adapters";
import { PresetsFileSchema, type Config, type ThreadPreset } from "../packages/core/src/config.js";
import { ConfigMutationService } from "../packages/core/src/core/config-mutation.js";
import { createConfigFacades } from "../packages/core/src/core/config-apply-plan.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { snapshotFromDescribe } from "../packages/core/src/platforms/discord/config-editor.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

const executables = await prepareSessionExecutables();
afterAll(() => executables.close());
const logger = pino({ level: "silent" });
const actor = { id: "fixture-user", name: "Fixture" };
const changes = ["fresh-model", "reload-model", "live-model", "meta-effort", "live-effort"] as const;

it.each(changes.flatMap(change => [true, false].map(busyAtAttach => ({ change, busyAtAttach }))))(
  "cold controller applies $change after retained reply (busy at attach=$busyAtAttach)", async ({ change, busyAtAttach }) => {
    const h = await savedSessionHost({ ...executables, promptGate: true, threadRef: "111111111111111111" });
    const profile = { id: "codex", defaultModel: "old",
      staticModels: ["old", "new"].map(modelId => ({ modelId, name: modelId })),
      effort: { mechanism: change.startsWith("live") ? "configOption" : "meta", configId: "effort", levels: ["low", "high"] },
      spawn() { throw new Error("only the owned bridge fixture may spawn"); },
    } as unknown as AgentAdapter;
    const catalog = fixtureModelCatalog([profile]);
    const model = catalog.model.bind(catalog);
    const applicationMode = change === "live-model" ? "live" : change === "reload-model" ? "reload" : "freshSession";
    vi.spyOn(catalog, "model").mockImplementation((binding, id) => {
      const row = model(binding, id);
      return row ? { ...row, applicationMode } : null;
    });
    const threadPresets = new Map<string, ThreadPreset>([[h.record.channelRef, { location: "fixture" }]]);
    const routers: SessionRouter[] = [];
    const makeRouter = () => {
      const router = new SessionRouter({ store: h.store, logger, profiles: [profile], modelCatalog: catalog,
        defaultAgentId: "codex", defaultModel: "old", defaultCwd: h.root, threadPresets,
        seamMcp: { registry: {} as any, getPort: () => undefined, isBridgeSession: () => true,
          bindSessionLocation: () => {}, muxForLocation: () => h.mux } });
      routers.push(router);
      return router;
    };
    let original: Promise<unknown> | undefined;
    try {
      h.store.upsert({ ...h.record, configJson: JSON.stringify({ model: "old", reasoningEffort: "low" }) });
      const previous = makeRouter();
      const old = await previous.getOrStartRuntime(h.store.get(h.record.id)!);
      const slot = old.getSlot()!;
      const owner = (await h.client.listSlots()).health.find(row => row.slot === slot)!;
      const before = previous.describeConfig(h.store.get(h.record.id)!);
      h.store.turnAttempts.registerOwner("original-controller");
      const attempt = h.store.turnAttempts.claim({ id: "owned-original", target: h.record.channelRef,
        targetPlatform: "discord", prompt: "held synthetic reply", session: "live", kind: "parked" },
      executionIdentity({ agent: before.agent.value, location: before.location.value, model: before.model.value,
        effort: before.effort.value, cwd: before.cwd.value, config: h.store.get(h.record.id)!.configJson }),
      "original-controller");
      h.store.turnAttempts.bind(attempt, SAVED_SESSION);
      h.store.turnAttempts.startPrompt(attempt);
      original = old.prompt("held synthetic reply", [], { onRemoteRecovery: binding => {
        expect(h.store.turnAttempts.recordRemoteRecovery(attempt, { ...binding, location: "fixture" })).toBe(true);
      }, onRemoteRecoveryReleased: binding => {
        h.store.turnAttempts.releaseRemoteRecovery(attempt, { ...binding, location: "fixture" });
      } });
      void original.catch(() => {});
      await vi.waitFor(async () => expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(1));
      expect(h.store.turnAttempts.get(attempt.id)?.remoteRecovery).toMatchObject({
        slot, acpSessionId: SAVED_SESSION, location: "fixture", submissionId: expect.any(String),
      });
      expect(h.commands.filter(row => row.action === "armRung1Recovery")).toHaveLength(1);

      const presetsFile = path.join(h.root, "presets.json");
      await fs.writeFile(presetsFile, JSON.stringify({ channels: {}, threads: { [h.record.channelRef]: { location: "fixture" } } }));
      const mutation = new ConfigMutationService({ store: h.store, logger, modelCatalog: catalog, presetsFile, tierCEnabled: true,
        describeConfig: record => previous.describeConfig(record), isAgentAvailable: () => true,
        reloadPresets: () => {
          const parsed = PresetsFileSchema.parse(JSON.parse(readFileSync(presetsFile, "utf8")));
          threadPresets.clear();
          for (const [id, preset] of Object.entries(parsed.threads ?? {})) threadPresets.set(id, preset);
          return { ok: true };
        } });
      const { plan } = createConfigFacades({ store: h.store, router: previous, mutation, modelCatalog: catalog, logger,
        config: { REPOS_ROOT: h.root, channelPresets: new Map(), threadPresets } as Config,
        persistConfig: (record, cfg) => h.store.upsert({ ...record, configJson: h.store.writeConfig(cfg) }),
        identityCommitted: async () => {}, repoDisplay: cwd => cwd ?? "", unregisteredAgentMessage: (_id, fallback) => fallback,
      });
      const overlay = change.endsWith("effort") ? { effort: "high" } : { model: "new" };
      const saved = await plan.saveEditor({ id: "owned-card", threadId: h.record.channelRef, userId: actor.id,
        createdAt: Date.now(), updatedAt: Date.now(), warnings: [], overlay,
        snapshot: snapshotFromDescribe(before, {
          location: "fixture", agent: "codex", model: "old", effort: "low", cwd: h.root,
          permission: before.permission.value, detached: false, fastMode: false, statusCardStyle: "full",
          simpleCardGif: false, role: null, disableThreadPrefix: false,
        }) }, actor, () => true);
      expect(saved.ok, saved.ok ? undefined : saved.error).toBe(true);
      expect(previous.hasPendingRuntimeTransition(h.record.id)).toBe(true);
      expect(old.busy).toBe(true);
      expect(h.store.get(h.record.id)?.acpSessionId).toBe(SAVED_SESSION);
      await previous.disposeAll();
      expect(h.store.turnAttempts.suspend(attempt.id, "original-controller")).toBe(true);
      h.reconnectController(true);
      const cold = makeRouter();
      expect(cold.hasPendingRuntimeTransition(h.record.id)).toBe(false);

      const finishOriginal = async () => {
        await h.releasePrompt();
        await vi.waitFor(async () => {
          const listed = await h.slots.listSlots();
          expect(listed.health.find(row => row.slot === slot)?.recovery?.phase).toBe("succeeded");
        });
        const replay = await h.slots.replay(slot, 0);
        replay.activate();
        if (busyAtAttach && change.startsWith("live")) {
          expect((h.slots as any).bindings.get(slot)?.mode, "inspection replay must restore live output").toBe("live");
        }
        const result = replay.result.frames.find(frame => frame.type === "recovery_result")?.recoveryResult as RemoteRecoveryResult;
        expect(result).toMatchObject({ status: "completed", stopReason: "end_turn" });
        expect(result.text).toContain("ORIGINAL_FINISHED");
        expect(h.store.turnAttempts.adoptRemoteResult(h.store.turnAttempts.get(attempt.id)!, result, {
          id: attempt.id, target: h.record.channelRef, status: "completed", output: result.text,
          stopReason: "end_turn", finishedUtc: result.finishedUtc,
        })).toBe(true);
      };
      if (!busyAtAttach) await finishOriginal();
      const retained = await cold.getOrStartRuntime(h.store.get(h.record.id)!);
      if (busyAtAttach) {
        expect(retained.getSlot()).toBe(slot);
        expect(retained.busy).toBe(true);
        expect(cold.hasPendingRuntimeTransition(h.record.id)).toBe(true);
        expect((await h.client.listSlots()).health.find(row => row.slot === slot)?.pid).toBe(owner.pid);
        expect(h.commands.filter(row => row.type === "kill")).toHaveLength(0);
        expect((await h.requests()).filter(row => row.method === "initialize")).toHaveLength(1);
        await finishOriginal();
        await vi.waitFor(() => expect(retained.busy).toBe(false));
      }
      const next = await cold.getOrStartRuntime(h.store.get(h.record.id)!);
      expect(cold.hasPendingRuntimeTransition(h.record.id)).toBe(false);
      const spawn = h.commands.filter(row => row.type === "rpc" && row.method === "spawn").at(-1)!.params;
      if (change.endsWith("model") && change !== "live-model") expect(spawn.model).toBe("new");
      if (change === "meta-effort") expect(spawn.effort).toBe("high");
      if (change === "fresh-model") expect(h.store.get(h.record.id)?.acpSessionId).toBe("replacement-conversation");
      else expect(h.store.get(h.record.id)?.acpSessionId).toBe(SAVED_SESSION);
      expect(await next.prompt("continue with the next message")).toMatchObject({ stopReason: "end_turn", cancelled: false });
      const requests = await h.requests();
      expect(requests.filter(row => row.method === "session/prompt")).toHaveLength(2);
      expect(requests.filter(row => row.method === "session/prompt" && row.params.prompt.some((part: any) => part.text === "held synthetic reply"))).toHaveLength(1);
      if (change === "live-model" || change === "live-effort") {
        expect(requests).toContainEqual(expect.objectContaining({ method: "session/set_config_option",
          params: expect.objectContaining({ configId: change === "live-model" ? "model" : "effort", value: change === "live-model" ? "new" : "high" }) }));
      }
      expect(h.store.turnAttempts.get(attempt.id)).toMatchObject({ state: "completed", outcome: { output: expect.stringContaining("ORIGINAL_FINISHED") } });
    } finally {
      await h.releasePrompt();
      for (const router of routers) await router.disposeAll();
      await h.close();
      await original?.catch(() => {});
      vi.restoreAllMocks();
    }
  }, 35_000);


it.each(["unchanged-default", "wrong-slot", "wrong-submission", "wrong-session"] as const)(
  "cold controller queues nothing for %s identity", async mismatch => {
    const h = await savedSessionHost({ ...executables, promptGate: true });
    let original: Promise<unknown> | undefined;
    try {
      const previous = h.makeRouter();
      const runtime = await previous.getOrStartRuntime(h.store.get(h.record.id)!);
      const slot = runtime.getSlot()!;
      h.store.turnAttempts.registerOwner("old-controller");
      const attempt = h.store.turnAttempts.claim({ id: "negative-original", target: h.record.channelRef,
        targetPlatform: "discord", prompt: "held negative control", session: "live", kind: "parked" },
      executionIdentity({ agent: "codex", location: "fixture", model: mismatch === "unchanged-default" ? "default" : "old",
        effort: null, cwd: h.root, config: h.record.configJson }), "old-controller");
      h.store.turnAttempts.bind(attempt, mismatch === "wrong-session" ? "another-conversation" : SAVED_SESSION);
      h.store.turnAttempts.startPrompt(attempt);
      original = runtime.prompt("held negative control", [], { onRemoteRecovery: binding => {
        expect(h.store.turnAttempts.recordRemoteRecovery(attempt, { ...binding, location: "fixture",
          ...(mismatch === "wrong-slot" ? { slot: slot + 1000 } : {}),
          ...(mismatch === "wrong-submission" ? { submissionId: "another-submission" } : {}),
        })).toBe(true);
      }, onRemoteRecoveryReleased: binding => {
        h.store.turnAttempts.releaseRemoteRecovery(attempt, { ...binding, location: "fixture" });
      } });
      void original.catch(() => {});
      await vi.waitFor(async () => expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(1));
      const delegated = (await h.slots.listSlots()).health.find(row => row.slot === slot)?.recovery;
      expect(delegated).toBeDefined();
      expect(h.store.turnAttempts.get(attempt.id)?.remoteRecovery).toMatchObject({
        slot: mismatch === "wrong-slot" ? slot + 1000 : slot,
        submissionId: mismatch === "wrong-submission" ? "another-submission" : delegated!.submissionId,
        acpSessionId: SAVED_SESSION, location: "fixture",
      });
      expect(h.commands.filter(row => row.action === "armRung1Recovery")).toHaveLength(1);
      await previous.disposeAll();
      h.reconnectController(true);
      const cold = h.makeRouter();
      const retained = await cold.getOrStartRuntime(h.store.get(h.record.id)!);
      expect(retained.getSlot()).toBe(slot);
      expect(retained.busy).toBe(true);
      expect(cold.hasPendingRuntimeTransition(h.record.id)).toBe(false);
      expect((await h.requests()).filter(row => row.method === "initialize")).toHaveLength(1);
      expect(h.commands.filter(row => row.type === "kill")).toHaveLength(0);
      await h.releasePrompt();
      await vi.waitFor(() => expect(retained.busy).toBe(false));
    } finally {
      await h.releasePrompt();
      await h.close();
      await original?.catch(() => {});
    }
  }, 25_000);


it.each(["boot", "sweep"].flatMap(via => ["agent", "host", "model", "effort"].map(change => ({ change, via }))))(
  "cold controller re-attaches as started, then applies a saved $change ($via path)", async ({ change, via }) => {
    const h = await savedSessionHost({ ...executables, promptGate: true });
    const profile = { id: "codex", defaultModel: "old",
      staticModels: ["old", "new"].map(modelId => ({ modelId, name: modelId })),
      effort: { mechanism: "meta", configId: "effort", levels: ["low", "high"] },
      spawn() { throw new Error("only the owned bridge fixture may spawn"); },
    } as unknown as AgentAdapter;
    const other = { ...profile, id: "other" } as AgentAdapter;
    const catalog = fixtureModelCatalog([profile, other]);
    const model = catalog.model.bind(catalog);
    vi.spyOn(catalog, "model").mockImplementation((binding, id) => {
      const row = model(binding, id);
      return row ? { ...row, applicationMode: "reload" } : null;
    });
    const threadPresets = new Map<string, ThreadPreset>([[h.record.channelRef, { location: "fixture" }]]);
    const routers: SessionRouter[] = [];
    const bound: string[] = [];
    const makeRouter = () => {
      const router = new SessionRouter({ store: h.store, logger, profiles: [profile, other], modelCatalog: catalog,
        defaultAgentId: "codex", defaultModel: "old", defaultCwd: h.root, threadPresets,
        seamMcp: { registry: {} as any, getPort: () => undefined, isBridgeSession: () => true,
          bindSessionLocation: (_id: string, location: string) => { bound.push(location); },
          // The newly chosen host is offline: re-attaching must not depend on it.
          muxForLocation: (location: string) => location === "fixture" ? h.mux : undefined } });
      routers.push(router);
      return router;
    };
    const saved = (selected: { model: string; reasoningEffort: string }, agentId = "codex") =>
      h.store.upsert({ ...h.store.get(h.record.id)!, agentId, configJson: JSON.stringify(selected) });
    let original: Promise<unknown> | undefined;
    try {
      saved({ model: "old", reasoningEffort: "low" });
      const previous = makeRouter();
      const old = await previous.getOrStartRuntime(h.store.get(h.record.id)!);
      const slot = old.getSlot()!;
      h.store.turnAttempts.registerOwner("original-controller");
      const attempt = h.store.turnAttempts.claim({ id: "started-original", target: h.record.channelRef,
        targetPlatform: "discord", prompt: "held synthetic reply", session: "live", kind: "parked" },
      executionIdentity({ agent: "codex", location: "fixture", model: "old", effort: "low", cwd: h.root,
        config: h.store.get(h.record.id)!.configJson }), "original-controller");
      h.store.turnAttempts.bind(attempt, SAVED_SESSION);
      h.store.turnAttempts.startPrompt(attempt);
      original = old.prompt("held synthetic reply", [], { onRemoteRecovery: binding => {
        h.store.turnAttempts.recordRemoteRecovery(attempt, { ...binding, location: "fixture" });
      }, onRemoteRecoveryReleased: binding => {
        h.store.turnAttempts.releaseRemoteRecovery(attempt, { ...binding, location: "fixture" });
      } });
      void original.catch(() => {});
      await vi.waitFor(async () => expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(1));
      const submissionId = h.store.turnAttempts.get(attempt.id)!.remoteRecovery!.submissionId;
      await previous.disposeAll();
      h.store.turnAttempts.suspend(attempt.id, "original-controller");
      h.reconnectController(true);

      // The change was saved while the turn ran; the restart dropped its queue entry.
      if (change === "agent") saved({ model: "old", reasoningEffort: "low" }, "other");
      if (change === "host") threadPresets.set(h.record.channelRef, { location: "elsewhere" });
      if (change === "model") saved({ model: "new", reasoningEffort: "low" });
      if (change === "effort") saved({ model: "old", reasoningEffort: "high" });
      const cold = makeRouter();
      const owner = (await h.slots.listSlots()).health.find(row => row.slot === slot) as any;
      let retained;
      if (via === "boot") {
        const child = h.mux.adopt!(slot, { allowAppTraffic: true, afterSeq: owner.outputAckedThrough });
        retained = cold.adoptRecoveryRuntime(h.store.get(h.record.id)!, child, SAVED_SESSION,
          undefined, submissionId, "fixture");
      } else {
        const record = cold.retainedSlotSession("fixture", owner);
        expect(record?.id).toBe(h.record.id);
        retained = cold.rebindRetainedSlot(record!, owner, "fixture")!;
      }
      expect(retained.getSlot()).toBe(slot);
      expect((retained as any).profile.id).toBe("codex");
      expect(retained.modelOverride).toBe("old");
      expect(retained.effortOverride).toBe("low");
      expect(bound.at(-1)).toBe("fixture");
      expect(cold.hasPendingRuntimeTransition(h.record.id)).toBe(true);
      expect(h.commands.filter(row => row.type === "kill")).toHaveLength(0);

      await h.releasePrompt();
      await vi.waitFor(async () => expect((await h.slots.listSlots()).health
        .find(row => row.slot === slot)?.recovery?.phase).toBe("succeeded"));
      const replay = await h.slots.replay(slot, 0);
      replay.activate();
      const result = replay.result.frames.find(frame => frame.type === "recovery_result")?.recoveryResult as RemoteRecoveryResult;
      expect(h.store.turnAttempts.adoptRemoteResult(h.store.turnAttempts.get(attempt.id)!, result, {
        id: attempt.id, target: h.record.channelRef, status: "completed", output: result.text,
        stopReason: "end_turn", finishedUtc: result.finishedUtc,
      })).toBe(true);
      cold.releaseRecoveryRuntime(h.record.id, retained, true);
      await cold.applyPendingRuntimeTransition(h.record.id);
      expect(cold.hasRuntime(h.record.id)).toBe(false);
      expect(h.store.get(h.record.id)?.acpSessionId)
        .toBe(change === "agent" || change === "host" ? "" : SAVED_SESSION);
    } finally {
      await h.releasePrompt();
      for (const router of routers) await router.disposeAll();
      await h.close();
      await original?.catch(() => {});
      vi.restoreAllMocks();
    }
  }, 35_000);


/** A turn held open on the real bridge fixture, whose controller then goes away. */
async function restartFixture(finalText?: string, harness?: "agy") {
  const h = await savedSessionHost({ ...executables, promptGate: true, finalText, folderBound: harness === "agy" });
  // An AGY agent under another id: this bridge fixture only spawns codex.
  const profile = { id: "codex", defaultModel: "old", ...(harness ? { harness } : {}),
    staticModels: ["old", "new"].map(modelId => ({ modelId, name: modelId })),
    effort: { mechanism: "meta", configId: "effort", levels: ["low", "high"] },
    spawn() { throw new Error("only the owned bridge fixture may spawn"); },
  } as unknown as AgentAdapter;
  // "other" is saved or recorded only; the bridge fixture spawns codex.
  const other = { ...profile, id: "other" } as AgentAdapter;
  const catalog = fixtureModelCatalog([profile, other]);
  const model = catalog.model.bind(catalog);
  vi.spyOn(catalog, "model").mockImplementation((binding, id) => {
    const row = model(binding, id);
    return row ? { ...row, applicationMode: "freshSession" } : null;
  });
  const threadPresets = new Map<string, ThreadPreset>([[h.record.channelRef, { location: "fixture" }]]);
  const routers: SessionRouter[] = [];
  const makeRouter = () => {
    const router = new SessionRouter({ store: h.store, logger, profiles: [profile, other], modelCatalog: catalog,
      defaultAgentId: "codex", defaultModel: "old", defaultCwd: h.root, threadPresets,
      seamMcp: { registry: {} as any, getPort: () => undefined, isBridgeSession: () => true,
        bindSessionLocation: () => {}, muxForLocation: () => h.mux } });
    routers.push(router);
    return router;
  };
  const save = (agentId: string, selected: string, acpSessionId: string, effort: string | null = "low") =>
    h.store.upsert({ ...h.store.get(h.record.id)!, agentId, acpSessionId,
      configJson: JSON.stringify({ model: selected, ...(effort ? { reasoningEffort: effort } : {}) }) },
    // Without a binding, upsert keeps the stored session id.
    { source: "test", cause: "saved selection" });
  let original: Promise<unknown> | undefined;

  /** Claim the attempt, then `switchBeforeStart`, then prompt: the order dispatch uses. */
  const interrupt = async (recorded: { agent: string; model: string }, kind: "parked" | "migrate_self",
    switchBeforeStart?: () => void, migration?: DispatchSpec["migration"], mode: "live" | "isolated" = "live") => {
    const previous = makeRouter();
    h.store.turnAttempts.registerOwner("original-controller");
    const attempt = h.store.turnAttempts.claim({ id: "interrupted-original", target: h.record.channelRef,
      targetPlatform: "discord", prompt: "held synthetic reply", session: mode, kind,
      ...(migration ? { migration } : {}) },
    executionIdentity({ agent: recorded.agent, location: "fixture", session: mode, model: recorded.model, effort: "low", cwd: h.root,
      config: h.store.get(h.record.id)!.configJson }), "original-controller");
    switchBeforeStart?.();
    const runtime = await previous.getOrStartRuntime(h.store.get(h.record.id)!);
    const slot = runtime.getSlot()!;
    const session = h.store.get(h.record.id)!.acpSessionId;
    h.store.turnAttempts.bind(attempt, session);
    h.store.turnAttempts.startPrompt(attempt);
    original = runtime.prompt("held synthetic reply", [], { onRemoteRecovery: binding => {
      h.store.turnAttempts.recordRemoteRecovery(attempt, { ...binding, location: "fixture" });
    }, onRemoteRecoveryReleased: binding => {
      h.store.turnAttempts.releaseRemoteRecovery(attempt, { ...binding, location: "fixture" });
    } });
    void original.catch(() => {});
    await vi.waitFor(async () => expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(1));
    const submissionId = h.store.turnAttempts.get(attempt.id)!.remoteRecovery!.submissionId;
    // The load's history replay is acknowledged within 2s, long before a real restart.
    await vi.waitFor(async () => expect((await h.slots.listSlots()).health
      .find(row => row.slot === slot)?.outputAckedThrough ?? 0).toBeGreaterThan(0), { timeout: 5_000 });
    await previous.disposeAll();
    h.store.turnAttempts.suspend(attempt.id, "original-controller");
    h.reconnectController(true);
    const owner = (await h.slots.listSlots()).health.find(row => row.slot === slot) as any;
    expect(owner.session).toMatchObject({ agentId: "codex", acpSessionId: session });
    return { attempt, slot, session, submissionId, owner };
  };
  type Turn = Awaited<ReturnType<typeof interrupt>>;
  const attach = (router: SessionRouter, turn: Turn) => router.adoptRecoveryRuntime(h.store.get(h.record.id)!,
    h.mux.adopt!(turn.slot, { allowAppTraffic: true, afterSeq: turn.owner.outputAckedThrough }), turn.session,
    undefined, turn.submissionId, "fixture", turn.owner.session.agentId);
  const finish = async (router: SessionRouter, runtime: ReturnType<typeof attach>, turn: Turn) => {
    await h.releasePrompt();
    await vi.waitFor(async () => expect((await h.slots.listSlots()).health
      .find(row => row.slot === turn.slot)?.recovery?.phase).toBe("succeeded"));
    const replay = await h.slots.replay(turn.slot, 0);
    replay.activate();
    const result = replay.result.frames.find(frame => frame.type === "recovery_result")?.recoveryResult as RemoteRecoveryResult;
    expect(h.store.turnAttempts.adoptRemoteResult(h.store.turnAttempts.get(turn.attempt.id)!, result, {
      id: turn.attempt.id, target: h.record.channelRef, status: "completed", output: result.text,
      stopReason: "end_turn", finishedUtc: result.finishedUtc,
    })).toBe(true);
    router.releaseRecoveryRuntime(h.record.id, runtime, true);
    await router.applyPendingRuntimeTransition(h.record.id);
  };
  const close = async () => {
    await h.releasePrompt();
    for (const router of routers) await router.disposeAll();
    await h.close();
    await original?.catch(() => {});
    vi.restoreAllMocks();
  };
  return { h, catalog, makeRouter, save, interrupt, attach, finish, close, threadPresets };
}

it.each([
  // An agent-only migration saves no effort, while its target names the catalog default.
  { name: "migrate_self to another agent", kind: "migrate_self", from: { agent: "other", model: "old" },
    model: "old", effort: null, target: { effort: "high", inheritSelection: true } },
  { name: "migrate_self to another model", kind: "migrate_self", from: { agent: "codex", model: "old" },
    model: "new", effort: "low", target: { effort: "low" } },
  { name: "an agent switch before the start", kind: "parked", from: { agent: "other", model: "old" },
    model: "old", effort: "low", target: undefined },
] as const)("keeps the running conversation when the attempt predates $name", async ({ kind, from, model, effort, target }) => {
  const f = await restartFixture();
  try {
    f.save(from.agent, from.model, SAVED_SESSION);
    const turn = await f.interrupt(from, kind, () => f.save("codex", model, "", effort),
      target && { agent: "codex", model, ...target, previousAgent: from.agent, previousModel: from.model,
        previousSessionId: SAVED_SESSION });
    expect(turn.session).toBe("replacement-conversation");
    const cold = f.makeRouter();
    // The idle sweep must own this slot too.
    expect(cold.retainedSlotSession("fixture", turn.owner)?.id).toBe(f.h.record.id);
    const retained = f.attach(cold, turn);
    expect((retained as any).profile.id).toBe("codex");
    expect(retained.modelOverride).toBe(model);
    expect(cold.hasPendingRuntimeTransition(f.h.record.id)).toBe(false);
    await f.finish(cold, retained, turn);
    expect(f.h.store.get(f.h.record.id)?.acpSessionId).toBe(turn.session);
  } finally { await f.close(); }
}, 35_000);

it("applies a model and effort saved while a migrate_self turn was running", async () => {
  const f = await restartFixture();
  try {
    f.save("codex", "old", SAVED_SESSION);
    const turn = await f.interrupt({ agent: "codex", model: "old" }, "migrate_self", () => f.save("codex", "new", ""),
      { agent: "codex", model: "new", effort: "low", previousAgent: "codex", previousModel: "old",
        previousSessionId: SAVED_SESSION });
    f.save("codex", "old", turn.session, "high");
    const cold = f.makeRouter();
    const retained = f.attach(cold, turn);
    expect(retained.modelOverride).toBe("new");
    expect(retained.effortOverride).toBe("low");
    expect(cold.hasPendingRuntimeTransition(f.h.record.id)).toBe(true);
    await f.finish(cold, retained, turn);
    // The fixture's models switch with a fresh session, as they would without the restart.
    expect(cold.hasRuntime(f.h.record.id)).toBe(false);
    expect(f.h.store.get(f.h.record.id)?.acpSessionId).toBe("");
  } finally { await f.close(); }
}, 35_000);

it("boot adoption names the re-attached process by the agent its slot reports", async () => {
  const f = await restartFixture();
  try {
    f.save("other", "old", SAVED_SESSION);
    const turn = await f.interrupt({ agent: "other", model: "old" }, "parked", () => f.save("codex", "old", ""));
    const cold = f.makeRouter();
    const orch = f.h.makeOrchestrator(cold);
    await orch.loadPlugins();
    const adoption = (orch as any).adoptRemoteRecoveryOwned(f.h.store.turnAttempts.get(turn.attempt.id));
    await vi.waitFor(() => expect(cold.getRuntime(f.h.record.id)?.getSlot()).toBe(turn.slot));
    expect((cold.getRuntime(f.h.record.id) as any).profile.id).toBe("codex");
    expect(cold.hasPendingRuntimeTransition(f.h.record.id)).toBe(false);
    f.h.store.turnAttempts.cancel(turn.attempt.id);
    await expect(adoption).resolves.toBe(true);
  } finally { await f.close(); }
}, 35_000);

it.each(["live", "isolated"] as const)("reads a re-attached %s reply's attachment from the folder it started in", async mode => {
  const f = await restartFixture("\n\n```seam-attach\nreport.md\n```");
  try {
    f.save("codex", "old", SAVED_SESSION);
    const turn = await f.interrupt({ agent: "codex", model: "old" }, "parked", undefined, undefined, mode);
    // The folder is changed while the reply is still running; it applies next turn.
    f.h.store.upsert({ ...f.h.store.get(f.h.record.id)!, repoPath: path.join(f.h.root, "next-folder") });
    const folders: string[] = [];
    const read = async (_id: string, cwd: string) => {
      folders.push(cwd);
      return { bytes: Buffer.from("report"), filename: "report.md", size: 6 };
    };
    const sendFile = vi.fn(async () => ({ channel: { platform: "discord", id: f.h.record.channelRef }, id: "file" }));
    const orch = f.h.makeOrchestrator(f.makeRouter(), { sendFile });
    orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => f.h.mux, onBridgeReady: () => () => {},
      sessionBridgeId: () => "fixture", readAttachmentForSession: read, readAttachmentOn: read } as any);
    await orch.loadPlugins();
    const adoption = (orch as any).adoptRemoteRecoveryOwned(f.h.store.turnAttempts.get(turn.attempt.id));
    await f.h.releasePrompt();
    await expect(adoption).resolves.toBe(true);
    expect(folders).toEqual([f.h.root]);
    expect(sendFile).toHaveBeenCalledOnce();
  } finally { await f.close(); }
}, 35_000);

it.each([true, false])("reads a dispatched live reply's attachment from the folder it started in (stream: %s)", async stream => {
  const h = await savedSessionHost({ ...executables, promptGate: true, finalText: "\n\n```seam-attach\nreport.md\n```" });
  try {
    h.store.upsert({ ...h.record, repoPath: null });
    const router = h.makeRouter();
    const save = (cwd: string) => (router as any).threadPresets.set(h.record.channelRef,
      { location: "fixture", cwd: { value: cwd } });
    save(h.root);
    const folders: string[] = [];
    const read = async (_id: string, cwd: string) => {
      folders.push(cwd);
      return { bytes: Buffer.from("report"), filename: "report.md", size: 6 };
    };
    const sendFile = vi.fn(async () => ({ channel: { platform: "discord", id: h.record.channelRef }, id: "file" }));
    const orch = h.makeOrchestrator(router, { sendFile });
    (orch as any).config.SEAM_DISPATCH_STATUS_PANEL = false;
    orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => h.mux, onBridgeReady: () => () => {},
      sessionBridgeId: () => "fixture", readAttachmentForSession: read } as any);
    await orch.loadPlugins();
    const turn = orch.dispatchInjectTurn({ id: "held-reply", target: h.record.channelRef, prompt: "attach the report",
      session: "live", kind: "handoff", stream, reportBack: false, createdUtc: new Date().toISOString() });
    await vi.waitFor(async () => expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(1));
    save(path.join(h.root, "next-folder"));
    await h.releasePrompt();
    await turn;
    expect(folders).toEqual([h.root]);
    expect(sendFile).toHaveBeenCalledOnce();
  } finally { await h.close(); }
}, 35_000);

it.each([
  { output: "streamed messages", kind: "forward", stream: true },
  { output: "streamed card", kind: "handoff", stream: true },
  { output: "non-streamed", kind: "forward", stream: false },
  { output: "stateless card", kind: "handoff", stream: false },
] as const)("reads a worker's attachment from its own host and folder ($output)", async ({ kind, stream }) => {
  const h = await savedSessionHost({ ...executables, promptGate: true, finalText: "\n\n```seam-attach\nproof.txt\n```" });
  try {
    const folder = path.join(h.root, "worker");
    await fs.mkdir(folder);
    const reads: string[][] = [];
    const read = async (from: string, cwd: string) => {
      reads.push([from, cwd]);
      return { bytes: Buffer.from("proof"), filename: "proof.txt", size: 5 };
    };
    const sendFile = vi.fn(async () => ({ channel: { platform: "discord", id: h.record.channelRef }, id: "file" }));
    const orch = h.makeOrchestrator(h.makeRouter(), { sendFile });
    (orch as any).config.SEAM_DISPATCH_STATUS_PANEL = false;
    // The thread's agent is on "fixture"; the fixture bridge also serves the worker's host.
    orch.setBridgeHub({ isBridgeReady: () => true, onBridgeReady: () => () => {}, muxFor: () => h.mux,
      get: () => ({ mux: h.mux }), markSessionBridge: () => {}, mcpServersForBridgeSpawn: () => undefined,
      defaultCwdForLocation: () => folder, rpc: async () => ({}), sessionBridgeId: () => "fixture",
      readAttachmentOn: read, readAttachmentForSession: read } as any);
    await orch.loadPlugins();
    await h.releasePrompt();
    await orch.dispatchInjectTurn({ id: "worker-reply", target: h.record.channelRef, prompt: "attach the proof",
      session: "isolated", preset: "codex", location: "worker-host", kind, stream, reportBack: false,
      createdUtc: new Date().toISOString() });
    expect(reads).toEqual([["worker-host", folder]]);
    expect(sendFile).toHaveBeenCalledOnce();
  } finally { await h.close(); }
}, 35_000);

it("retires the old process without clearing a session saved after it attached", async () => {
  const f = await restartFixture();
  try {
    f.save("codex", "old", SAVED_SESSION);
    const turn = await f.interrupt({ agent: "codex", model: "old" }, "parked");
    // A session-browser Migrate saves the new agent and its seeded session at once.
    f.save("other", "old", "seeded-conversation");
    const cold = f.makeRouter();
    const retained = f.attach(cold, turn);
    expect(cold.hasPendingRuntimeTransition(f.h.record.id)).toBe(true);
    await f.finish(cold, retained, turn);
    expect(cold.hasRuntime(f.h.record.id)).toBe(false);
    expect(f.h.store.get(f.h.record.id)).toMatchObject({ agentId: "other", acpSessionId: "seeded-conversation" });
  } finally { await f.close(); }
}, 35_000);

it("re-attaches a running turn whose agent is now barred, but starts nothing new on it", async () => {
  const f = await restartFixture();
  try {
    f.save("codex", "old", SAVED_SESSION);
    const turn = await f.interrupt({ agent: "codex", model: "old" }, "parked");
    f.save("other", "old", SAVED_SESSION);
    const cold = f.makeRouter();
    const mutation = new ConfigMutationService({ store: f.h.store, logger, modelCatalog: f.catalog,
      presetsFile: path.join(f.h.root, "presets.json"), tierCEnabled: true,
      describeConfig: record => cold.describeConfig(record), isAgentAvailable: () => true,
      reloadPresets: () => ({ ok: true }) });
    expect(mutation.setAgentChannelRestriction({ agentId: "codex", allowedChannelIds: ["another-channel"], actor }).ok).toBe(true);
    const retained = f.attach(cold, turn);
    expect((retained as any).profile.id).toBe("codex");
    expect(() => cold.planRuntimeSpawn({ ...f.h.store.get(f.h.record.id)!, agentId: "codex" })).toThrow(/cannot run in channel/);
    await f.finish(cold, retained, turn);
    // An ordinary agent switch still resets the conversation it was saved against.
    expect(f.h.store.get(f.h.record.id)).toMatchObject({ agentId: "other", acpSessionId: "" });
  } finally { await f.close(); }
}, 35_000);

it("cold controller applies a saved folder after retained reply and keeps the conversation (#1302)", async () => {
  const f = await restartFixture();
  const { h } = f;
  const moved = path.join(h.root, "moved");
  try {
    await fs.mkdir(moved);
    f.save("codex", "old", SAVED_SESSION);
    const turn = await f.interrupt({ agent: "codex", model: "old" }, "parked");

    // The folder was saved while the turn ran; the restart dropped its queue entry.
    f.threadPresets.set(h.record.channelRef, { location: "fixture", cwd: { value: moved } });
    const cold = f.makeRouter();
    const retained = f.attach(cold, turn);
    expect(cold.hasPendingRuntimeTransition(h.record.id)).toBe(true);
    expect(h.commands.filter(row => row.type === "kill")).toHaveLength(0);

    await f.finish(cold, retained, turn);
    expect(cold.hasRuntime(h.record.id)).toBe(false);
    await cold.getOrStartRuntime(h.store.get(h.record.id)!);
    const loads = (await h.requests()).filter(row => row.method === "session/load");
    expect(loads.at(-1)!.params).toMatchObject({ sessionId: SAVED_SESSION, cwd: moved });
    expect(h.store.get(h.record.id)?.acpSessionId).toBe(SAVED_SESSION);
  } finally { await f.close(); }
}, 35_000);

it("starts a fresh conversation in a folder saved mid-reply when AGY refuses the old one after a restart (#1302)", async () => {
  const f = await restartFixture(undefined, "agy");
  const { h } = f;
  const moved = path.join(h.root, "moved");
  try {
    await fs.mkdir(moved);
    f.save("codex", "old", SAVED_SESSION);
    const turn = await f.interrupt({ agent: "codex", model: "old" }, "parked");

    f.threadPresets.set(h.record.channelRef, { location: "fixture", cwd: { value: moved } });
    const cold = f.makeRouter();
    await f.finish(cold, f.attach(cold, turn), turn);
    // AGY keeps its id through the restart, so the next turn still tries to load it.
    expect(h.store.get(h.record.id)?.acpSessionId).toBe(SAVED_SESSION);

    await (h.makeOrchestrator(cold) as any).acquireRecordedRuntime(h.store.get(h.record.id)!, "after-restart", SAVED_SESSION);
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("replacement-conversation");
    expect(h.notices.map(row => row.text)).toContainEqual(expect.stringContaining("belongs to the old folder"));
  } finally { await f.close(); }
}, 35_000);

/** One turn that ends normally. `delegated` links its slot to an attempt, as a chat turn's is. */
async function finishedTurn(delegated: boolean, model: string | null = "old") {
  const f = await restartFixture();
  const { h } = f;
  f.save("codex", model ?? "old", SAVED_SESSION);
  if (!model) h.store.upsert({ ...h.store.get(h.record.id)!, configJson: "{}" });
  const previous = f.makeRouter();
  const runtime = await previous.getOrStartRuntime(h.store.get(h.record.id)!);
  const slot = runtime.getSlot()!;
  let options: Parameters<typeof runtime.prompt>[2];
  if (delegated) {
    h.store.turnAttempts.registerOwner("original-controller");
    const attempt = h.store.turnAttempts.claim({ id: "finished-original", target: h.record.channelRef,
      targetPlatform: "discord", prompt: "held synthetic reply", session: "live", kind: "parked" },
    executionIdentity({ agent: "codex", location: "fixture", model: "old", effort: "low", cwd: h.root,
      config: h.store.get(h.record.id)!.configJson }), "original-controller");
    h.store.turnAttempts.bind(attempt, SAVED_SESSION);
    h.store.turnAttempts.startPrompt(attempt);
    options = { onRemoteRecovery: binding => {
      h.store.turnAttempts.recordRemoteRecovery(attempt, { ...binding, location: "fixture" });
    }, onRemoteRecoveryReleased: binding => {
      h.store.turnAttempts.releaseRemoteRecovery(attempt, { ...binding, location: "fixture" });
    } };
  }
  const reply = runtime.prompt("held synthetic reply", [], options);
  await vi.waitFor(async () => expect((await h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(1));
  const finish = async () => {
    await h.releasePrompt();
    await reply;
    await vi.waitFor(async () => expect((await h.slots.listSlots()).health
      .find(row => row.slot === slot)?.outputAckedThrough ?? 0).toBeGreaterThan(0), { timeout: 5_000 });
  };
  const restart = async () => {
    await previous.disposeAll();
    h.reconnectController(true);
    return f.makeRouter();
  };
  return { ...f, previous, slot, finish, restart };
}

// Settles whether a turn that ends normally loses the save too: its attempt keeps the slot link.
it.each([true, false])(
  "a model saved mid-reply applies after a normal finish and a restart (delegated: %s) (#1302)", async delegated => {
    const f = await finishedTurn(delegated);
    const { h } = f;
    try {
      f.save("codex", "new", SAVED_SESSION);
      await f.finish();
      const cold = await f.restart();
      await cold.getOrStartRuntime(h.store.get(h.record.id)!);
      const spawn = h.commands.filter(row => row.type === "rpc" && row.method === "spawn").at(-1)!.params;
      expect(spawn.model).toBe("new");
      expect(h.store.get(h.record.id)?.acpSessionId).toBe("replacement-conversation");
    } finally { await f.close(); }
  }, 35_000);


it("keeps a process with no start record and no attempt, as before the record existed", async () => {
  const f = await finishedTurn(false);
  const { h } = f;
  try {
    f.save("codex", "new", SAVED_SESSION);
    await f.finish();
    // What a process started by an older build looks like.
    (h.store as any).db.prepare("DELETE FROM agent_process_starts").run();
    const cold = await f.restart();
    expect((await cold.getOrStartRuntime(h.store.get(h.record.id)!)).getSlot()).toBe(f.slot);
    expect(h.store.get(h.record.id)?.acpSessionId).toBe(SAVED_SESSION);
  } finally { await f.close(); }
}, 35_000);


it("remembers across a restart that a folder save asked for a new conversation", async () => {
  const f = await finishedTurn(false);
  const { h } = f;
  const moved = path.join(h.root, "moved");
  try {
    await fs.mkdir(moved);
    f.threadPresets.set(h.record.channelRef, { location: "fixture", cwd: { value: moved } });
    // The repo picker's save, made while the reply runs.
    f.previous.queueRuntimeTransition(h.record.id, async () => {}, { cwdChanged: true, keepSessionOnCwdChange: false });
    await f.finish();
    const cold = await f.restart();
    await cold.getOrStartRuntime(h.store.get(h.record.id)!);
    const opened = (await h.requests()).filter(row => row.method === "session/new");
    expect(opened.at(-1)!.params).toMatchObject({ cwd: moved });
  } finally { await f.close(); }
}, 35_000);


it("records a model applied to the running process", async () => {
  const f = await finishedTurn(false);
  const { h } = f;
  try {
    await f.finish();
    const spy = vi.mocked(f.catalog.model);
    const fixtureModel = spy.getMockImplementation()!;
    spy.mockImplementation((binding, id) => {
      const row = fixtureModel(binding, id);
      return row ? { ...row, applicationMode: "live" } : null;
    });
    const before = f.previous.describeConfig(h.store.get(h.record.id)!);
    f.save("codex", "new", SAVED_SESSION);
    await f.previous.applySavedRuntimeSelection(h.store.get(h.record.id)!, before);
    expect(h.store.processStarts.get("fixture", f.slot, SAVED_SESSION)).toMatchObject({ model: "new" });
  } finally { await f.close(); }
}, 35_000);


/** The catalog's default model, changeable as a redeploy would change it. */
function changeableDefault(f: Awaited<ReturnType<typeof restartFixture>>) {
  const spy = vi.mocked(f.catalog.model);
  const fixtureModel = spy.getMockImplementation()!;
  let id = "old";
  spy.mockImplementation((binding, requested) => fixtureModel(binding, requested === "default" ? id : requested));
  return (next: string) => { id = next; };
}

it.each([true, false])(
  "keeps an idle process's conversation when only the default model changes (delegated: %s)", async delegated => {
    const f = await finishedTurn(delegated, null);
    const { h } = f;
    try {
      await f.finish();
      changeableDefault(f)("new");
      const cold = await f.restart();
      expect((await cold.getOrStartRuntime(h.store.get(h.record.id)!)).getSlot()).toBe(f.slot);
      expect(h.store.get(h.record.id)?.acpSessionId).toBe(SAVED_SESSION);
    } finally { await f.close(); }
  }, 35_000);


// Without the row is the check #1288 makes from the attempt alone.
it.each(["with", "without"])(
  "keeps a running reply's conversation when only the default model changes (%s a start record)", async record => {
    const f = await restartFixture();
    const { h } = f;
    try {
      h.store.upsert({ ...h.record, configJson: "{}" });
      const turn = await f.interrupt({ agent: "codex", model: "old" }, "parked");
      if (record === "without") (h.store as any).db.prepare("DELETE FROM agent_process_starts").run();
      changeableDefault(f)("new");
      const cold = f.makeRouter();
      const retained = f.attach(cold, turn);
      expect(cold.hasPendingRuntimeTransition(h.record.id)).toBe(false);
      await f.finish(cold, retained, turn);
      expect(h.store.get(h.record.id)?.acpSessionId).toBe(turn.session);
    } finally { await f.close(); }
  }, 35_000);


it("applies an override cleared before a restart", async () => {
  const f = await finishedTurn(false, "new");
  const { h } = f;
  try {
    await f.finish();
    h.store.upsert({ ...h.store.get(h.record.id)!, configJson: "{}" });
    const cold = await f.restart();
    await cold.getOrStartRuntime(h.store.get(h.record.id)!);
    const spawn = h.commands.filter(row => row.type === "rpc" && row.method === "spawn").at(-1)!.params;
    expect(spawn.model).toBe("old");
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("replacement-conversation");
  } finally { await f.close(); }
}, 35_000);

