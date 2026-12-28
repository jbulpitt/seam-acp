import { resolveThreadLocation, threadPresetKey } from "../config.js";
import type { Config } from "../config.js";
import type { SessionStore, SessionBindingChange } from "./session-store.js";
import type { SessionRouter } from "./session-router.js";
import type { BridgeHub } from "./bridge-hub.js";
import type { ChannelRef } from "../platforms/chat-adapter.js";
import type { Logger } from "../lib/logger.js";
import { logger as journal } from "../lib/logger.js";
import type { MutationActor } from "./config-mutation.js";
import { ConfigApplyPlan, type TargetIdentityChanges } from "./config-apply-plan.js";
import { parseAgentAtLocation, formatAgentAtLocation } from "./location.js";
import { DispatchSuspendedError } from "./dispatch/attempt-store.js";

import { BridgeUnreachableError, readErrorClassification, type AgentAdapter } from "@seam/adapters";
import {
  detectSessionReset,
  type ConfigMutationService,
  type AppliedSessionConfig,
  type SessionConfigChanges,
} from "./config-mutation.js";
import type { ConfigDescription, ConfigResolution, SessionInvalidationOptions } from "./session-router.js";
import {
  FAST_MODE_CONFIG_ID,
  FAST_MODE_ON,
  fastModeCostWarning,
  checkFastModeEligibility,
  fastModeNeedsFreshSession,
  fastModeRetirementFailure,
  settleFastMode,
  type FastModeOutcome,
} from "./fast-mode.js";
import { clearSavedMode, type SessionConfigState, type SessionRecord } from "./types.js";
import { assessModelSelection, type CatalogBinding, type ModelCatalogService, type ModelVerification } from "./model-catalog/service.js";
import { typedModelWarnings } from "./model-catalog/typed-model-advice.js";

export interface ConfigureThreadInput {
  agent?: string;
  /** Host-relative repo name or absolute cwd, through the shared repo picker path. */
  cwd?: string;
  model?: string;
  effort?: string;
  /** Free-form naming role; empty/auto clears the session override. */
  role?: string;
  /** Thread-local automatic naming opt-out. False re-enables future exact passes. */
  disableThreadPrefix?: boolean;
  /** Fast defaults off; Codex applies live, Claude uses a fresh session. */
  fastMode?: boolean;
}

export interface MigrateSelfInput extends Omit<ConfigureThreadInput, "role" | "cwd"> {
  manifest: string;
}

/** Durable requested target carried by the post-turn dispatch. */
export interface PreparedSelfMigration {
  agent: string;
  model: string;
  effort?: string;
  previousAgent: string;
  previousModel: string;
  previousSessionId: string;
  inheritSelection?: boolean;
}

export type PrepareSelfMigrationOutcome =
  | { ok: true; migration: PreparedSelfMigration; warnings?: string[] }
  | { ok: false; error: string };

export type ExecuteSelfMigrationOutcome =
  | {
      ok: true;
      record: SessionRecord;
      agent: string;
      model: string;
      effort: string;
      newSessionId: string;
      warnings: string[];
      /** Undoes the switch's saved settings, for a caller whose next step fails. */
      restoreOverlay?: () => { ok: boolean; error?: string };
    }
  | { ok: false; error: string; cause?: unknown };

export interface ConfigureThreadSuccess {
  verification?: ModelVerification;
  ok: true;
  /** Exact effective identity after the operation. Never a partial/vague diff. */
  applied: ThreadConfigurationIdentity;
  /** Exact before/after status for every identity field, including no-ops. */
  changes: ThreadConfigurationChanges;
  sessionReset: boolean;
  resetReason?: "agent-switch" | "location-switch" | "cwd-switch" | "model-switch" | "fast-mode-switch";
  /** Saved settings are waiting for the current reply to finish. */
  resetPending?: boolean;
  newSessionId?: string;
  /** The ACP session survived, but its process was reloaded to apply spawn/meta effort. */
  runtimeReloaded: boolean;
  /** The host move is saved and its destination runtime could not start. */
  runtimeUnavailable?: boolean;
  /** Filled by the platform presentation hook after the core mutation succeeds. */
  confirmationPosted?: boolean;
  /** Filled by the platform presentation hook when an agent icon/name update was attempted. */
  threadIdentityUpdated?: boolean;
  /** Discord is holding the rename; the title follows. */
  threadTitlePending?: boolean;
  warnings: string[];
}

export interface ThreadConfigurationIdentity {
  agent: string;
  location?: string;
  cwd?: string;
  model: string;
  /** Explicit level, or `auto` when no override is active. */
  effort: string;
  /** Effective naming role, or `auto` when no role is active. */
  role: string;
  disableThreadPrefix: boolean;
  /** Fast setting confirmed by the live session. */
  fastMode: boolean;
}

export interface ThreadConfigurationFieldChange {
  before: string;
  after: string;
  changed: boolean;
}

export interface ThreadConfigurationChanges {
  agent: ThreadConfigurationFieldChange;
  location?: ThreadConfigurationFieldChange;
  cwd?: ThreadConfigurationFieldChange;
  model: ThreadConfigurationFieldChange;
  effort: ThreadConfigurationFieldChange;
  role: ThreadConfigurationFieldChange;
  disableThreadPrefix: ThreadConfigurationFieldChange;
  fastMode: ThreadConfigurationFieldChange;
}

export type ConfigureThreadOutcome =
  | ConfigureThreadSuccess
  | { ok: false; error: string };

export type ResetThreadSessionOutcome =
  | { ok: true; sessionReset: true; newSessionId: string; agent: string; model: string }
  | { ok: false; error: string };

export interface SessionControlRuntime {
  setFastMode?(requested: boolean): Promise<void>;
  getSessionInfo(): { sessionId: string; availableModels: ReadonlyArray<{ modelId: string }> } | undefined;
  getConfigSelectValues(configId: string): ReadonlyArray<string>;
  getConfigCurrentValue?(configId: string): string | undefined;
  /** #37: what Fast actually resolved to on the live session, if determined. */
  getFastModeOutcome?(): FastModeOutcome | undefined;
  getLastModelFallbackNotice?(): string | undefined;
  setModel(modelId: string, opts?: { effort?: string }): Promise<void>;
  setConfigOption(configId: string, value: string | boolean): Promise<void>;
}

export interface SessionConfigMutation {
  applySessionConfig(
    record: SessionRecord,
    changes: SessionConfigChanges,
    actor: { id: string | null; name: string | null },
    opts?: { effortValues?: ReadonlyArray<string> }
  ):
    | { ok: true; result: AppliedSessionConfig }
    | { ok: false; error: string };
}

export interface ThreadSessionControlDeps {
  store: {
    get(id: string): SessionRecord | null | undefined;
    readConfig(record: SessionRecord): SessionConfigState;
    writeConfig(config: SessionConfigState): string;
    upsert(record: SessionRecord, binding?: SessionBindingChange): void;
    compareAndSwapAcpSession: SessionStore["compareAndSwapAcpSession"];
  };
  router: Pick<SessionRouter, "getRuntime" | "transitionWhenIdle" | "queueRuntimeTransition" |
    "applySavedRuntimeSelection" | "reattachBusy" | "hasPendingRuntimeTransition" | "offlineWaitNote" | "holdRuntimeTransition" | "planRuntimeSpawn" |
    "applyPendingRuntimeTransition" | "bindRecordLocation" | "detaching"> & {
    isLeavingOfflineReply?(record: SessionRecord, previousLocation: string): boolean;
    waitingOfflineMoveSource?(record: SessionRecord, destination: string): string | undefined;
    describeConfig(record: SessionRecord, selection?: ConfigResolution): ConfigDescription;
    getProfile(agentId: string, location?: string): AgentAdapter | undefined;
    assertAgentAllowedForRecord(record: SessionRecord, agentId: string): void;
    unregisteredAgentMessage?(agentId: string, fallback: string): string;
    getOrStartRuntime(record: SessionRecord, recovery?: undefined, beforeCache?: undefined,
      requireEffort?: boolean, maintenanceCommandId?: string): Promise<SessionControlRuntime>;
    invalidate(
      sessionId: string,
      opts?: SessionInvalidationOptions
    ): Promise<void>;
  };
  mutation: SessionConfigMutation & {
    readThreadPresetEntry: ConfigMutationService["readThreadPresetEntry"];
    restoreThreadPresetEntry: ConfigMutationService["restoreThreadPresetEntry"];
    applyThreadOverlay(opts: {
      threadId: string;
      platform?: string;
      parentRef?: string;
      changes: {
        agent?: string | null;
        location?: string;
        cwd?: string | null;
        model?: string | null;
        effort?: string | null;
        role?: string | null;
        disableThreadPrefix?: boolean | null;
        fastMode?: boolean;
      };
      actor: { id: string | null; name: string | null };
    }): { ok: true; message: string; auditId: string } | { ok: false; error: string };
  };
  modelCatalog: Pick<ModelCatalogService, "models" | "model" | "effortChoices" | "resolve">;
  /** Await effects of committed identity changes without invoking a feature. */
  identityCommitted?: (sessionId: string) => Promise<void>;
}

export interface RuntimeSettingsDeps {
  store: SessionStore;
  router: SessionRouter;
  config: Config;
  mutation: ConfigApplyPlan;
  modelCatalog: ModelCatalogService;
  logger: Logger;
  bridgeHub?: BridgeHub;
  identityCommitted: (sessionId?: string) => Promise<void>;
  unregisteredAgentMessage: (id: string, fallback: string) => string;
  persistConfig: (record: SessionRecord, cfg: SessionConfigState) => void;
}


const SAVED_FOR_RESTART =
  "Saved. The controller is restarting, so the agent gets this before its next message.";

/**
 * Immediate session control behind seam-MCP's same-channel addressing gate.
 * The mutation engine receives only the already-resolved target record, so its
 * ordinary caller-derived/self-scope API remains unchanged.
 */
export class RuntimeTransition {
  constructor(private readonly deps: ThreadSessionControlDeps, private readonly settings?: RuntimeSettingsDeps) {}

  static consequence(input: Parameters<typeof detectSessionReset>[0] & { runtimeTouched: boolean; rebuild?: boolean }): "none" | "live-apply" | "reset" | "rebuild" {
    if (input.rebuild) return "rebuild";
    if (detectSessionReset(input).sessionReset) return "reset";
    return input.runtimeTouched ? "live-apply" : "none";
  }

  /** Retire a process with the caller's existing context/reset policy. */
  async retire(sessionId: string, opts?: SessionInvalidationOptions): Promise<void> {
    await this.deps.router.invalidate(sessionId, opts);
  }

  async applyPermissionMode(record: SessionRecord): Promise<void> {
    await this.unlessRestarting(this.settings!.router.applyPermissionMode(record));
  }

  /** A write cut off by this controller's shutdown is no refusal: the change stays saved
   * and goes to the re-attached agent before its next prompt. */
  private async unlessRestarting(write: Promise<void>): Promise<void> {
    try { await write; }
    catch (error) { if (!this.deps.router.detaching) throw error; }
  }

  /** Revert a failed live Fast change without discarding the conversation. */
  async applyLiveFastMode(record: SessionRecord, requested: boolean, previous: boolean, actor: MutationActor,
    runtime?: SessionControlRuntime): Promise<void> {
    if (this.deps.router.detaching) return;
    let live = runtime;
    try {
      live ??= await this.deps.router.getOrStartRuntime(record, undefined, undefined, true);
      await live.setFastMode!(requested);
    } catch (error) {
      if (this.deps.router.detaching) return;
      let rollbackError: string | undefined;
      // A session that was never reached has nothing to put back.
      try { await live?.setFastMode!(previous); }
      catch (cause) { rollbackError = cause instanceof Error ? cause.message : String(cause); }
      const unsaved = this.restoreFastMode(record, previous, actor);
      if (unsaved) rollbackError = [rollbackError, unsaved].filter(Boolean).join("; ");
      if (rollbackError) throw new Error(`${error instanceof Error ? error.message : String(error)}; Fast rollback failed: ${rollbackError}. Actual serving state could not be confirmed.`, { cause: error });
      throw error;
    }
  }

  /** A Fast change that never reached the agent must not stay saved. */
  private restoreFastMode(record: SessionRecord, previous: boolean, actor: MutationActor): string | undefined {
    const reverted = this.applyTargetIdentity(this.deps.store.get(record.id) ?? record, { fastMode: previous }, actor);
    return reverted.ok ? undefined : reverted.error;
  }

  async publishIdentity(record: SessionRecord): Promise<void> { await this.deps.identityCommitted?.(record.id); }

  /** Apply an editor's already-audited selection to the retained runtime. */
  async applySavedSelection(record: SessionRecord, before: ConfigDescription, opts?: { reload?: boolean; keepSessionOnCwdChange?: boolean; restart?: boolean }): Promise<void> {
    const cwdChanged = before.cwd.value !== this.router.describeConfig(record).cwd.value;
    const leaveOfflineReply = this.router.isLeavingOfflineReply?.(record, before.location.value) ?? false;
    await this.unlessRestarting(this.router.transitionWhenIdle(record.id, async keepSessionOnCwdChange => {
      // The move itself settles the attempt before detaching the outgoing process.
      if (opts?.restart && !leaveOfflineReply) await this.retire(record.id);
      await this.router.applySavedRuntimeSelection(this.deps.store.get(record.id) ?? record, before,
        keepSessionOnCwdChange, leaveOfflineReply);
      // `reload` restarts even when a change queued earlier takes this one's place.
    }, { ...opts, reload: opts?.restart || opts?.reload, cwdChanged, leaveOfflineReply }));
  }

  /** Repeat an explicitly selected host that is still waiting for the old reply. */
  async retrySavedMove(record: SessionRecord, destination: string): Promise<boolean> {
    record = this.deps.store.get(record.id) ?? record;
    const source = this.router.waitingOfflineMoveSource?.(record, destination);
    if (!source) return false;
    const saved = this.router.describeConfig(record);
    await this.applySavedSelection(record, { ...saved, location: { ...saved.location, value: source } });
    return true;
  }

  /** Reload commits join the existing transition queue before the next turn. */
  queueSavedSelection(record: SessionRecord, before: ConfigDescription): void {
    this.router.queueRuntimeTransition(record.id, keepSessionOnCwdChange =>
      this.router.applySavedRuntimeSelection(this.deps.store.get(record.id) ?? record, before, keepSessionOnCwdChange),
      { cwdChanged: before.cwd.value !== this.router.describeConfig(record).cwd.value }
    );
  }

  /** Adopt a seeded migration without replacing its context or interrupting a turn. */
  async adoptMigratedSession(target: SessionRecord, selection: {
    agent: string; model: string; effort: string; acpSessionId: string;
  }, actor: MutationActor): Promise<void> {
    const applied = this.applyTargetIdentity(target, {
      agent: selection.agent, model: selection.model, effort: selection.effort || null,
    }, actor);
    if (!applied.ok) throw new Error(applied.error);
    // While the thread still names the old conversation, so its running turn is found.
    await this.router.reattachBusy?.(target.id);
    const current = this.deps.store.get(target.id) ?? target;
    this.deps.store.upsert({ ...current, acpSessionId: selection.acpSessionId, updatedUtc: new Date().toISOString() }, {
      source: "RuntimeTransition.adoptMigratedSession", cause: "attach migrated provider session",
    });
    Object.assign(target, this.deps.store.get(target.id) ?? current);
    const migrated = this.deps.router.describeConfig(target);
    // D10: retire the source only after its prompt; load the seeded target next.
    await this.router.transitionWhenIdle(target.id, async keepSessionOnCwdChange => {
      await this.retire(target.id, { clearAcpSession: false, clearStartFailure: true,
        outgoingSessionId: current.acpSessionId });
      await this.router.applySavedRuntimeSelection(this.deps.store.get(target.id) ?? target, migrated, keepSessionOnCwdChange);
    }, { replacePending: true });
    await this.deps.identityCommitted?.(target.id);
  }


  async setPermission(record: SessionRecord, policy: "always" | "ask" | "deny"): Promise<void> {
    const cfg = this.store.readConfig(record);
    cfg.permissionPolicy = policy;
    delete cfg.autoApprovePermissions;
    this.persistConfig(record, cfg);
    await this.applyPermissionMode(record);
  }

  async applySavedMode(record: SessionRecord, mode: string | undefined): Promise<string> {
    const runtime = this.router.getRuntime(record.id);
    if (!runtime || this.router.detaching || runtime.agentId !== this.router.describeConfig(record).agent.value) {
      return mode ? `Saved mode ${mode} for the next message.` : "Cleared the saved mode for the next message.";
    }
    try {
      return await runtime.applyPermissionMode({ mode }) ?? (mode ? `Applied mode ${mode}.` : "Cleared the saved mode.");
    } catch (error) {
      const action = mode ? `apply mode ${mode}` : "clear the mode";
      return `Could not ${action}. ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async setMode(record: SessionRecord, id: string): Promise<string> {
    const cfg = this.store.readConfig(record);
    cfg.mode = id;
    cfg.modeCarried = { sessionId: record.acpSessionId, modeId: "" };
    this.persistConfig(record, cfg);
    return this.applySavedMode(record, id);
  }

  private get store() { return this.settings!.store; }
  private get router() { return this.deps.router; }
  private get config() { return this.settings!.config; }
  private get configMutation() { return this.settings!.mutation; }
  private get modelCatalog() { return this.settings!.modelCatalog; }
  private get logger() { return this.settings!.logger; }
  private get identityEffects() { return { flush: this.settings!.identityCommitted }; }
  private refuseUnregisteredAgent(id: string, fallback: string) { return this.settings!.unregisteredAgentMessage(id, fallback); }
  private persistConfig(record: SessionRecord, cfg: SessionConfigState): void {
    this.settings!.persistConfig(record, cfg);
  }


  /**
   * Validate a self-migration without mutating the caller's live session. The
   * returned target is embedded in a durable dispatch that executes only after
   * the current turn releases the channel FIFO.
   */
  async prepareSelfMigration(
    target: SessionRecord,
    input: MigrateSelfInput
  ): Promise<PrepareSelfMigrationOutcome> {
    if (input.agent === undefined && input.model === undefined) {
      return { ok: false, error: "Provide at least one of `agent` or `model`." };
    }
    if (!input.manifest.trim()) {
      return { ok: false, error: "`manifest` must be a non-empty string." };
    }

    const before = this.deps.router.describeConfig(target);
    const location = before.location?.value ?? "local";
    const requestedAgent = input.agent?.trim();
    if (input.agent !== undefined && !requestedAgent) {
      return { ok: false, error: "`agent` must be a non-empty string." };
    }
    const nextAgent = requestedAgent ?? before.agent.value;
    // #308: protects migration staging from selecting an agent barred from this
    // channel; deleting it lets a later post-turn migration bypass the rule.
    try {
      this.deps.router.assertAgentAllowedForRecord(target, nextAgent);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const profile = this.deps.router.getProfile(nextAgent, location);
    if (!profile) {
      const fallback = `Unknown agent "${nextAgent}".`;
      return {
        ok: false,
        error: this.deps.router.unregisteredAgentMessage?.(nextAgent, fallback) ?? fallback,
      };
    }

    const agentChanged = nextAgent !== before.agent.value;
    const requestedModel = input.model?.trim();
    if (input.model !== undefined && !requestedModel) {
      return { ok: false, error: "`model` must be a non-empty string." };
    }
    const inherited = this.deps.router.describeConfig(target, { inherit: true, agent: nextAgent, location });
    const inheritSelection = agentChanged && input.model === undefined && input.effort === undefined;
    const requestedTargetModel = requestedModel ?? (agentChanged ? inherited.model.value : before.model.value);
    if (!requestedTargetModel) {
      return {
        ok: false,
        error: `Model catalog for ${nextAgent}@${location} is warming/unavailable.`,
      };
    }
    if (!agentChanged && requestedTargetModel === before.model.value) {
      return {
        ok: false,
        error: "Migration requires a different agent or model; the requested target already matches.",
      };
    }

    const binding = { agentId: nextAgent, location };
    const selection = assessModelSelection(this.deps.modelCatalog, binding, requestedTargetModel);
    if (!selection.allowed) {
      return {
        ok: false,
        error: `Model "${requestedTargetModel}" is unavailable in the cached catalog for ${nextAgent}@${location}.`,
      };
    }
    const catalogModel = selection.model;

    const requestedEffort = normalizeEffort(input.effort);
    if (input.effort !== undefined && !requestedEffort) {
      return { ok: false, error: "`effort` must be a non-empty string or `auto`." };
    }

    const desiredEffort = requestedEffort === "auto"
      ? catalogModel?.effort.selectionDefault
      : requestedEffort ?? (inheritSelection ? inherited.effort.value ?? catalogModel?.effort.selectionDefault : catalogModel?.effort.selectionDefault);
    if (catalogModel && !catalogModel.effort.choices.some((choice) => choice.id === desiredEffort)) {
      return {
        ok: false,
        error: `Effort "${desiredEffort}" is not supported for ${nextAgent}/${catalogModel.id}.`,
      };
    }
    return {
      ok: true,
      ...(selection.verification === "unverified" ? { warnings: [unverifiedModelWarning(selection.id, binding)] } : {}),
      migration: {
        agent: nextAgent,
        model: selection.id,
        effort: desiredEffort,
        previousAgent: before.agent.value,
        previousModel: before.model.value,
        previousSessionId: target.acpSessionId,
        ...(inheritSelection ? { inheritSelection: true } : {}),
      },
    };
  }

  /**
   * Activate a prepared migration after the invoking turn has ended. Any
   * replacement-session or live effort failure restores the exact prior
   * durable record (including its ACP session id) before returning.
   */
  async executeSelfMigration(
    target: SessionRecord,
    prepared: PreparedSelfMigration
  ): Promise<ExecuteSelfMigrationOutcome> {
    const current = this.deps.store.get(target.id);
    if (!current) return { ok: false, error: "Calling session disappeared before migration." };
    const before = this.deps.router.describeConfig(current);
    if (
      before.agent.value !== prepared.previousAgent ||
      before.model.value !== prepared.previousModel ||
      current.acpSessionId !== prepared.previousSessionId
    ) {
      return {
        ok: false,
        error: "Calling session changed after migration was staged; refusing to overwrite newer state.",
      };
    }

    const snapshot: SessionRecord = { ...current };
    const overlayKey = threadPresetKey(current.platform, current.channelRef);
    const overlayBefore = this.deps.mutation.readThreadPresetEntry(overlayKey);
    const requeue = this.deps.router.holdRuntimeTransition(current.id);
    // The restore's reload queues a switch back from a target the thread never ran on.
    // Drop it, and compare against the original settings so a change made meanwhile applies.
    const restoreOverlay = () => {
      const restored = this.deps.mutation.restoreThreadPresetEntry(overlayKey, overlayBefore);
      requeue();
      this.queueSavedSelection(snapshot, before);
      return restored;
    };
    const desiredEffort = prepared.effort;
    const binding = { agentId: prepared.agent, location: before.location.value };
    const warnings: string[] = assessModelSelection(this.deps.modelCatalog, binding, prepared.model).verification === "unverified"
      ? [unverifiedModelWarning(prepared.model, binding)] : [];

    try {
      const staged = this.applyTargetIdentity(
        current,
        {
          ...(prepared.agent !== before.agent.value ? { agent: prepared.agent } : {}),
          ...(prepared.inheritSelection ? { inheritSelection: true } : {
            model: prepared.model, effort: desiredEffort ?? null,
          }),
        },
        { id: null, name: `seam-mcp:self:${current.channelRef}` }
      );
      if (!staged.ok) throw new Error(staged.error);

      const effective = this.deps.router.describeConfig(
        this.deps.store.get(current.id) ?? current
      );
      if (effective.agent.value !== prepared.agent || effective.model.value !== prepared.model) {
        throw new Error(
          `Target is shadowed by configuration: effective ${effective.agent.value}/${effective.model.value}.`
        );
      }

      const forged = await this.forgeFreshSession(current.id, "operator requested self migration");
      const info = forged.runtime.getSessionInfo();
      if (!info?.sessionId) throw new Error("Fresh runtime did not report a session id.");
      const fresh = this.deps.store.get(current.id);
      if (!fresh) throw new Error("Calling session disappeared after migration.");
      // Discord can hold a rename for minutes, so the manifest does not wait for the name.
      void this.deps.identityCommitted?.(fresh.id).catch(err =>
        journal.warn({ err, sessionId: fresh.id }, "thread name publication after self migration failed"));
      return {
        ok: true,
        record: fresh,
        agent: prepared.agent,
        model: prepared.model,
        effort: desiredEffort ?? "auto",
        newSessionId: info.sessionId,
        warnings,
        restoreOverlay,
      };
    } catch (err) {
      // A candidate runtime may already exist. Retire it before restoring the
      // old durable session so no process can keep writing stale target state.
      await this.retire(current.id, { clearStartFailure: true }).catch(() => {});
      const restored = restoreOverlay();
      this.deps.store.upsert(snapshot, {
        source: "RuntimeTransition.commitSelfMigration", cause: `migration rollback: ${err instanceof Error ? err.message : String(err)}`,
      });
      void this.deps.identityCommitted?.(current.id).catch(noticeErr =>
        journal.warn({ err: noticeErr, sessionId: current.id }, "thread name publication after migration rollback failed"));
      return {
        ok: false,
        error: `${err instanceof Error ? err.message : String(err)}${restored.ok ? "" : ` Overlay rollback failed: ${restored.error}`}`,
        cause: err,
      };
    }
  }

  /** Shared write-free selection calculation; never acquires a runtime. */
  async prepareSelection(target: SessionRecord, input: ConfigureThreadInput) {
    const supplied = input.agent !== undefined || input.cwd !== undefined || input.model !== undefined || input.effort !== undefined || input.role !== undefined || input.disableThreadPrefix !== undefined || input.fastMode !== undefined;
    if (!supplied) return { ok: false as const, error: "Provide at least one of agent, cwd, model, effort, role, disableThreadPrefix, or fastMode." };

    const before = this.deps.router.describeConfig(target);
    const previousLocation = before.location?.value ?? "local";
    const previousAgentId = before.agent.value;
    const requestedAgent = input.agent?.trim();
    if (input.agent !== undefined && !requestedAgent) {
      return { ok: false as const, error: "`agent` must be a non-empty string." };
    }
    const parsedAgent = requestedAgent ? parseAgentAtLocation(requestedAgent) : undefined;
    const nextAgentId = parsedAgent?.agentId ?? previousAgentId;
    const location = parsedAgent?.explicit ? parsedAgent.location : previousLocation;
    const locationChanged = location !== previousLocation;
    // #308: protects configure_thread before it persists a barred agent; deleting
    // it makes reconfiguration an immediate bypass of the channel allowlist.
    try {
      this.deps.router.assertAgentAllowedForRecord(target, nextAgentId);
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
    const profile = this.deps.router.getProfile(nextAgentId, location);
    if (!profile) {
      const fallback = `Unknown agent "${nextAgentId}".`;
      return {
        ok: false as const,
        error: this.deps.router.unregisteredAgentMessage?.(nextAgentId, fallback) ?? fallback,
      };
    }

    const agentChanged = nextAgentId !== previousAgentId;
    let cwd: string | null | undefined;
    if (input.cwd !== undefined) {
      const prepared = await this.settings!.mutation.prepareRepoChange(location, input.cwd);
      if (!prepared.ok) return prepared;
      cwd = prepared.cwd;
    }
    const requestedModel = input.model?.trim();
    if (input.model !== undefined && !requestedModel) {
      return { ok: false as const, error: "`model` must be a non-empty string." };
    }
    const inherited = this.deps.router.describeConfig(target, { inherit: true, agent: nextAgentId, location });
    const inheritSelection = agentChanged && input.model === undefined && input.effort === undefined;
    const requestedTargetModel = requestedModel ?? (agentChanged ? inherited.model.value : before.model.value);
    if (!requestedTargetModel) {
      return {
        ok: false as const,
        error: `Model catalog for ${nextAgentId}@${location} is warming/unavailable.`,
      };
    }

    const requestedEffort = normalizeEffort(input.effort);
    if (input.effort !== undefined && !requestedEffort) {
      return { ok: false as const, error: "`effort` must be a non-empty string or `auto`." };
    }
    const selection = assessModelSelection(this.deps.modelCatalog,
      { agentId: nextAgentId, location },
      requestedTargetModel
    );
    // Refuse only a positively retired/unavailable model. Unlisted typed ids
    // keep this registered agent usable and are passed to its provider unchanged.
    if (!selection.allowed) {
      return {
        ok: false as const,
        error: `Model "${requestedTargetModel}" is unavailable in the cached catalog for ${nextAgentId}@${location}.`,
      };
    }
    const catalogModel = selection.model;
    const nextModel = selection.id;
    const modelChanged = nextModel !== before.model.value;
    const effortMechanism = catalogModel?.effort.mechanism;
    const staticEffortValues = catalogModel?.effort.choices.map((choice) => choice.id) ?? [];
    let desiredEffort = requestedEffort === "auto"
      ? catalogModel?.effort.selectionDefault
      : requestedEffort ??
        (inheritSelection ? inherited.effort.value ?? catalogModel?.effort.selectionDefault : (modelChanged || agentChanged)
          ? catalogModel?.effort.selectionDefault
          : normalizeStoredEffort(before.effort.value ?? undefined));
    const requestedRole = input.role?.trim();
    const nextRole = input.role === undefined
      ? undefined
      : !requestedRole || requestedRole.toLowerCase() === "auto"
        ? null
        : requestedRole;
    const nextDisableThreadPrefix = input.disableThreadPrefix
      ?? before.disableThreadPrefix?.value
      ?? false;

    // #37 Fast mode. Eligibility (agent declares it, environment permits it) is
    // a HARD refusal, not a warning: confirming a Fast change that can never
    // apply is exactly the false confirmation this feature must not produce.
    const warnings: string[] = selection.verification === "unverified"
      ? [unverifiedModelWarning(nextModel, { agentId: nextAgentId, location })] : [];
    const eligible = checkFastModeEligibility({
      requested: input.fastMode === true,
      agentId: nextAgentId,
      descriptor: profile.fastMode,
    });
    if (!eligible.ok) return { ok: false as const, error: eligible.error };
    let nextFastMode = input.fastMode ?? before.fastMode?.value ?? false;
    if (nextFastMode && !profile.fastMode) {
      // Inherited-on + agent switched to one without Fast: force it off rather
      // than carrying a flag the new agent can never honor. (An EXPLICIT `true`
      // for such an agent was already refused above.)
      warnings.push(
        `Fast mode was on for this thread but "${nextAgentId}" has no Fast mode; turning it off.`
      );
      nextFastMode = false;
    }
    const fastModeChanged = nextFastMode !== (before.fastMode?.value ?? false);
    // Descriptor policy owns Fast's reset, independently of model application.
    const reset = detectSessionReset({
      previousAgentId,
      nextAgentId,
      locationChanged,
      modelChanged,
      modelApplicationMode: catalogModel?.applicationMode ?? "reload",
      fastModeChanged: fastModeNeedsFreshSession({
        descriptor: profile.fastMode,
        nextFastMode,
        fastModeChanged,
        modelChanged,
        agentChanged,
      }),
    });
    const effortTouched = input.effort !== undefined || modelChanged || agentChanged;
    if (
      catalogModel && desiredEffort &&
      (((effortMechanism === "none" || effortMechanism === "modelBaked") &&
        desiredEffort !== catalogModel.effort.selectionDefault) ||
        !staticEffortValues.includes(desiredEffort))
    ) {
      return {
        ok: false as const,
        error:
          `Effort "${desiredEffort}" is not supported for ${nextAgentId}/${nextModel}. ` +
          `Valid values: ${staticEffortValues.length ? staticEffortValues.join(", ") : "none"}.`,
      };
    }

    const beforeIdentity = identityFromDescription(before);
    const plannedIdentity: ThreadConfigurationIdentity = {
      agent: nextAgentId,
      model: nextModel,
      effort: effortTouched ? desiredEffort ?? "auto" : before.effort.value ?? "auto",
      role: input.role === undefined ? before.role.value ?? "auto" : nextRole ?? "auto",
      disableThreadPrefix: nextDisableThreadPrefix,
      fastMode: nextFastMode,
    };
    const plannedChanges = diffIdentity(beforeIdentity, plannedIdentity);

    return { ok: true as const, before, previousLocation, previousAgentId, parsedAgent, nextAgentId,
      location, locationChanged, profile, agentChanged, cwd, inheritSelection, selection, catalogModel,
      nextModel, modelChanged, effortMechanism, desiredEffort, nextRole, fastModeChanged, reset,
      effortTouched, beforeIdentity, plannedIdentity, plannedChanges, warnings, nextFastMode };
  }

  async configure(
    caller: SessionRecord,
    target: SessionRecord,
    input: ConfigureThreadInput,
    actor: MutationActor = { id: null, name: `seam-mcp:${caller.channelRef}` }
  ): Promise<ConfigureThreadOutcome> {
    const prepared = await this.prepareSelection(target, input);
    if (!prepared.ok) return prepared;
    const { before, previousLocation, parsedAgent, nextAgentId, location, locationChanged, profile,
      agentChanged, cwd, inheritSelection, selection, catalogModel, nextModel, modelChanged,
      effortMechanism, desiredEffort, nextRole, fastModeChanged, reset, effortTouched,
      beforeIdentity, plannedChanges, warnings } = prepared;
    let { nextFastMode } = prepared;
    const repeatDestination = parsedAgent?.explicit && !locationChanged ? location : undefined;
    const withBinding = (outcome: ConfigureThreadSuccess): ConfigureThreadSuccess => {
      const after = this.deps.router.describeConfig(this.deps.store.get(target.id) ?? target);
      const field = (from: string, to: string) => ({ before: from, after: to, changed: from !== to });
      return { ...outcome,
        applied: { ...outcome.applied,
          ...(parsedAgent?.explicit ? { location: after.location.value } : {}),
          ...(input.cwd !== undefined ? { cwd: after.cwd.value } : {}) },
        changes: { ...outcome.changes,
          ...(parsedAgent?.explicit ? { location: field(previousLocation, after.location.value) } : {}),
          ...(input.cwd !== undefined ? { cwd: field(before.cwd.value, after.cwd.value) } : {}) },
        ...(input.cwd !== undefined ? { resetPending: outcome.resetPending ?? false } : {}),
      };
    };

    // A successful set is still useful when it is a no-op: return the complete
    // identity with explicit `(no change)` state and do not perturb the runtime.
    if (
      !plannedChanges.agent.changed &&
      !plannedChanges.model.changed &&
      !plannedChanges.effort.changed &&
      !plannedChanges.role.changed &&
      !plannedChanges.disableThreadPrefix.changed &&
      !plannedChanges.fastMode.changed && !locationChanged && cwd === undefined
    ) {
      const moved = repeatDestination !== undefined && await this.retrySavedMove(target, repeatDestination);
      const threadIdentityUpdated = await this.applyNaming(target);
      return withBinding({
        ok: true,
        verification: selection.verification,
        applied: beforeIdentity,
        changes: plannedChanges,
        sessionReset: moved,
        ...(moved ? { resetReason: "location-switch" as const } : {}),
        runtimeReloaded: false,
        threadIdentityUpdated,
        warnings,
      });
    }

    // Only a Claude Fast change can restore a conversation from the hold. Other requests
    // leave a waiting change alone: applying it can fail them or cancel a parked reply.
    const restartsForFast = fastModeChanged && fastModeNeedsFreshSession(
      { descriptor: profile.fastMode, nextFastMode, fastModeChanged });
    if (restartsForFast && !(repeatDestination !== undefined && this.router.waitingOfflineMoveSource?.(target, repeatDestination))) {
      await this.applyWaiting(target);
    }
    const selectionBefore = locationChanged ? this.captureSelection(target, {
      platform: target.platform, id: target.channelRef, ...(target.parentRef ? { parentId: target.parentRef } : {}),
    }, before, "agent") : undefined;
    const held = this.holdSaved(target);
    const persisted = this.applyTargetIdentity(
      target,
      {
        ...(agentChanged ? { agent: nextAgentId } : {}),
        ...(locationChanged ? { location } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(inheritSelection ? { inheritSelection: true } : {
          ...(modelChanged || agentChanged ? { model: nextModel } : {}),
          ...(effortTouched ? { effort: desiredEffort ?? null } : {}),
        }),
        ...(input.role !== undefined ? { role: nextRole } : {}),
        ...(input.disableThreadPrefix !== undefined
          ? { disableThreadPrefix: input.disableThreadPrefix }
          : {}),
        ...(fastModeChanged ? { fastMode: nextFastMode } : {}),
      },
      actor
    );
    if (!persisted.ok) return persisted;
    if (locationChanged) {
      try {
        this.router.planRuntimeSpawn(this.deps.store.get(target.id) ?? target);
        this.router.bindRecordLocation(this.deps.store.get(target.id) ?? target, location);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        const rolled = selectionBefore!.rollback(error);
        this.router.bindRecordLocation(this.deps.store.get(target.id) ?? target, previousLocation);
        return { ok: false, error: error + (rolled.acpRestored ? ""
          : " Previous ACP session was not restored because the effective agent/model/location no longer match.") };
      }
    }
    held.saved();
    const currentSelection = this.deps.store.get(target.id) ?? target;
    const repeatedMove = repeatDestination !== undefined && await this.retrySavedMove(currentSelection, repeatDestination);
    const running = !repeatedMove && await this.router.reattachBusy?.(target.id);
    const needsIdle = reset.sessionReset ||
      (modelChanged && (catalogModel?.applicationMode ?? "reload") === "reload") ||
      (plannedChanges.effort.changed && (!catalogModel || effortMechanism === "meta" ||
        effortMechanism === "spawnArgs" || desiredEffort === undefined));
    if (repeatedMove || (needsIdle && (running || this.router.getRuntime(target.id)?.busy))) {
      if (!repeatedMove) await this.applySavedSelection(currentSelection, before);
      const current = this.deps.store.get(target.id) ?? currentSelection;
      const moveApplied = repeatedMove || (locationChanged && !this.router.hasPendingRuntimeTransition(target.id));
      const threadIdentityUpdated = await this.applyNaming(current);
      if (!moveApplied) warnings.push(this.router.offlineWaitNote(current) ?? "Settings saved; applies when the current reply finishes.");
      return withBinding({ ok: true, verification: selection.verification,
        applied: identityFromDescription(this.deps.router.describeConfig(current)),
        changes: plannedChanges, sessionReset: moveApplied,
        ...(moveApplied ? { resetReason: repeatedMove ? "location-switch" : reset.resetReason } : { resetPending: true }),
        runtimeReloaded: false, threadIdentityUpdated, warnings });
    }
    const cwdChanged = before.cwd.value !== this.deps.router.describeConfig(currentSelection).cwd.value;
    if (input.cwd !== undefined && !agentChanged && !locationChanged && !fastModeChanged
      && (cwdChanged || (!modelChanged && !plannedChanges.effort.changed))) {
      const wasBusy = running === true || this.router.getRuntime(target.id)?.busy === true;
      await this.applySavedSelection(currentSelection, before);
      const current = this.deps.store.get(target.id) ?? currentSelection;
      const sessionReset = cwdChanged && Boolean(target.acpSessionId) && !current.acpSessionId;
      const threadIdentityUpdated = await this.applyNaming(current);
      const effectiveIdentity = identityFromDescription(this.deps.router.describeConfig(current));
      return withBinding({ ok: true, verification: selection.verification,
        applied: effectiveIdentity, changes: diffIdentity(beforeIdentity, effectiveIdentity),
        sessionReset, ...(sessionReset ? { resetReason: "cwd-switch" as const } : {}),
        resetPending: cwdChanged && wasBusy && Boolean(current.acpSessionId),
        runtimeReloaded: false, threadIdentityUpdated, warnings });
    }

    const onlyNaming = (input.role !== undefined || input.disableThreadPrefix !== undefined)
      && input.agent === undefined
      && input.model === undefined
      && input.effort === undefined
      && !fastModeChanged;
    if (onlyNaming) {
      const current = this.deps.store.get(target.id);
      if (!current) return { ok: false, error: "Target session disappeared after configuration." };
      const threadIdentityUpdated = await this.applyNaming(current);
      const effectiveIdentity = identityFromDescription(this.deps.router.describeConfig(current));
      return withBinding({
        ok: true,
        verification: selection.verification,
        applied: effectiveIdentity,
        changes: diffIdentity(beforeIdentity, effectiveIdentity),
        sessionReset: false,
        runtimeReloaded: false,
        threadIdentityUpdated,
        warnings,
      });
    }

    let runtime: SessionControlRuntime;
    let runtimeReloaded = false;
    let newSessionId: string | undefined;
    // Set when a Fast enable that did not take made us throw the replacement
    // session away — the reported session id would otherwise be a dead id.
    let discardedSession = false;
    let keptConversation = false;
    let replacedMissing = false;
    const missingNotice = "The saved conversation was missing, so a fresh conversation was started without the earlier context.";
    // A later failure must still say the conversation was replaced.
    const lead = () => replacedMissing ? `${missingNotice} ` : "";
    const rethrow = (error: Error): never => { if (replacedMissing) error.message = lead() + error.message; throw error; };
    // A start applies the saved effort but attaching to a running agent does not, so ask the agent.
    const agentHasEffort = () => {
      const option = catalogModel?.effort.mechanism === "configOption" ? catalogModel.effort : undefined;
      if (!option?.configId || !desiredEffort) return false;
      const raw = option.choices.find(choice => choice.id === desiredEffort)?.raw ?? desiredEffort;
      return runtime?.getConfigCurrentValue?.(option.configId) === raw;
    };
    // Puts back the saved settings the agent did not take. Returns what to add to the error if that fails.
    const restoreUnsent = (settings: readonly SavedSetting[]): string => {
      // A new agent, location or folder stays saved, with the settings chosen for it.
      if (agentChanged || locationChanged || cwdChanged) return "";
      const unsent = agentHasEffort() ? settings.filter(setting => setting !== "effort") : settings;
      const unsaved = held.restore(unsent, reset.sessionReset);
      return unsaved ? `; the saved settings could not be restored: ${unsaved}` : "";
    };
    const putBack = (error: unknown, settings: readonly SavedSetting[]): unknown => {
      const unsaved = restoreUnsent(settings);
      if (unsaved && error instanceof Error) error.message += unsaved;
      return error;
    };
    // Cut off by our own shutdown, the change stays saved. One that replaces the
    // conversation is still put back, so the conversation is not lost.
    const cutByRestart = () => this.deps.router.detaching && !reset.sessionReset;
    const savedForRestart = async () => {
      const current = this.deps.store.get(target.id) ?? target;
      const threadIdentityUpdated = await this.applyNaming(current);
      const applied = identityFromDescription(this.deps.router.describeConfig(current));
      return withBinding({ ok: true as const, verification: selection.verification,
        applied, changes: diffIdentity(beforeIdentity, applied), sessionReset: false,
        runtimeReloaded: false, threadIdentityUpdated, warnings: [...warnings, SAVED_FOR_RESTART] });
    };

    try {
      if (reset.sessionReset) {
        const forged = await this.forgeFreshSession(target.id, `configuration requires ${reset.resetReason}`);
        runtime = forged.runtime;
        newSessionId = runtime.getSessionInfo()?.sessionId;
      } else if (
        modelChanged && (catalogModel?.applicationMode ?? "reload") === "reload"
      ) {
        await this.retire(target.id, { clearAcpSession: false });
        const current = this.deps.store.get(target.id);
        if (!current) return { ok: false, error: "Target session disappeared while reloading model." };
        ({ runtime, replacedMissing } = await this.startOrReplaceMissing(current));
        runtimeReloaded = true;
      } else if (
        plannedChanges.effort.changed &&
        (!catalogModel || effortMechanism === "meta" ||
          effortMechanism === "spawnArgs" ||
          desiredEffort === undefined)
      ) {
        // Meta/spawn effort is consumed while creating or loading the runtime,
        // not via set_config_option. `auto` likewise requires a reload to remove
        // a previously-live config option. Preserve the ACP session and context.
        await this.retire(target.id, { clearAcpSession: false });
        const current = this.deps.store.get(target.id);
        if (!current) return { ok: false, error: "Target session disappeared while reloading effort." };
        ({ runtime, replacedMissing } = await this.startOrReplaceMissing(current));
        runtimeReloaded = true;
      } else {
        const current = this.deps.store.get(target.id) ?? target;
        ({ runtime, replacedMissing } = await this.startOrReplaceMissing(current));
        if (modelChanged) {
          const selection = this.deps.modelCatalog.resolve(
            { agentId: nextAgentId, location },
            { model: nextModel, effort: desiredEffort }
          );
          await runtime.setModel(selection.raw.model, { effort: selection.raw.effort }).catch(rethrow);
        }
      }
    } catch (error) {
      if (cutByRestart()) return savedForRestart();
      const failure = putBack(error, ["model", "effort", "fastMode"]);
      // With no conversation to put back, Fast would stay on and bill the next message.
      const saved = this.deps.store.get(target.id) ?? target;
      if (restartsForFast && nextFastMode && this.deps.router.describeConfig(saved).fastMode.value) {
        const off = this.applyTargetIdentity(saved, { fastMode: false }, actor);
        if (!off.ok && failure instanceof Error) failure.message += `; Fast could not be turned off: ${off.error}`;
      }
      if (locationChanged && error instanceof BridgeUnreachableError) {
        const current = this.deps.store.get(target.id) ?? saved;
        const applied = identityFromDescription(this.deps.router.describeConfig(current));
        const threadIdentityUpdated = await this.applyNaming(current);
        return withBinding({ ok: true, verification: selection.verification,
          applied, changes: diffIdentity(beforeIdentity, applied), sessionReset: !current.acpSessionId,
          resetReason: reset.resetReason, runtimeReloaded: false, runtimeUnavailable: true,
          threadIdentityUpdated, warnings: [...warnings, error.message] });
      }
      throw failure;
    }

    if (replacedMissing) warnings.push(missingNotice);
    const sessionReset = reset.sessionReset || replacedMissing;

    const fallbackNotice = runtime.getLastModelFallbackNotice?.();
    if (fallbackNotice && (modelChanged || runtimeReloaded || reset.sessionReset)) warnings.push(fallbackNotice);

    if (fastModeChanged && profile.fastMode?.applicationMode === "live" && !reset.sessionReset) {
      try { await this.applyLiveFastMode(this.deps.store.get(target.id) ?? target, nextFastMode, before.fastMode.value, actor, runtime); }
      catch (error) {
        return { ok: false, error: lead() + (error instanceof Error ? error.message : String(error))
          + restoreUnsent(["effort", "fastMode"]) };
      }
      if (nextFastMode) warnings.push(fastModeCostWarning(profile.fastMode));
      if (cutByRestart()) return savedForRestart();
    }

    // Config-option agents may advertise a model-dependent subset. Validate
    // against the live session before claiming success. Claude never enters
    // this branch: its effort is `_meta` and was applied by the reload above.
    if (catalogModel && effortTouched && desiredEffort && effortMechanism === "configOption") {
      const configId = catalogModel.effort.configId;
      // A refused level left saved would be refused again at every start.
      const refuse = (error: string) => ({ ok: false as const,
        error: lead() + error + (reset.sessionReset ? "" : restoreUnsent(["effort"])) });
      if (!configId) return refuse(`Catalog is missing the config id for ${nextAgentId}/${nextModel}.`);
      const rawEffort = this.deps.modelCatalog.resolve(
        { agentId: nextAgentId, location },
        { model: nextModel, effort: desiredEffort }
      ).raw.effort;
      const liveValues = runtime.getConfigSelectValues(configId);
      // A re-attached agent has listed nothing yet, so send it and let the agent answer.
      if (!rawEffort || !liveValues.length || liveValues.includes(rawEffort)) {
        if (!reset.sessionReset || plannedChanges.effort.changed) {
          if (rawEffort) {
            try {
              await runtime.setConfigOption(configId, rawEffort);
            } catch (error) {
              if (cutByRestart()) return savedForRestart();
              // A fresh session already runs the saved model, so only a live one is put back.
              if (!reset.sessionReset) putBack(error, ["effort"]);
              rethrow(error as Error);
            }
          }
        }
      } else {
        return refuse(
          `Runtime/catalog drift: effort "${desiredEffort}" is not advertised by the live ` +
          `${nextAgentId}/${nextModel} session. Valid runtime values: ${liveValues.join(", ")}.`);
      }
    }

    // Verify Fast on every fresh session; support can change with the model.
    if (reset.sessionReset && nextFastMode) {
      const settled = settleFastMode({
        outcome: runtime.getFastModeOutcome?.(),
        agentId: nextAgentId,
        model: nextModel,
        advertised: runtime.getConfigSelectValues(profile.fastMode?.configId ?? FAST_MODE_CONFIG_ID),
        configId: profile.fastMode?.configId,
      });
      if (!settled.ok) {
        warnings.push(settled.refusal);
        let retireFailure: string | undefined;
        const sameBinding = !agentChanged && !locationChanged && !cwdChanged;
        if (settled.retireSession) {
          // Discard a fresh session whose Fast state could not be confirmed.
          try {
            await this.retire(target.id, { clearAcpSession: true,
              bindingChange: { source: "RuntimeTransition.configure", cause: settled.refusal } });
            discardedSession = true;
          } catch (err) {
            retireFailure = err instanceof Error ? err.message : String(err);
          }
        }
        // The discarded session never took over, so the change goes back.
        // A new agent, location or folder stays saved.
        if (discardedSession && sameBinding) {
          const unsaved = held.restore(["model", "effort", "fastMode"], true);
          if (unsaved) warnings.push(`The saved settings could not be restored: ${unsaved}`);
          keptConversation = Boolean(held.sessionId)
            && this.deps.store.get(target.id)?.acpSessionId === held.sessionId;
        }
        if (keptConversation) {
          warnings.push("Model, effort and Fast are unchanged, and the conversation is kept.");
        } else {
          const reverted = this.applyTargetIdentity(
            this.deps.store.get(target.id) ?? target,
            { fastMode: false },
            actor
          );
          // A failed retirement must not confirm Fast is off.
          if (retireFailure !== undefined) return { ok: false, error: fastModeRetirementFailure(retireFailure) };
          if (!reverted.ok) return reverted;
          nextFastMode = false;
          if (discardedSession) warnings.push("The next turn starts a clean session with Fast off.");
        }
      } else {
        warnings.push(fastModeCostWarning(profile.fastMode));
      }
    }

    const current = this.deps.store.get(target.id);
    if (!current) return { ok: false, error: "Target session disappeared after configuration." };
    const threadIdentityUpdated = await this.applyNaming(current);
    const effectiveIdentity = identityFromDescription(this.deps.router.describeConfig(current),
      inheritSelection ? catalogModel?.effort.selectionDefault : undefined);
    const changes = diffIdentity(beforeIdentity, effectiveIdentity);
    return withBinding({
      ok: true,
      verification: selection.verification,
      applied: effectiveIdentity,
      changes,
      sessionReset: sessionReset && !keptConversation,
      ...(reset.resetReason && !keptConversation ? { resetReason: reset.resetReason } : {}),
      ...(sessionReset &&
      !discardedSession &&
      (newSessionId ?? runtime.getSessionInfo()?.sessionId)
        ? { newSessionId: newSessionId ?? runtime.getSessionInfo()!.sessionId }
        : {}),
      runtimeReloaded,
      threadIdentityUpdated,
      warnings,
    });
  }

  /**
   * Make a cross-thread set authoritative at the thread layer (so channel and
   * thread presets cannot silently shadow it), then mirror it into the session
   * record so legacy capability/status reads remain honest.
   */
  private applyTargetIdentity(
    target: SessionRecord,
    changes: TargetIdentityChanges,
    actor: MutationActor
  ): { ok: true } | { ok: false; error: string } {
    return new ConfigApplyPlan({ mutation: this.deps.mutation, store: this.deps.store }).applyTargetIdentity(
      target, changes, actor, this.router.describeConfig(target).agent.value);
  }

  /** Apply a change left waiting by a finished reply, so a hold records the
   * conversation of the agent and host now saved. A running reply still finishes first. */
  async applyWaiting(target: SessionRecord): Promise<void> {
    if (this.router.getRuntime(target.id)?.busy) return;
    await this.router.applyPendingRuntimeTransition(target.id);
    Object.assign(target, this.deps.store.get(target.id) ?? target);
  }

  /** The saved model, effort and Fast around one change, so one the agent never got does not stay saved. */
  holdSaved(target: SessionRecord) {
    const key = threadPresetKey(target.platform, target.channelRef);
    const row = () => this.deps.store.get(target.id) ?? target;
    const read = () => ({
      preset: (this.deps.mutation.readThreadPresetEntry(key) ?? {}) as SavedValues,
      config: { ...this.deps.store.readConfig(row()) } as SavedValues,
    });
    const sessionId = row().acpSessionId;
    const described = this.deps.router.describeConfig(row());
    const before = read();
    let written = before;
    return {
      /** The conversation the thread had before the change. */
      sessionId,
      saved: () => { written = read(); },
      /** Returns why the settings could not be put back, if they could not. */
      restore: (settings: readonly SavedSetting[], sessionCleared: boolean): string | undefined => {
        // With no conversation yet, the choice is kept for the thread's first start.
        if (!sessionId) return undefined;
        const now = read();
        const preset = revertSaved(now.preset, before.preset, written.preset, settings);
        const overlay = this.deps.mutation.restoreThreadPresetEntry(key, Object.keys(preset).length ? preset : undefined);
        if (!overlay.ok) return overlay.error;
        const config = revertSaved(now.config, before.config, written.config,
          settings.flatMap(setting => CONFIG_KEYS[setting])) as SessionConfigState;
        this.deps.store.upsert({ ...row(), configJson: this.deps.store.writeConfig(config), updatedUtc: new Date().toISOString() });
        // A newer agent, model or location keeps its own conversation.
        const restored = this.deps.router.describeConfig(row());
        if (sessionCleared && (["agent", "model", "location"] as const).every(field => restored[field].value === described[field].value)) {
          this.deps.store.compareAndSwapAcpSession(target.id, "", sessionId,
            { source: "RuntimeTransition.holdSaved", cause: "change did not reach the agent" });
        }
        return undefined;
      },
    };
  }

  private captureSelection(record: SessionRecord, channel: ChannelRef, describedBefore: ConfigDescription, kind: "agent" | "model") {
    const sessionBefore = { ...(this.store.get(record.id) ?? record) };
    const overlayBefore = this.configMutation.readThreadPresetEntry(threadPresetKey(channel.platform, channel.id));
    const originalEffective = {
      agent: describedBefore.agent.value,
      model: describedBefore.model.value,
      location: describedBefore.location.value,
    };
    const requeue = this.router.holdRuntimeTransition(record.id);

    const rollback = (cause: string): { acpRestored: boolean } => {
      const overlayRestored = this.configMutation.restoreThreadPresetEntry(
        threadPresetKey(channel.platform, channel.id),
        overlayBefore
      );
      requeue();
      this.queueSavedSelection(sessionBefore, describedBefore);
      this.store.upsert({ ...sessionBefore, updatedUtc: new Date().toISOString() });
      const now = this.store.get(sessionBefore.id) ?? sessionBefore;
      const described = this.router.describeConfig(now);
      const canRestoreAcp =
        Boolean(sessionBefore.acpSessionId) &&
        described.agent.value === originalEffective.agent &&
        described.model.value === originalEffective.model &&
        described.location.value === originalEffective.location;
      this.store.upsert({ ...now, acpSessionId: canRestoreAcp ? sessionBefore.acpSessionId : "", updatedUtc: new Date().toISOString() }, {
        source: "RuntimeTransition.captureSelection.rollback", cause: `${kind} selection rollback: ${cause}`,
      });
      if (canRestoreAcp) return { acpRestored: true };
      if (!overlayRestored.ok) {
        this.logger.warn(
          { err: overlayRestored.error, threadId: channel.id },
          `${kind}-switch overlay rollback failed; ACP id left cleared`
        );
      }
      return { acpRestored: false };
    };
    return { sessionBefore, rollback };
  }

  async applyModelChange(channel: ChannelRef, record: SessionRecord, id: string, actor: MutationActor, respond: (message: string) => Promise<void>): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    let warnings: string[] = [];
    const fail = async (error: string): Promise<{ ok: false; error: string }> => {
      const message = error.startsWith("Could not") ? error : `Could not set model: ${error}`;
      await respond(`${message}${warnings.length ? `\n${warnings.join("\n")}` : ""}`);
      return { ok: false, error };
    };

    record = this.store.get(record.id) ?? record;
    const describedBefore = this.router.describeConfig(record);
    const binding = {
      agentId: describedBefore.agent.value,
      location: describedBefore.location.value,
    };
    const selection = assessModelSelection(this.modelCatalog, binding, id);
    if (!selection.allowed) {
      return fail(
        `model ${JSON.stringify(id)} is unavailable in the cached catalog for ${binding.agentId}@${binding.location}`
      );
    }
    const selected = selection.model;
    const canonicalId = selection.id;
    const defaultEffort = selected?.effort.selectionDefault;
    const current = describedBefore.model.value;
    warnings = typedModelWarnings(this.modelCatalog, binding, canonicalId, channel.platform);
    if (canonicalId === current) {
      await this.identityEffects.flush(record.id);
      const message = `🧠 Model already set to \`${canonicalId}\` (no change).${warnings.length ? `\n${warnings.join("\n")}` : ""}`;
      await respond(message);
      return { ok: true, message };
    }

    const { rollback } = this.captureSelection(record, channel, describedBefore, "model");

    const mismatchSuffix = (rolled: { acpRestored: boolean }): string =>
      rolled.acpRestored
        ? ""
        : " Previous ACP session was not restored because the effective model no longer matches.";

    try {
      const live = this.store.get(record.id) ?? record;
      const cfg = this.store.readConfig(live);
      cfg.model = canonicalId;
      cfg.reasoningEffort = defaultEffort;
      delete cfg.lastContextUsage;
      this.store.upsert({
        ...live,
        configJson: this.store.writeConfig(cfg),
        updatedUtc: new Date().toISOString(),
      });

      const overlay = this.configMutation.applyThreadOverlay({
        threadId: channel.id,
        ...(channel.platform !== "discord" ? { platform: channel.platform } : {}),
        ...(channel.parentId ? { parentRef: channel.parentId } : {}),
        changes: { model: canonicalId, effort: defaultEffort ?? null },
        actor,
      });
      if (!overlay.ok) {
        const rolled = rollback(overlay.error);
        this.logger.warn(
          { err: overlay.error, threadId: channel.id },
          "thread model overlay write failed; mutation rolled back"
        );
        return fail(`${overlay.error}${mismatchSuffix(rolled)}`);
      }

      const verified = this.store.get(live.id) ?? live;
      const described = this.router.describeConfig(verified);
      const spawn = this.router.planRuntimeSpawn(verified);
      if (described.model.value !== canonicalId || spawn.model !== (selected?.runtimeId ?? canonicalId)) {
        const rolled = rollback("effective configuration did not match the requested model");
        return fail(
          `the effective configuration did not match the requested model.${mismatchSuffix(rolled)}`
        );
      }

      let message: string;
      const effortDescription = defaultEffort === undefined ? "" : ` with effort \`${defaultEffort}\``;
      await this.applySavedSelection(verified, describedBefore);
      if (this.router.hasPendingRuntimeTransition(verified.id)) {
        message = this.router.offlineWaitNote(verified)
          ?? `🧠 Model saved as \`${canonicalId}\`${effortDescription}; applies when the current reply finishes.`;
      } else {
        message = `🧠 Model will be \`${canonicalId}\`${effortDescription} on the next turn${selected?.applicationMode === "live" ? "" : " (session respawn)"}.`;
      }
      if (warnings.length) message += `\n${warnings.join("\n")}`;

      await this.identityEffects.flush(record.id);
      await respond(message);
      return { ok: true, message };
    } catch (err) {
      const rolled = rollback(err instanceof Error ? err.message : String(err));
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.warn({ err, threadId: channel.id }, "model switch threw; mutation rolled back");
      return fail(`${detail}${mismatchSuffix(rolled)}`);
    }
  }

  async applyAgentChange(channel: ChannelRef, record: SessionRecord, id: string, actor: MutationActor, respond: (message: string) => Promise<void>): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    const parsed = parseAgentAtLocation(id);
    const fail = async (error: string): Promise<{ ok: false; error: string }> => {
      await respond(error.startsWith("Could not") ? error : `Could not switch agent: ${error}`);
      return { ok: false, error };
    };
    // Re-read after picker latency (or any concurrent command) so the write is
    // constructed from the live row, not the pre-picker snapshot.
    record = this.store.get(record.id) ?? record;
    const describedBefore = this.router.describeConfig(record);
    const currentLocation = resolveThreadLocation(this.config, channel.id);
    const nextLocation = parsed.explicit ? parsed.location : currentLocation;
    const profile = this.router.getProfile(parsed.agentId, nextLocation);
    if (!profile) {
      return fail(
        this.refuseUnregisteredAgent(parsed.agentId, `Unknown agent \`${parsed.agentId}\` at \`${nextLocation}\`.`)
      );
    }
    const sameAgent = describedBefore.agent.value === parsed.agentId;
    const sameLocation = currentLocation === nextLocation;
    if (sameAgent && sameLocation) {
      const moved = parsed.explicit && await this.retrySavedMove(record, nextLocation);
      await this.identityEffects.flush(record.id);
      const msg = moved
        ? `🤖 Agent switched to \`${formatAgentAtLocation(parsed.agentId, nextLocation)}\`. Next message will start a fresh session.`
        : `Agent is already \`${formatAgentAtLocation(parsed.agentId, nextLocation)}\`.`;
      await respond(msg);
      return { ok: true, message: msg };
    }

    const { rollback } = this.captureSelection(record, channel, describedBefore, "agent");

    try {
      const live = this.store.get(record.id) ?? record;
      const cfg = this.store.readConfig(live);
      const nextBinding = { agentId: parsed.agentId, location: nextLocation };
      const inherited = this.router.describeConfig(record, { inherit: true, agent: parsed.agentId, location: nextLocation });
      if (!sameAgent) {
        clearSavedMode(cfg);
        delete cfg.model;
        delete cfg.reasoningEffort;
        delete cfg.lastContextUsage;
      }
      const intendedModel = sameAgent ? describedBefore.model.value : inherited.model.value;
      const intendedEntry = this.modelCatalog.model(nextBinding, intendedModel);
      if (!intendedEntry) {
        throw new Error(`model ${intendedModel} is unavailable in the cached catalog for ${parsed.agentId}@${nextLocation}`);
      }
      const intendedSelection = this.modelCatalog.resolve(nextBinding, {
        model: intendedModel,
        effort: (sameAgent ? describedBefore.effort.value : inherited.effort.value) ?? undefined,
      });
      this.store.upsert({
        ...live,
        agentId: parsed.agentId,
        configJson: this.store.writeConfig(cfg),
        updatedUtc: new Date().toISOString(),
      });

      if (!sameLocation) {
        const written = this.configMutation.applyThreadLocation({
          threadId: channel.id,
          ...(channel.platform !== "discord" ? { platform: channel.platform } : {}),
          ...(channel.parentId ? { parentRef: channel.parentId } : {}),
          location: nextLocation,
          actor,
        });
        if (!written.ok) {
          const rolled = rollback(written.error);
          const suffix = rolled.acpRestored
            ? ""
            : " Previous ACP session was not restored because the effective agent/model/location no longer match.";
          return fail(`${written.error}${suffix}`);
        }
      }

      const overlay = this.configMutation.applyThreadOverlay({
        threadId: channel.id,
        ...(channel.platform !== "discord" ? { platform: channel.platform } : {}),
        ...(channel.parentId ? { parentRef: channel.parentId } : {}),
        changes: {
          agent: parsed.agentId,
          ...(!sameAgent ? { model: null, effort: null } : {}),
        },
        actor,
      });
      if (!overlay.ok) {
        const rolled = rollback(overlay.error);
        const suffix = rolled.acpRestored
          ? ""
          : " Previous ACP session was not restored because the effective agent/model/location no longer match.";
        this.logger.warn(
          { err: overlay.error, threadId: channel.id },
          "thread agent overlay write failed; mutation rolled back"
        );
        return fail(`${overlay.error}${suffix}`);
      }

      const verified = this.store.get(live.id) ?? live;
      const described = this.router.describeConfig(verified);
      const spawn = this.router.planRuntimeSpawn(verified);
      if (
        described.agent.value !== parsed.agentId ||
        described.model.value !== intendedModel ||
        spawn.agentId !== parsed.agentId ||
        spawn.model !== intendedSelection.raw.model ||
        spawn.effort !== intendedSelection.raw.effort
      ) {
        const rolled = rollback("effective configuration did not match the requested agent/model/location");
        const suffix = rolled.acpRestored
          ? ""
          : " Previous ACP session was not restored because the effective agent/model/location no longer match.";
        return fail(
          `the effective configuration did not match the requested selection ` +
          `(wanted ${parsed.agentId}@${nextLocation}/${intendedModel}/${intendedSelection.normalized.effort}; ` +
          `got ${described.agent.value}@${described.location.value}/${described.model.value}/` +
          `${described.effort.value ?? "default"}, runtime ${spawn.agentId}/${spawn.model}/${spawn.effort ?? "default"}).${suffix}`
        );
      }

      const repeatedMove = parsed.explicit && sameLocation && await this.retrySavedMove(verified, nextLocation);
      if (!repeatedMove) await this.applySavedSelection(verified, describedBefore);
      this.router.bindRecordLocation(verified, nextLocation);
      await this.identityEffects.flush(record.id);
      const at = formatAgentAtLocation(parsed.agentId, nextLocation);
      const message = this.router.hasPendingRuntimeTransition(verified.id)
        ? this.router.offlineWaitNote(verified)
          ?? `🤖 Agent saved as \`${at}\` (${profile.displayName}), model \`${intendedModel}\`; applies when the current reply finishes.`
        : `🤖 Agent switched to \`${at}\` (${profile.displayName}), model \`${intendedModel}\`. Next message will start a fresh session.`;
      await respond(message);
      return { ok: true, message };
    } catch (err) {
      const rolled = rollback(err instanceof Error ? err.message : String(err));
      const detail = err instanceof Error ? err.message : String(err);
      const suffix = rolled.acpRestored
        ? ""
        : " Previous ACP session was not restored because the effective agent/model/location no longer match.";
      this.logger.warn({ err, threadId: channel.id }, "agent switch threw; mutation rolled back");
      return fail(`${detail}${suffix}`);
    }
  }

  async applyEffortChange(
    record: SessionRecord,
    level: string
  ): Promise<void> {
    const before = this.router.describeConfig(this.store.get(record.id) ?? record);
    const cfg = this.store.readConfig(record);
    cfg.reasoningEffort = level;
    this.persistConfig(record, cfg);
    const overlay = this.configMutation.applyThreadOverlay({
      threadId: record.channelRef,
      ...(record.platform !== "discord" ? { platform: record.platform } : {}),
      ...(record.parentRef ? { parentRef: record.parentRef } : {}),
      changes: { effort: level },
      actor: { id: null, name: null },
    });
    if (!overlay.ok) {
      this.logger.warn(
        { err: overlay.error, threadId: record.channelRef },
        "thread effort overlay write failed"
      );
    }
    await this.applySavedSelection(this.store.get(record.id) ?? record, before);
    await this.identityEffects.flush(record.id);
  }

  async reset(target: SessionRecord,
    maintenance?: { messageId: string; originalAcpSessionId: string; waitForBridge?: (location: string) => Promise<void> }
  ): Promise<ResetThreadSessionOutcome> {
    const before = this.deps.router.describeConfig(target);
    const previous = this.deps.store.get(target.id) ?? target;
    let forged;
    try {
      if (maintenance?.waitForBridge) await maintenance.waitForBridge(before.location.value);
      forged = await this.forgeFreshSession(target.id, "operator requested fresh session reset", undefined, maintenance?.messageId);
    } catch (error) {
      if (error instanceof DispatchSuspendedError && error.suspension === "shutdown") throw error;
      const cause = error instanceof Error ? error.message : String(error);
      const restored = this.deps.store.compareAndSwapAcpSession(target.id, "", maintenance?.originalAcpSessionId ?? previous.acpSessionId,
        { source: "RuntimeTransition.reset", cause: `fresh reset failed: ${cause}` });
      journal.warn({ sessionId: target.id, previousAcpSessionId: previous.acpSessionId, cause, restored },
        restored ? "fresh session replacement failed; restored previous binding"
          : "fresh session replacement failed; retained current binding");
      throw error;
    }
    const sessionId = forged.runtime.getSessionInfo()?.sessionId;
    if (!sessionId) return { ok: false, error: "Fresh runtime did not report a session id." };
    await this.deps.identityCommitted?.(target.id);
    return {
      ok: true,
      sessionReset: true,
      newSessionId: sessionId,
      agent: before.agent.value,
      model: before.model.value,
    };
  }

  /** Load the saved conversation between turns. As at turn start, replace it
   * only when the load reports it missing; any other failure keeps it. */
  private async startOrReplaceMissing(
    record: SessionRecord
  ): Promise<{ runtime: SessionControlRuntime; replacedMissing: boolean }> {
    try {
      return { runtime: await this.deps.router.getOrStartRuntime(record, undefined, undefined, true),
        replacedMissing: false };
    } catch (error) {
      if (readErrorClassification(error)?.errorKind !== "session_gone") throw error;
      journal.warn({ err: error, sessionId: record.id, lostSessionId: record.acpSessionId },
        "saved session is gone; recovering with fresh context");
      // Not an operator replacement; only the start-failure cooldown is cleared.
      const { runtime } = await this.forgeFreshSession(record.id, "saved session is missing",
        { clearStartFailure: true });
      return { runtime, replacedMissing: true };
    }
  }

  private async forgeFreshSession(
    sessionId: string, cause: string,
    invalidation: SessionInvalidationOptions = { operatorIntent: "replace-session" },
    maintenanceCommandId?: string
  ): Promise<{ record: SessionRecord; runtime: SessionControlRuntime }> {
    await this.retire(sessionId, invalidation);
    const current = this.deps.store.get(sessionId);
    if (!current) throw new Error("Target session disappeared while resetting.");
    this.deps.store.upsert({
      ...current,
      acpSessionId: "",
      updatedUtc: new Date().toISOString(),
    }, { source: "RuntimeTransition.forgeFreshSession", cause,
      ...(maintenanceCommandId ? { spaceMaintenance: { messageId: maintenanceCommandId, phase: "reset-cleared" } } : {}) });
    const fresh = this.deps.store.get(sessionId);
    if (!fresh) throw new Error("Target session disappeared while forging its replacement.");
    try {
      const runtime = await this.deps.router.getOrStartRuntime(fresh, undefined, undefined, true, ...(maintenanceCommandId ? [maintenanceCommandId] : []));
      return { record: fresh, runtime };
    } catch (error) {
      journal.warn({ sessionId, previousAcpSessionId: current.acpSessionId,
        cause: error instanceof Error ? error.message : String(error) }, "fresh session replacement failed");
      throw error;
    }
  }

  private async applyNaming(record: SessionRecord): Promise<boolean> {
    await this.deps.identityCommitted?.(record.id);
    return this.deps.store.get(record.id)?.namePrefix != null;
  }
}

type SavedValues = Record<string, unknown>;
type SavedSetting = "model" | "effort" | "fastMode";
const CONFIG_KEYS: Record<SavedSetting, string[]> = {
  model: ["model", "lastContextUsage"], effort: ["reasoningEffort"], fastMode: [],
};

/** Undoes what `written` changed from `before`, except where something newer has replaced it. */
function revertSaved(current: SavedValues, before: SavedValues, written: SavedValues, keys: readonly string[]): SavedValues {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const next = { ...current };
  for (const key of keys) {
    if (same(before[key], written[key]) || !same(current[key], written[key])) continue;
    if (before[key] === undefined) delete next[key];
    else next[key] = before[key];
  }
  return next;
}

function unverifiedModelWarning(model: string, binding: CatalogBinding): string {
  return `Model ${JSON.stringify(model)} is unverified for ${binding.agentId}@${binding.location}; the provider will validate the typed id.`;
}

function normalizeEffort(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

export function normalizeStoredEffort(value: string | undefined): string | undefined {
  return !value || value === "default" || value === "auto" ? undefined : value;
}

function identityFromDescription(value: ConfigDescription, defaultEffort = "auto"): ThreadConfigurationIdentity {
  return {
    agent: value.agent.value,
    model: value.model.value,
    effort: value.effort.value ?? defaultEffort,
    role: value.role?.value ?? "auto",
    disableThreadPrefix: value.disableThreadPrefix?.value ?? false,
    fastMode: value.fastMode?.value ?? false,
  };
}

function diffIdentity(
  before: ThreadConfigurationIdentity,
  after: ThreadConfigurationIdentity
): ThreadConfigurationChanges {
  const field = (from: string, to: string): ThreadConfigurationFieldChange => ({
    before: from,
    after: to,
    changed: from !== to,
  });
  return {
    agent: field(before.agent, after.agent),
    model: field(before.model, after.model),
    effort: field(before.effort, after.effort),
    role: field(before.role, after.role),
    disableThreadPrefix: field(
      before.disableThreadPrefix ? "disabled" : "enabled",
      after.disableThreadPrefix ? "disabled" : "enabled"
    ),
    fastMode: field(
      before.fastMode ? FAST_MODE_ON : "off",
      after.fastMode ? FAST_MODE_ON : "off"
    ),
  };
}
