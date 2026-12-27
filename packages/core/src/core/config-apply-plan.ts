import { resolveThreadLocation, threadPresetKey } from "../config.js";
import type { Config } from "../config.js";
import type { ChannelRef } from "../platforms/chat-adapter.js";
import type { Logger } from "../lib/logger.js";
import type { SessionStore } from "./session-store.js";
import { normalizeRole, type SessionRouter } from "./session-router.js";
import type { BridgeHub } from "./bridge-hub.js";
import type { ModelCatalogService } from "./model-catalog/service.js";
import type { CatalogModel } from "@seam/adapters";
import type { ThreadSessionControlDeps } from "./runtime-transition.js";
import { RuntimeTransition, normalizeStoredEffort, type RuntimeSettingsDeps } from "./runtime-transition.js";
import { type ConfigMutationService, type ConfigMutationInput, type ConfigProposal, type MutationActor, type ConfigMutationTier, type ProposedField, type ChannelPresetChanges, type ThreadPresetChanges, REMOVED_TOOL_LIST_FIELDS, toolListRemoved } from "./config-mutation.js";
import { configTarget, configOverrideFields, CONFIG_DEFAULT_FIELDS, type ConfigDefaultField, type OverrideCounts } from "./config-target.js";
import { clearSavedMode, parseStatusCardStyle, parseSimpleCardGif, type SessionRecord, type SessionConfigState, type PermissionPolicyMode, type StatusCardStyle, type Preset } from "./types.js";
import { normalizeLocation, parseAgentAtLocation } from "./location.js";
import { isWithinRoot, resolveRepoPath } from "./path-utils.js";
import path from "node:path";
import { buildSavePlan, snapshotFromDescribe, fastModeWillResetSession, willVerifyFastMode, type ThreadConfigDraft } from "../platforms/discord/config-editor.js";
import { FAST_MODE_CONFIG_ID, settleFastMode, fastModeRetirementFailure } from "./fast-mode.js";
import type { ReloadResult } from "./config-reload.js";

export interface TargetIdentityChanges {
  agent?: string;
  location?: string;
  cwd?: string | null;
  model?: string;
  effort?: string | null;
  role?: string | null;
  disableThreadPrefix?: boolean;
  fastMode?: boolean;
  /** Agent-only changes discard old-agent pins rather than creating new ones. */
  inheritSelection?: boolean;
}

export type RuntimeConsequence = "none" | "live-apply" | "reset" | "rebuild";
export interface ValidatedConfigPlan {
  diff: ProposedField[];
  target: { kind: ConfigMutationTier; id: string };
  audit: { actor: MutationActor; scope: string; correlationId: string; tier: ConfigMutationTier };
  consequence: RuntimeConsequence;
  proposal: ConfigProposal;
  retryLocation?: string;
}

interface ConfigApplyDeps {
  mutation: ThreadSessionControlDeps["mutation"];
  store: ThreadSessionControlDeps["store"];
}
export interface ConfigApplySettings {
  store: SessionStore;
  router: SessionRouter;
  config: Config;
  logger: Logger;
  modelCatalog: ModelCatalogService;
  bridgeHub?: BridgeHub;
  runtime: RuntimeTransition;
  identityCommitted: (sessionId?: string) => Promise<void>;
  persistConfig: (record: SessionRecord, cfg: SessionConfigState) => void;
  repoDisplay: (repo: string | null) => string;
  unregisteredAgentMessage: (id: string, fallback: string) => string;
  resolveRequestedRepoPath?: (channel: ChannelRef, requested: string, location: string) => Promise<string>;
}

export const CONFIG_SET_FIELD_NAMES = [
  "agent",
  "model",
  "effort",
  "repo",
  "role",
  "permissions",
  "card",
  "gif",
  "queue-mode",
] as const;
export type ConfigSetFieldName = (typeof CONFIG_SET_FIELD_NAMES)[number];
export type ConfigSetRequest = {
  scope?: string | null;
  json: string | null;
  rebuild: boolean;
  values: Record<ConfigSetFieldName, string | null>;
  supplied: ConfigSetFieldName[];
};
export type PreparedConfigSet = (
  | { kind: "overlay"; changes: ThreadPresetChanges; permission?: PermissionPolicyMode }
  | { kind: "json"; cfg: SessionConfigState }
  | {
      kind: "named";
      parsedAgent?: ReturnType<typeof parseAgentAtLocation>;
      nextAgentId: string;
      nextLocation: string;
      model: string;
      pinnedEffort?: string;
      requestedRole?: string;
      permission?: string;
      card?: string;
      gif?: string;
      resolvedRepo?: string;
      inheritSelection: boolean;
    }) & { messagesWhileBusy?: "interrupt" | "queue" | null };


export function configSetRequestError(request: ConfigSetRequest): string | null {
  if (request.json !== null && request.supplied.length > 0) {
    return "Use either `json:` or named fields, not both.";
  }
  if (request.json === null && request.supplied.length === 0) {
    return "Provide `json:` or at least one named field.";
  }
  return null;
}


/** Internal configuration writes and their existing runtime consequences. */
export class ConfigApplyPlan {
  constructor(private readonly deps: ConfigApplyDeps, private readonly settings?: ConfigApplySettings) {}
  private get mutation() { return this.deps.mutation; }
  private get configMutation() { return this.deps.mutation as ConfigMutationService; }
  private get store() { return this.deps.store; }
  private get router() { return this.settings!.router; }
  private get runtime() { return this.settings!.runtime; }
  private get config() { return this.settings!.config; }
  private get logger() { return this.settings!.logger; }
  private get modelCatalog() { return this.settings!.modelCatalog; }
  private get bridgeHub() { return this.settings!.bridgeHub; }
  private get identityEffects() { return { flush: this.settings!.identityCommitted }; }
  private publishChannelIdentity() {
    // Channel naming can wait on Discord; the configuration is already committed.
    void this.identityEffects.flush().catch(err => this.logger.error({ err }, "channel identity publication failed"));
  }
  private persistConfig(record: SessionRecord, cfg: SessionConfigState) { this.settings!.persistConfig(record, cfg); }
  private repoDisplay(repo: string | null) { return this.settings!.repoDisplay(repo); }
  private refuseUnregisteredAgent(id: string, fallback: string) { return this.settings!.unregisteredAgentMessage(id, fallback); }
  private selectionPending(record: SessionRecord, before: ReturnType<SessionRouter["describeConfig"]>): boolean {
    const after = this.router.describeConfig(record);
    return this.router.hasPendingRuntimeTransition(record.id) && (
      (["agent", "model", "effort", "cwd", "location"] as const).some(field => before[field].value !== after[field].value) ||
      (before.fastMode.value !== after.fastMode.value && after.fastModeDescriptor?.applicationMode !== "live")
    );
  }

  prepare(record: SessionRecord, input: ConfigMutationInput, actor: MutationActor, intent: { rebuild?: boolean } = {}): { ok: true; plan: ValidatedConfigPlan } | { ok: false; error: string } {
    const requestedLocation = input.threadPreset?.location;
    const retryLocation = requestedLocation === undefined ? undefined : normalizeLocation(requestedLocation);
    const from = retryLocation === undefined ? undefined : this.router.waitingOfflineMoveSource(record, retryLocation);
    const built = this.configMutation.buildProposal(record, input, from);
    if (!built.ok) return built;
    const proposal = built.proposal;
    const changes = input.session ?? input.threadPreset ?? input.channelPreset;
    const before = this.router.describeConfig(record);
    const nextAgentId = changes?.agent ?? before.agent.value;
    const nextModel = changes?.model ?? before.model.value;
    const nextLocation = input.threadPreset?.location ?? before.location.value;
    const locationChanged = nextLocation !== before.location.value;
    // A proposal only saves Fast. It applies when a live-Fast session loads, or when a new
    // agent or location starts a fresh session.
    if (input.threadPreset?.fastMode === true) {
      const fast = this.router.getProfile(nextAgentId, nextLocation)?.fastMode;
      const switched = nextAgentId !== before.agent.value || locationChanged;
      const alreadyOn = before.fastMode.value === true && !switched;
      if (!alreadyOn && fast?.applicationMode !== "live" && !(fast && switched)) {
        return { ok: false, error: `config_propose can't turn Fast on for ${nextAgentId}; use configure_thread, which applies it or says why not.` };
      }
    }
    const consequence = RuntimeTransition.consequence({
      previousAgentId: before.agent.value,
      nextAgentId,
      locationChanged,
      modelChanged: nextModel !== before.model.value,
      modelApplicationMode: this.modelCatalog.model({ agentId: nextAgentId, location: before.location.value }, nextModel)?.applicationMode,
      fastModeChanged: input.threadPreset?.fastMode !== undefined && input.threadPreset.fastMode !== before.fastMode?.value,
      runtimeTouched: proposal.restartsSession || input.session?.permission !== undefined || input.session?.mode !== undefined,
      rebuild: intent.rebuild,
    });
    if (proposal.preview && proposal.restartsSession) {
      const { record: saved = record, presets } = proposal.preview;
      const after = this.router.describeConfig(saved, { presets });
      if (record.acpSessionId) proposal.startsNewConversation = this.router.startsNewConversation(before, after);
      if ((input.session || input.threadPreset) && after.agent.value !== before.agent.value) {
        const mode = this.store.readConfig(record).mode;
        if (mode && !proposal.fields.some(field => field.label === "mode")) {
          proposal.fields.push({ label: "mode", before: mode, after: "(none)" });
        }
        this.leavePinnedSelection(record, proposal, input.threadPreset);
      }
    }
    if (from) {
      proposal.restartsSession = true;
      proposal.startsNewConversation = true;
    }
    delete proposal.preview;
    return { ok: true, plan: {
      diff: proposal.fields,
      target: { kind: proposal.tier, id: proposal.scope },
      audit: { actor, scope: proposal.scope, correlationId: proposal.id, tier: proposal.tier },
      consequence: from ? "reset" : consequence,
      proposal,
      ...(from ? { retryLocation } : {}),
    } };
  }

  /** Another agent's pinned model and effort don't follow the thread, as in `configure_thread`. */
  private leavePinnedSelection(record: SessionRecord, proposal: ConfigProposal, pinned?: ThreadPresetChanges): void {
    // A session card saves what it names in the session config; a thread-preset card pins it.
    const pins = this.configMutation.readThreadPresetEntry(threadPresetKey(record.platform, record.channelRef)) as
      { model?: unknown; effort?: unknown } | undefined;
    if (!pinned && !pins?.model && !pins?.effort) return;
    const write = proposal.apply;
    const clear = (actor: MutationActor) => this.applyTargetIdentity(this.store.get(record.id) ?? record,
      { inheritSelection: true, ...(pinned?.model ? { model: pinned.model } : {}),
        ...(pinned?.effort ? { effort: pinned.effort } : {}) }, actor);
    proposal.apply = actor => {
      // Before a session write, so the reply names what takes effect.
      if (!pinned) {
        const cleared = clear(actor);
        return cleared.ok ? write(actor) : { ok: false, message: cleared.error, auditId: "" };
      }
      const result = write(actor);
      const cleared = result.ok ? clear(actor) : undefined;
      return cleared && !cleared.ok ? { ok: false, message: cleared.error, auditId: "" } : result;
    };
  }

  buildProposal(record: SessionRecord, input: ConfigMutationInput) {
    const built = this.prepare(record, input, { id: null, name: null });
    return built.ok ? { ok: true as const, proposal: built.plan.proposal } : built;
  }

  apply(plan: ValidatedConfigPlan) { return plan.proposal.apply(plan.audit.actor); }
  applySessionConfig(...args: Parameters<ThreadSessionControlDeps["mutation"]["applySessionConfig"]>) { return this.mutation.applySessionConfig(...args); }
  applyThreadOverlay(...args: Parameters<ConfigMutationService["applyThreadOverlay"]>) { return this.configMutation.applyThreadOverlay(...args); }
  applyChannelOverlay(...args: Parameters<ConfigMutationService["applyChannelOverlay"]>) { return this.configMutation.applyChannelOverlay(...args); }
  applyThreadLocation(...args: Parameters<ConfigMutationService["applyThreadLocation"]>) { return this.configMutation.applyThreadLocation(...args); }
  readThreadPresetEntry(...args: Parameters<ConfigMutationService["readThreadPresetEntry"]>) { return this.configMutation.readThreadPresetEntry(...args); }
  readPresetsSnapshot() { return this.configMutation.readPresetsSnapshot(); }
  restoreThreadPresetEntry(...args: Parameters<ConfigMutationService["restoreThreadPresetEntry"]>) { return this.configMutation.restoreThreadPresetEntry(...args); }

  /** Snapshot effective bindings before the atomic map swap, then transition on reuse. */
  reloadPresets(reload: () => ReloadResult): ReloadResult {
    const before = this.settings!.store.listSessionsUncapped().map(record => ({
      record, config: this.router.describeConfig(record),
    }));
    const result = reload();
    if (!result.ok) return result;
    for (const previous of before) {
      const record = this.store.get(previous.record.id) ?? previous.record;
      const next = this.router.describeConfig(record);
      if (previous.config.agent.value === next.agent.value && previous.config.location.value === next.location.value) continue;
      if (previous.config.agent.value !== next.agent.value) {
        const cfg = this.store.readConfig(record);
        if (cfg.mode !== undefined || cfg.modeCarried !== undefined) {
          clearSavedMode(cfg);
          this.persistConfig(record, cfg);
        }
      }
      this.runtime.queueSavedSelection(this.store.get(record.id) ?? record, previous.config);
      this.logger.info({ sessionId: record.id, previousAgent: previous.config.agent.value,
        agent: next.agent.value, previousLocation: previous.config.location.value, location: next.location.value },
      "committed preset binding transition queued for next turn");
    }
    return result;
  }

  /** The repo picker inventory belongs to the session's execution host. */
  async listRepos(record: SessionRecord): Promise<string[]> {
    const location = this.router.describeConfig(record).location.value;
    return (await this.bridgeHub?.listWorkspaces(location) ?? []).map(workspace => workspace.path);
  }

  async resolveRequestedRepoPath(location: string, requested: string): Promise<string> {
    const bridge = this.bridgeHub?.get(location);
    if (!bridge && location !== "local") throw new Error(`bridge "${location}" is not connected`);
    const root = bridge?.host.workspaceRoot ??
      (location === "local" ? this.config.REPOS_ROOT : undefined);
    if (!root) throw new Error(`Host \`${location}\` did not report a workspace root.`);
    if (!path.isAbsolute(requested)) {
      const workspaces = await this.bridgeHub?.listWorkspaces(location) ?? [];
      const matched = workspaces.find(workspace => path.basename(workspace.path) === requested || workspace.path === requested);
      if (matched) return matched.path;
    }
    return resolveRepoPath(root, requested);
  }

  async prepareRepoChange(location: string, requested: string): Promise<
    { ok: true; cwd: string | null } | { ok: false; error: string }
  > {
    try {
      const cwd = requested === "__inherit__" ? null : await this.resolveRequestedRepoPath(location, requested);
      const root = this.bridgeHub?.get(location)?.host.workspaceRoot;
      if (cwd && root && !isWithinRoot(cwd, root)) {
        return { ok: false, error: `Repo \`${cwd}\` is outside host \`${location}\` workspace root (\`${root}\`).` };
      }
      if (cwd) {
        if (!this.bridgeHub) throw new Error(`bridge "${location}" is not connected`);
        // The host shell's cwd check preserves ENOENT/EACCES without another filesystem RPC.
        const checked = await this.bridgeHub.hostExec(location, { command: "pwd", cwd });
        if (checked.exitCode !== 0) throw new Error(checked.stderr || `pwd exited ${checked.exitCode} (signal=${checked.signal})`);
      }
      return { ok: true, cwd };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Shared thread-overlay repo selection; a live turn keeps its current cwd. */
  async applyRepoChange(channel: ChannelRef, record: SessionRecord, requested: string, actor: MutationActor): Promise<
    { ok: true; message: string; sessionReset: boolean; resetPending: boolean } | { ok: false; error: string }
  > {
    const prepared = await this.prepareRepoChange(this.router.describeConfig(record).location.value, requested);
    if (!prepared.ok) return prepared;
    const original = { ...(this.store.get(record.id) ?? record) };
    const before = this.router.describeConfig(original);
    const threadKey = threadPresetKey(channel.platform, channel.id);
    const overlayBefore = this.readThreadPresetEntry(threadKey);
    let current = original;
    let changed = false;
    try {
      const { cwd } = prepared;
      const written = this.configMutation.applyThreadOverlay({ threadId: channel.id, platform: channel.platform,
        ...(channel.parentId ? { parentRef: channel.parentId } : {}), changes: { cwd }, actor });
      if (!written.ok) return written;
      current = this.clearLegacyOverrides(original, { cwd });
      const effective = this.router.describeConfig(current);
      const error = this.editorSelectionError(current, { cwd }, effective);
      if (error) throw new Error(error);
      changed = before.cwd.value !== effective.cwd.value;
    } catch (err) {
      const restored = this.restoreThreadPresetEntry(threadKey, overlayBefore);
      this.store.upsert(original);
      return { ok: false, error: `${err instanceof Error ? err.message : String(err)}${
        restored.ok ? "" : ` Overlay rollback failed: ${restored.error}`
      }` };
    }
    try {
      const wasBusy = this.router.getRuntime(record.id)?.busy === true;
      await this.runtime.applySavedSelection(current, before);
      const after = this.store.get(record.id) ?? current;
      const latest = this.router.describeConfig(after);
      const resetPending = changed && wasBusy && Boolean(original.acpSessionId) && Boolean(after.acpSessionId);
      const sessionReset = changed && Boolean(original.acpSessionId) && !after.acpSessionId;
      const offline = this.router.hasPendingRuntimeTransition(record.id) ? this.router.offlineWaitNote(after) : undefined;
      return { ok: true, sessionReset, resetPending,
        message: offline ?? `Repo set to \`${latest.cwd.value}\`. ${resetPending
          ? "Session reset pending; the current turn finishes unchanged, then the next turn starts a fresh session."
          : sessionReset ? "Session reset; the next turn starts a fresh session." : "Session not reset."}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  describeTarget(channel: ChannelRef, scope?: string | null) {
    const target = configTarget(channel, scope);
    const record = target.kind === "channel"
      ? this.router.previewSessionRecord({ platform: channel.platform, channelRef: channel.id, parentRef: target.id, cwd: this.config.REPOS_ROOT })
      : this.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id, parentRef: channel.parentId, cwd: this.config.REPOS_ROOT });
    return this.router.describeConfig(record, target.kind === "channel" ? { inherit: true } : {});
  }

  snapshot(channel: ChannelRef) {
    const target = configTarget(channel);
    const record = target.kind === "thread"
      ? this.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id,
          ...(channel.parentId ? { parentRef: channel.parentId } : {}), cwd: this.config.REPOS_ROOT })
      : this.router.previewSessionRecord({ platform: channel.platform, channelRef: channel.id, cwd: this.config.REPOS_ROOT });
    const chan = this.config.channelPresets.get(target.kind === "channel" ? target.id : target.parentRef!);
    const inherited = this.router.describeConfig(record, { inherit: true });
    return { desc: this.describeTarget(channel), withoutThread: {
      location: inherited.location.value, agent: inherited.agent.value, model: inherited.model.value,
      effort: inherited.effort.value, cwd: inherited.cwd.value, permission: inherited.permission.value,
      detached: inherited.detached.value, fastMode: inherited.fastMode.value,
      statusCardStyle: inherited.statusCardStyle.value, simpleCardGif: inherited.simpleCardGif.value,
      role: inherited.role.value, disableThreadPrefix: inherited.disableThreadPrefix.value,
    }, threadOverrides: target.kind === "thread" ? this.threadOverrideFields(record) : [], channelPins: {
      ...(chan?.agent?.value ? { agent: chan.agent.value } : {}), ...(chan?.model?.value ? { model: chan.model.value } : {}),
      ...(chan?.cwd?.value ? { cwd: chan.cwd.value } : {}), ...(chan?.effort?.value ? { effort: chan.effort.value } : {}),
      ...(chan?.role?.value ? { role: chan.role.value } : {}), ...(chan?.disableThreadPrefix ? { disableThreadPrefix: chan.disableThreadPrefix.value } : {}),
      ...(chan?.statusCardStyle ? { statusCardStyle: chan.statusCardStyle.value } : {}), ...(chan?.simpleCardGif ? { simpleCardGif: chan.simpleCardGif.value } : {}),
    } };
  }

  overrideCounts(channelId: string, fields: readonly ConfigDefaultField[] = CONFIG_DEFAULT_FIELDS): OverrideCounts {
    const records = this.settings!.store.listSessionsByParentInCreationOrder("discord", channelId);
    const overrides = records.map(record => this.threadOverrideFields(record));
    const counts: OverrideCounts = {};
    for (const field of configOverrideFields(fields)) {
      counts[field] = overrides.filter(entry => entry.includes(field)).length;
    }
    return counts;
  }

  /** Persisted overrides include legacy mirrors hidden by a channel default. */
  threadOverrideFields(record: SessionRecord): ConfigDefaultField[] {
    const cfg = this.store.readConfig(record);
    const pins = this.config.threadPresets.get(record.channelRef);
    return CONFIG_DEFAULT_FIELDS.filter(field => {
      if (pins?.[field] !== undefined) return true;
      if (field === "agent") return record.agentId !== this.router.describeConfig(record, { inherit: true }).agent.value;
      if (field === "cwd") return cfg.sessionCwdExplicit === true && record.repoPath !== null;
      return (field === "effort" ? "reasoningEffort" : field) in cfg;
    });
  }

  clearLegacyOverrides(record: SessionRecord, changes: ChannelPresetChanges): SessionRecord {
    const cfg = this.store.readConfig(this.store.get(record.id) ?? record);
    const next = { ...record };
    for (const [field, value] of Object.entries(changes)) {
      if (field === "agent") next.agentId = value as string ?? this.router.describeConfig(record, { inherit: true }).agent.value;
      else if (field === "cwd") { next.repoPath = null; delete cfg.sessionCwdExplicit; }
      else if (value === null || field === "role" || field === "disableThreadPrefix") {
        delete (cfg as Record<string, unknown>)[field === "effort" ? "reasoningEffort" : field];
      }
    }
    if (next.agentId !== record.agentId && this.router.describeConfig(next).agent.value !== this.router.describeConfig(record).agent.value) {
      clearSavedMode(cfg);
    }
    next.configJson = this.store.writeConfig(cfg);
    this.store.upsert(next);
    return next;
  }

  private editorSelectionError(record: SessionRecord, changes: ThreadPresetChanges,
    effective = this.router.describeConfig(record)): string | undefined {
    const inherited = this.router.describeConfig(record, { inherit: true });
    const labels = { cwd: "repo", role: "role", disableThreadPrefix: "thread prefix" } as const;
    for (const field of Object.keys(labels) as Array<keyof typeof labels>) {
      const value = changes[field];
      if (value === undefined) continue;
      const selected = field === "role" ? normalizeRole(value) : value;
      const expected = field === "disableThreadPrefix" && selected === false ? inherited.disableThreadPrefix.value
        : selected ?? inherited[field].value;
      const actual = effective[field].value;
      if (actual !== expected) return `Could not apply the selected ${labels[field]}: selected \`${expected ?? "default"}\`, effective \`${actual ?? "default"}\`.`;
    }
    return undefined;
  }

  async followChannel(channelId: string, fields: readonly ConfigDefaultField[], actor: MutationActor) {
    const records = this.settings!.store.listSessionsByParentInCreationOrder("discord", channelId);
    const ids = new Set(records.map(row => row.channelRef));
    const changes = Object.fromEntries(configOverrideFields(fields).map(field => [field, null])) as ChannelPresetChanges;
    for (const id of ids) {
      const row = records.find(record => record.channelRef === id);
      const before = row ? this.router.describeConfig(row) : undefined;
      const result = this.applyThreadOverlay({ threadId: id, parentRef: channelId, changes, actor });
      if (!result.ok && !result.error.includes("No effective change")) throw new Error(result.error);
      if (row && before) await this.runtime.applySavedSelection(this.clearLegacyOverrides(row, changes), before);
    }
    await this.identityEffects.flush();
    return ids.size;
  }

  async clearThreadOverrides(channel: ChannelRef, fields: readonly ConfigDefaultField[], actor: MutationActor) {
    const record = this.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id, parentRef: channel.parentId, cwd: this.config.REPOS_ROOT });
    const before = this.router.describeConfig(record);
    const changes = Object.fromEntries(configOverrideFields(fields).map(field => [field, null])) as ChannelPresetChanges;
    const result = this.applyThreadOverlay({ threadId: channel.id, parentRef: channel.parentId, changes, actor,
      ...(channel.platform !== "discord" ? { platform: channel.platform } : {}) });
    if (!result.ok && !result.error.includes("No effective change")) throw new Error(result.error);
    const current = this.clearLegacyOverrides(record, changes);
    await this.runtime.applySavedSelection(current, before);
    await this.identityEffects.flush(record.id);
    return this.router.describeConfig(this.settings!.store.get(record.id) ?? current);
  }

  async prepareChannelSet(channel: ChannelRef, request: ConfigSetRequest) {
    const requestError = configSetRequestError(request);
    if (requestError) return { ok: false as const, message: requestError };
    if (request.json !== null || request.rebuild || request.values.permissions !== null || request.values["queue-mode"] != null) {
      return { ok: false as const, message: "Session JSON, permissions, queue-mode and rebuild belong to a thread, not channel defaults." };
    }
    const changes: ChannelPresetChanges = {};
    for (const field of request.supplied) {
      const value = request.values[field]!.trim();
      const clear = value === "__inherit__" || value === "inherit" || (["effort", "card", "gif"].includes(field) && value === "default") || (field === "role" && value === "auto");
      if (field === "repo") {
        const location = resolveThreadLocation(this.config, channel.id);
        changes.cwd = clear ? null : await this.settings!.resolveRequestedRepoPath!(channel, value, location);
        const root = this.bridgeHub?.get(location)?.host.workspaceRoot;
        if (changes.cwd && root && !isWithinRoot(changes.cwd, root)) return { ok: false as const, message: `Repo \`${changes.cwd}\` is outside host \`${location}\` workspace root (\`${root}\`).` };
      }
      else if (field === "card") {
        if (!clear && value !== "full" && value !== "simple") return { ok: false as const, message: "`card` must be full, simple or default." };
        changes.statusCardStyle = clear ? null : value as StatusCardStyle;
      } else if (field === "gif") {
        if (!clear && value !== "on" && value !== "off") return { ok: false as const, message: "`gif` must be on, off or default." };
        changes.simpleCardGif = clear ? null : value === "on";
      } else if (field !== "permissions") Object.assign(changes, { [field]: clear ? null : field === "agent" ? parseAgentAtLocation(value).agentId : value });
    }
    if (changes.agent !== undefined && (changes.agent === null || changes.agent !== this.describeTarget(channel, "channel").agent.value)) {
      if (!request.supplied.includes("model")) changes.model = null;
      if (!request.supplied.includes("effort")) changes.effort = null;
    }
    return { ok: true as const, prepared: { kind: "channel" as const, channelId: configTarget(channel, "channel").id, changes } };
  }

  async applyChannelSet(channel: ChannelRef, prepared: { channelId: string; changes: ChannelPresetChanges }, actor: MutationActor) {
    const result = this.applyChannelOverlay({ channelId: prepared.channelId, changes: prepared.changes, actor, location: resolveThreadLocation(this.config, channel.id) });
    if (!result.ok && !result.error.includes("No effective change")) return { ok: false as const, message: result.error, rollbackError: "" };
    this.publishChannelIdentity();
    return { ok: true as const, effective: this.describeTarget(channel, "channel"), restartRequested: false };
  }

  applyTargetIdentity(
    target: SessionRecord,
    changes: TargetIdentityChanges,
    actor: { id: string | null; name: string | null },
    previousAgent = this.settings?.router.describeConfig(target).agent.value ?? target.agentId,
  ): { ok: true } | { ok: false; error: string } {
    const overlay = this.mutation.applyThreadOverlay({
      threadId: target.channelRef,
      ...(target.platform !== "discord" ? { platform: target.platform } : {}),
      ...(target.parentRef ? { parentRef: target.parentRef } : {}),
      changes: {
        ...(changes.agent !== undefined ? { agent: changes.agent } : {}),
        ...(changes.location !== undefined ? { location: changes.location } : {}),
        ...(changes.cwd !== undefined ? { cwd: changes.cwd } : {}),
        ...(changes.inheritSelection ? { model: null, effort: null } : {}),
        ...(changes.model !== undefined ? { model: changes.model } : {}),
        // `auto` is an explicit thread-level sentinel: it shadows a channel
        // effort pin while telling the router to use the backend default.
        ...(changes.effort !== undefined
          ? { effort: changes.effort === null ? "auto" : changes.effort }
          : {}),
        ...(changes.role !== undefined ? { role: changes.role } : {}),
        ...(changes.disableThreadPrefix !== undefined
          ? { disableThreadPrefix: changes.disableThreadPrefix }
          : {}),
        // #37: thread-preset only — there is no session-config mirror to keep
        // in sync, so the overlay below is the single source of truth.
        ...(changes.fastMode !== undefined ? { fastMode: changes.fastMode } : {}),
      },
      actor,
    });
    if (!overlay.ok) return overlay;

    const current = this.store.get(target.id) ?? target;
    const cfg = this.store.readConfig(current);
    if (changes.agent !== undefined && changes.agent !== previousAgent) clearSavedMode(cfg);
    if (changes.inheritSelection) {
      delete cfg.model;
      delete cfg.reasoningEffort;
      delete cfg.lastContextUsage;
    }
    if (changes.model !== undefined) {
      cfg.model = changes.model;
      cfg.lastContextUsage = undefined;
    }
    if (changes.effort !== undefined) {
      if (changes.effort === null) delete cfg.reasoningEffort;
      else cfg.reasoningEffort = changes.effort;
    }
    if (changes.role !== undefined) {
      if (changes.role === null) delete cfg.role;
      else cfg.role = changes.role;
    }
    if (changes.disableThreadPrefix !== undefined) {
      if (changes.disableThreadPrefix) cfg.disableThreadPrefix = true;
      else delete cfg.disableThreadPrefix;
    }
    if (changes.cwd !== undefined) {
      if (changes.cwd === null) delete cfg.sessionCwdExplicit;
      else cfg.sessionCwdExplicit = true;
    }
    this.store.upsert({
      ...current,
      ...(changes.agent !== undefined ? { agentId: changes.agent } : {}),
      ...(changes.cwd !== undefined ? { repoPath: changes.cwd } : {}),
      configJson: this.store.writeConfig(cfg),
      updatedUtc: new Date().toISOString(),
    });
    return { ok: true };
  }

  private validateSessionConfigJson(cfg: SessionConfigState): string | null {
    if (cfg.model !== undefined && (typeof cfg.model !== "string" || !cfg.model.trim())) {
      return "`model` must be a non-empty id.";
    }
    if (
      cfg.reasoningEffort !== undefined &&
      (typeof cfg.reasoningEffort !== "string" || !cfg.reasoningEffort.trim())
    ) {
      return "`reasoningEffort` must be a non-empty level.";
    }
    if (cfg.role !== undefined && (typeof cfg.role !== "string" || cfg.role.trim().length > 64)) {
      return "`role` must be a string of at most 64 characters.";
    }
    if (
      cfg.permissionPolicy !== undefined &&
      cfg.permissionPolicy !== "always" &&
      cfg.permissionPolicy !== "ask" &&
      cfg.permissionPolicy !== "deny"
    ) {
      return "`permissionPolicy` must be `always`, `ask`, or `deny`.";
    }
    if (cfg.statusCardStyle !== undefined && !parseStatusCardStyle(cfg.statusCardStyle)) {
      return "`statusCardStyle` must be `full` or `simple`.";
    }
    if (cfg.simpleCardGif !== undefined && typeof cfg.simpleCardGif !== "boolean") {
      return "`simpleCardGif` must be a boolean.";
    }
    if (cfg.disableThreadPrefix !== undefined && typeof cfg.disableThreadPrefix !== "boolean") {
      return "`disableThreadPrefix` must be a boolean.";
    }
    if (cfg.sessionCwdExplicit !== undefined && typeof cfg.sessionCwdExplicit !== "boolean") {
      return "`sessionCwdExplicit` must be a boolean.";
    }
    const removed = REMOVED_TOOL_LIST_FIELDS.find((key) => key in cfg);
    if (removed) return toolListRemoved(removed);
    return null;
  }

  /** The model's own list decides; callers pass unknown models through. */
  private unsupportedEffort(agentId: string, model: CatalogModel, effort: string): string | undefined {
    const choices = model.effort.choices.map((choice) => choice.id);
    if (choices.includes(effort)) return undefined;
    return `Effort \`${effort}\` is not supported by \`${agentId}/${model.id}\`. ` +
      `Choose ${choices.map((value) => `\`${value}\``).join(", ")}.`;
  }

  /** Refuses a save whose effort the model left in use by presets cannot run. */
  private effortInUseError(effective: ReturnType<SessionRouter["describeConfig"]>,
    effort = effective.effort.value): string | undefined {
    const { agent, location, model } = effective;
    const inUse = this.modelCatalog.model({ agentId: agent.value, location: location.value }, model.value);
    const error = inUse && effort ? this.unsupportedEffort(agent.value, inUse, effort) : undefined;
    return error && `${error} \`${inUse!.id}\` is the model that would be in use, from the ${model.source}. Nothing was saved.`;
  }

  /** Names the preset overriding a model or effort just saved through JSON. */
  private hiddenJsonSettingsNote(json: string, saved: SessionConfigState,
    effective: ReturnType<SessionRouter["describeConfig"]>): string {
    const typed = JSON.parse(json) as SessionConfigState;
    const binding = { agentId: effective.agent.value, location: effective.location.value };
    const modelId = (model: string) => this.modelCatalog.model(binding, model)?.id ?? model;
    let fromThread = 0;
    const lines = ([
      ["model", typed.model, saved.model, modelId],
      ["effort", typed.reasoningEffort, saved.reasoningEffort, (effort: string) => effort],
    ] as const).flatMap(([field, supplied, value, canonical]) => {
      const winner = effective[field];
      if (!supplied || !value || (winner.source !== "thread preset" && winner.source !== "channel preset")) return [];
      // A null preset effort is `auto`, which already means the backend default.
      if (winner.value === null ? value === "default" : canonical(winner.value) === value) return [];
      if (winner.source === "thread preset") fromThread++;
      return [`⚠️ The saved ${field} \`${value}\` has no effect right now. The ${winner.source} sets ${field} ` +
        `\`${winner.value ?? "auto"}\`, which overrides it.`];
    });
    // Clearing a thread setting also deletes the session value.
    if (fromThread) lines.push(fromThread === 1
      ? "Clearing that thread setting with `inherit` also discards the saved value."
      : "Clearing those thread settings with `inherit` also discards the saved values.");
    return lines.join("\n");
  }

  async prepareConfigSet(
    record: SessionRecord,
    channel: ChannelRef,
    request: ConfigSetRequest
  ): Promise<{ ok: true; prepared: PreparedConfigSet } | { ok: false; message: string }> {
    const { json, values, supplied } = request;
    const requestError = configSetRequestError(request);
    if (requestError) return { ok: false, message: requestError };

    const queueMode = values["queue-mode"]?.trim().toLowerCase();
    if (supplied.includes("queue-mode") && !["on", "off", "default"].includes(queueMode ?? "")) {
      return { ok: false, message: "`queue-mode` must be `on`, `off`, or `default`." };
    }
    const messagesWhileBusy = queueMode === "on" ? "queue" : queueMode === "off" ? "interrupt" : queueMode === "default" ? null : undefined;
    if (json === null && (supplied.every(field => field === "queue-mode") || supplied.some(field => values[field] === "inherit" || values[field] === "__inherit__" ||
      (["effort", "card", "gif"].includes(field) && values[field] === "default") || (field === "role" && values[field] === "auto")))) {
      const changes: ThreadPresetChanges = {};
      const requestedAgent = parseAgentAtLocation(values.agent ?? "");
      const location = requestedAgent.explicit ? requestedAgent.location : resolveThreadLocation(this.config, channel.id);
      let permission: PermissionPolicyMode | undefined;
      for (const field of supplied) {
        if (field === "queue-mode") continue;
        // Effort levels are lowercase; model ids keep the case typed.
        const value = field === "effort" ? values[field]!.trim().toLowerCase() : values[field]!.trim();
        const clear = value === "inherit" || value === "__inherit__" || (["effort", "card", "gif"].includes(field) && value === "default") || (field === "role" && value === "auto");
        if (field === "agent") {
          const parsed = requestedAgent;
          changes.agent = clear ? null : parsed.agentId;
          changes.location = clear ? null : parsed.explicit ? parsed.location : null;
          if (!supplied.includes("model")) changes.model = null;
          if (!supplied.includes("effort")) changes.effort = null;
        } else if (field === "repo") {
          try {
            changes.cwd = clear ? null : await this.settings!.resolveRequestedRepoPath!(channel, value, location);
          } catch (err) {
            return { ok: false, message: `Invalid repo: ${err instanceof Error ? err.message : String(err)}` };
          }
          const root = this.bridgeHub?.get(location)?.host.workspaceRoot;
          if (changes.cwd && root && !isWithinRoot(changes.cwd, root)) return { ok: false, message: `Repo \`${changes.cwd}\` is outside host \`${location}\` workspace root (\`${root}\`).` };
        } else if (field === "card") {
          if (!clear && value !== "full" && value !== "simple") return { ok: false, message: "`card` must be full, simple or default." };
          changes.statusCardStyle = clear ? null : value as StatusCardStyle;
        } else if (field === "gif") {
          if (!clear && value !== "on" && value !== "off") return { ok: false, message: "`gif` must be on, off or default." };
          changes.simpleCardGif = clear ? null : value === "on";
        } else if (field === "permissions") {
          if (!["always", "ask", "deny"].includes(value)) return { ok: false, message: "`permissions` must be always, ask or deny." };
          permission = value as PermissionPolicyMode;
        } else Object.assign(changes, { [field]: clear ? null : value });
      }
      return { ok: true, prepared: { kind: "overlay", changes, permission, messagesWhileBusy } };
    }

    if (json !== null) {
      let cfg: SessionConfigState;
      try {
        const parsed = JSON.parse(json) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("not an object");
        }
        cfg = { ...(parsed as SessionConfigState) };
      } catch (err) {
        return { ok: false, message: `Invalid JSON: ${(err as Error).message}` };
      }
      const shapeError = this.validateSessionConfigJson(cfg);
      if (shapeError) return { ok: false, message: `Invalid JSON: ${shapeError}` };
      const description = this.router.describeConfig(record);
      if (!cfg.model) cfg.model = description.model.value;
      try {
        const selected = this.modelCatalog.resolve(
          { agentId: description.agent.value, location: description.location.value },
          { model: cfg.model, effort: cfg.reasoningEffort }
        );
        cfg.model = selected.normalized.model;
        cfg.reasoningEffort = selected.normalized.effort;
      } catch (err) {
        return {
          ok: false,
          message: `Invalid catalog selection: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      // A preset can keep another model in use under the saved effort.
      const refusal = this.effortInUseError(
        this.router.describeConfig({ ...record, configJson: this.store.writeConfig(cfg) }));
      if (refusal) return { ok: false, message: refusal };
      return { ok: true, prepared: { kind: "json", cfg } };
    }

    const requestedAgent = values.agent?.trim();
    if (values.agent !== null && !requestedAgent) {
      return { ok: false, message: "`agent` must be a non-empty profile id." };
    }
    const parsedAgent = requestedAgent ? parseAgentAtLocation(requestedAgent) : undefined;
    const describedBefore = this.router.describeConfig(record);
    const nextAgentId = parsedAgent?.agentId ?? describedBefore.agent.value;
    const currentLocation = resolveThreadLocation(this.config, channel.id);
    const nextLocation = parsedAgent?.explicit ? parsedAgent.location : currentLocation;
    if (!this.router.getProfile(nextAgentId, nextLocation)) {
      return {
        ok: false,
        message: this.refuseUnregisteredAgent(nextAgentId, `Unknown agent \`${nextAgentId}\`.`),
      };
    }

    const requestedModel = values.model?.trim();
    if (values.model !== null && !requestedModel) {
      return { ok: false, message: "`model` must be a non-empty id." };
    }
    const requestedEffort = values.effort?.trim().toLowerCase();
    const clearEffort = requestedEffort === "default" || requestedEffort === "auto";
    if (values.effort !== null && !requestedEffort) {
      return { ok: false, message: "`effort` must be a level or `default`." };
    }
    const requestedRole = values.role?.trim();
    if (requestedRole && requestedRole.length > 64) {
      return { ok: false, message: "`role` must be at most 64 characters." };
    }
    const permission = values.permissions?.trim().toLowerCase();
    if (
      values.permissions !== null &&
      (!permission || (permission !== "always" && permission !== "ask" && permission !== "deny"))
    ) {
      return { ok: false, message: "`permissions` must be `always`, `ask`, or `deny`." };
    }
    const card = values.card?.trim().toLowerCase();
    if (values.card !== null && (!card || (card !== "default" && !parseStatusCardStyle(card)))) {
      return { ok: false, message: "`card` must be `full`, `simple`, or `default`." };
    }
    const gif = values.gif?.trim().toLowerCase();
    if (values.gif !== null && (!gif || (gif !== "default" && parseSimpleCardGif(gif) === undefined))) {
      return { ok: false, message: "`gif` must be `on`, `off`, or `default`." };
    }

    const agentChanged = nextAgentId !== describedBefore.agent.value;
    const inheritSelection = agentChanged && values.model === null && values.effort === null;
    const inherited = this.router.describeConfig(record, { inherit: true, agent: nextAgentId, location: nextLocation });
    const candidateModel = requestedModel ?? (agentChanged ? inherited.model.value : describedBefore.model.value);
    const catalogModel = this.modelCatalog.model(
      { agentId: nextAgentId, location: nextLocation },
      candidateModel
    );
    if (!catalogModel) {
      return {
        ok: false,
        message:
          `Model \`${candidateModel}\` is unavailable in the cached catalog for ` +
          `\`${nextAgentId}@${nextLocation}\`; refresh the catalog and retry.`,
      };
    }
    const pinnedEffort = values.effort !== null
      ? (clearEffort ? catalogModel.effort.selectionDefault : requestedEffort)
      : (inheritSelection ? inherited.effort.value ?? undefined : catalogModel.id !== describedBefore.model.value || agentChanged
          ? catalogModel.effort.selectionDefault
          : undefined);
    const effortError = pinnedEffort ? this.unsupportedEffort(nextAgentId, catalogModel, pinnedEffort) : undefined;
    if (effortError) return { ok: false, message: effortError };
    let resolvedRepo: string | undefined;
    if (values.repo !== null) {
      const requestedRepo = values.repo?.trim();
      if (!requestedRepo) return { ok: false, message: "`repo` must be a non-empty path." };
      try {
        resolvedRepo = await this.settings!.resolveRequestedRepoPath!(channel, requestedRepo, nextLocation);
      } catch (err) {
        return {
          ok: false,
          message: `Invalid repo: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const root = this.bridgeHub?.get(nextLocation)?.host.workspaceRoot;
      if (root && !isWithinRoot(resolvedRepo, root)) {
        return {
          ok: false,
          message: `Repo \`${resolvedRepo}\` is outside host \`${nextLocation}\` workspace root (\`${root}\`).`,
        };
      }
    }
    return {
      ok: true,
      prepared: {
        kind: "named",
        parsedAgent,
        nextAgentId,
        nextLocation,
        model: catalogModel.id,
        inheritSelection,
        ...(pinnedEffort !== undefined ? { pinnedEffort } : {}),
        ...(requestedRole !== undefined ? { requestedRole } : {}),
        ...(permission !== undefined ? { permission } : {}),
        ...(card !== undefined ? { card } : {}),
        ...(gif !== undefined ? { gif } : {}),
        ...(resolvedRepo !== undefined ? { resolvedRepo } : {}),
        messagesWhileBusy,
      },
    };
  }

  async applyPreparedConfigSet(
    record: SessionRecord,
    channel: ChannelRef,
    request: ConfigSetRequest,
    prepared: PreparedConfigSet,
    actor: { id: string; name: string },
    opts: { retireRuntime: boolean; applyName: boolean }
  ): Promise<
    | { ok: true; record: SessionRecord; effective: ReturnType<SessionRouter["describeConfig"]>; restartRequested: boolean; pending?: boolean; offlineNote?: string; hiddenNote?: string }
    | { ok: false; message: string; rollbackError: string }
  > {
    if (prepared.kind === "overlay") {
      const before = this.router.describeConfig(record);
      const source = { ...(this.store.get(record.id) ?? record) };
      const hasPreset = Object.keys(prepared.changes).length > 0;
      const overlay = hasPreset ? this.readThreadPresetEntry(threadPresetKey(channel.platform, channel.id)) : undefined;
      try {
        let current = source;
        if (hasPreset) {
          const result = this.applyThreadOverlay({ threadId: channel.id, parentRef: channel.parentId, changes: prepared.changes, actor,
            ...(channel.platform !== "discord" ? { platform: channel.platform } : {}) });
          if (!result.ok && !result.error.includes("No effective change")) throw new Error(result.error);
          current = this.clearLegacyOverrides(source, prepared.changes);
        }
        const changes = prepared.changes;
        if (prepared.messagesWhileBusy !== undefined || prepared.permission || changes.role != null || changes.statusCardStyle != null || changes.simpleCardGif != null) {
          const cfg = this.store.readConfig(current);
          this.applyMessagesWhileBusy(cfg, prepared.messagesWhileBusy);
          if (changes.role != null) cfg.role = changes.role;
          if (changes.statusCardStyle != null) cfg.statusCardStyle = changes.statusCardStyle;
          if (changes.simpleCardGif != null) cfg.simpleCardGif = changes.simpleCardGif;
          if (prepared.permission) {
            cfg.permissionPolicy = prepared.permission;
            delete cfg.autoApprovePermissions;
          }
          this.persistConfig(current, cfg);
          current = this.store.get(record.id) ?? current;
        }
        // `inherit` can move the model out from under a saved effort.
        if (changes.model !== undefined || changes.effort !== undefined) {
          const refusal = this.effortInUseError(this.router.describeConfig(current),
            normalizeStoredEffort(changes.effort ?? undefined));
          if (refusal) throw new Error(refusal);
        }
        if (prepared.permission) await this.runtime.applyPermissionMode(current);
        const requested = parseAgentAtLocation(request.values.agent ?? "");
        const retried = opts.retireRuntime && requested.explicit && requested.location === before.location.value
          && changes.location === requested.location && await this.runtime.retrySavedMove(current, requested.location);
        if (!retried) await this.runtime.applySavedSelection(current, before, { keepSessionOnCwdChange: true });
        if (opts.applyName) await this.identityEffects.flush(record.id);
        const committed = this.store.get(record.id) ?? current;
        return { ok: true, record: committed, effective: this.router.describeConfig(committed), restartRequested: retried,
          pending: this.selectionPending(committed, before), offlineNote: this.router.offlineWaitNote(committed) };
      } catch (err) {
        const restored = hasPreset ? this.restoreThreadPresetEntry(threadPresetKey(channel.platform, channel.id), overlay) : { ok: true as const };
        this.store.upsert(source, { source: "ConfigApplyPlan.applyPreparedConfigSet",
          cause: `config rollback: ${err instanceof Error ? err.message : String(err)}` });
        return { ok: false, message: err instanceof Error ? err.message : String(err), rollbackError: restored.ok ? "" : ` Overlay rollback failed: ${restored.error}` };
      }
    }
    let sessionBefore: SessionRecord | undefined;
    let overlayBefore: unknown | undefined;
    let mutationStarted = false;
    const rollback = (cause: string): string => {
      if (!mutationStarted || !sessionBefore) return "";
      const restored = this.configMutation.restoreThreadPresetEntry(threadPresetKey(channel.platform, channel.id), overlayBefore);
      this.store.upsert(sessionBefore, { source: "ConfigApplyPlan.applyPreparedConfigSet", cause: `config rollback: ${cause}` });
      return restored.ok ? "" : ` Overlay rollback also failed: ${restored.error}`;
    };
    try {
      const live = this.store.get(record.id) ?? record;
      const before = this.router.describeConfig(live);
      sessionBefore = { ...live };
      overlayBefore = this.configMutation.readThreadPresetEntry(threadPresetKey(channel.platform, channel.id));

      if (prepared.kind === "json") {
        mutationStarted = true;
        this.persistConfig(live, prepared.cfg);
      } else {
        const liveDescription = this.router.describeConfig(live);
        const appliedAgentId = prepared.parsedAgent?.agentId ?? liveDescription.agent.value;
        const storedAgentId = prepared.parsedAgent?.agentId ?? live.agentId;
        if (!this.router.getProfile(appliedAgentId, prepared.nextLocation)) {
          throw new Error(this.refuseUnregisteredAgent(appliedAgentId, `Unknown agent \`${appliedAgentId}\`.`));
        }
        const cfg = this.store.readConfig(live);
        const agentChanged = appliedAgentId !== liveDescription.agent.value;
        if (agentChanged) clearSavedMode(cfg);
        const locationChanged = prepared.nextLocation !== liveDescription.location.value;
        if (prepared.inheritSelection) {
          delete cfg.model;
          delete cfg.reasoningEffort;
        } else cfg.model = prepared.model;
        if (request.values.model !== null || agentChanged) delete cfg.lastContextUsage;
        if (!prepared.inheritSelection && prepared.pinnedEffort !== undefined) cfg.reasoningEffort = prepared.pinnedEffort;
        if (request.values.role !== null) {
          if (!prepared.requestedRole || prepared.requestedRole.toLowerCase() === "auto") delete cfg.role;
          else cfg.role = prepared.requestedRole;
        }
        if (request.values.permissions !== null) {
          cfg.permissionPolicy = prepared.permission as PermissionPolicyMode;
          delete cfg.autoApprovePermissions;
        }
        if (request.values.card !== null) {
          if (!prepared.card || prepared.card === "default") delete cfg.statusCardStyle;
          else cfg.statusCardStyle = prepared.card as StatusCardStyle;
        }
        if (request.values.gif !== null) {
          if (!prepared.gif || prepared.gif === "default") delete cfg.simpleCardGif;
          else cfg.simpleCardGif = parseSimpleCardGif(prepared.gif);
        }
        if (prepared.resolvedRepo !== undefined) cfg.sessionCwdExplicit = true;
        this.applyMessagesWhileBusy(cfg, prepared.messagesWhileBusy);
        const updated: SessionRecord = {
          ...live,
          agentId: storedAgentId,
          ...(prepared.resolvedRepo !== undefined ? { repoPath: prepared.resolvedRepo } : {}),
          configJson: this.store.writeConfig(cfg),
          updatedUtc: new Date().toISOString(),
        };
        mutationStarted = true;
        this.store.upsert(updated, agentChanged || locationChanged ? {
          source: "ConfigApplyPlan.applyPreparedConfigSet", cause: `operator selected ${appliedAgentId}@${prepared.nextLocation}`,
        } : undefined);

        const overlayChanges: { agent?: string; model?: string | null; effort?: string | null; location?: string } = {};
        if (request.values.agent !== null) {
          overlayChanges.agent = appliedAgentId;
          overlayChanges.model = prepared.inheritSelection ? null : prepared.model;
          if (prepared.parsedAgent?.explicit) overlayChanges.location = prepared.nextLocation;
        } else if (request.values.model !== null) {
          overlayChanges.model = prepared.model;
        }
        if (prepared.inheritSelection) overlayChanges.effort = null;
        else if (prepared.pinnedEffort !== undefined) overlayChanges.effort = prepared.pinnedEffort;
        if (Object.keys(overlayChanges).length > 0) {
          const overlaid = this.configMutation.applyThreadOverlay({
            threadId: channel.id,
            ...(channel.platform !== "discord" ? { platform: channel.platform } : {}),
            ...(channel.parentId ? { parentRef: channel.parentId } : {}),
            changes: overlayChanges,
            actor,
          });
          if (!overlaid.ok) throw new Error(overlaid.error);
        }
      }

      const committed = this.store.get(record.id) ?? record;
      if (prepared.kind === "named" && request.values.permissions !== null) {
        await this.runtime.applyPermissionMode(committed);
      }
      const effective = this.router.describeConfig(committed);
      let restartRequested = prepared.kind === "json";
      if (prepared.kind === "named") {
        const mismatch =
          (request.values.agent !== null && effective.agent.value !== prepared.nextAgentId) ||
          ((request.values.model !== null || prepared.nextAgentId !== this.router.describeConfig(sessionBefore).agent.value) &&
            effective.model.value !== prepared.model) ||
          (prepared.pinnedEffort !== undefined && effective.effort.value !== prepared.pinnedEffort) ||
          (prepared.parsedAgent?.explicit === true && effective.location.value !== prepared.nextLocation);
        if (mismatch) {
          throw new Error("the effective agent/model/effort/location did not match the requested values");
        }
        if (prepared.parsedAgent?.explicit) {
          this.router.bindRecordLocation(committed, prepared.nextLocation);
        }
        restartRequested = (["agent", "model", "effort", "cwd", "location"] as const)
          .some(field => before[field].value !== effective[field].value);
      }
      if (opts.retireRuntime) {
        const retried = prepared.kind === "named" && prepared.parsedAgent?.explicit === true
          && before.location.value === prepared.nextLocation && await this.runtime.retrySavedMove(committed, prepared.nextLocation);
        if (!retried && restartRequested) await this.runtime.applySavedSelection(committed, before,
          { reload: prepared.kind === "json", keepSessionOnCwdChange: true });
        restartRequested ||= retried;
      }
      mutationStarted = false;
      if (opts.applyName) await this.identityEffects.flush(committed.id);
      const hiddenNote = prepared.kind === "json"
        ? this.hiddenJsonSettingsNote(request.json!, prepared.cfg, effective) : "";
      return { ok: true, record: committed, effective, restartRequested,
        pending: restartRequested && this.router.hasPendingRuntimeTransition(committed.id),
        offlineNote: this.router.offlineWaitNote(committed),
        ...(hiddenNote ? { hiddenNote } : {}) };
    } catch (err) {
      let rollbackError = "";
      try {
        rollbackError = rollback(err instanceof Error ? err.message : String(err));
      } catch (rollbackFailure) {
        rollbackError = ` Rollback failed: ${
          rollbackFailure instanceof Error ? rollbackFailure.message : String(rollbackFailure)
        }`;
      }
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        rollbackError,
      };
    }
  }
  async applyPresetToSession(
    channel: ChannelRef,
    record: SessionRecord,
    preset: Preset,
    options: { fresh?: boolean } = {}
  ): Promise<string> {
    const changes: string[] = [];
    const notes: string[] = [];
    const before = this.router.describeConfig(record);
    const identityChanges: { agent?: string; model?: string | null; effort?: string | null; cwd?: string } = {};

    // Explicit preset fields belong to the thread, above inherited defaults.
    if (preset.agentId) {
      const binding = {
        agentId: preset.agentId,
        location: before.location.value,
      };
      const profile = this.router.getProfile(preset.agentId, binding.location);
      if (!profile) {
        notes.push(
          `⚠️ ${this.refuseUnregisteredAgent(preset.agentId, `Unknown agent \`${preset.agentId}\``)} — agent left unchanged.`
        );
      } else {
        const inherited = this.router.describeConfig(record, { inherit: true, agent: preset.agentId, location: binding.location });
        const inheritedModel = this.modelCatalog.model(binding, inherited.model.value);
        if (!inheritedModel) {
          notes.push(`⚠️ Catalog for \`${preset.agentId}@${binding.location}\` is warming/unavailable — agent left unchanged.`);
        } else {
          identityChanges.agent = preset.agentId;
          if (preset.agentId !== before.agent.value) {
            const cfg = this.store.readConfig(record);
            clearSavedMode(cfg);
            delete cfg.model;
            delete cfg.reasoningEffort;
            identityChanges.model = null;
            identityChanges.effort = null;
            cfg.lastContextUsage = undefined;
            this.store.upsert({
              ...record,
              agentId: preset.agentId,
              configJson: this.store.writeConfig(cfg),
              updatedUtc: new Date().toISOString(),
            }, { source: "ConfigApplyPlan.applyPresetToSession", cause: `preset switched agent to ${preset.agentId}` });
            record = this.store.get(record.id) ?? record;
            changes.push(
              `Agent → \`${preset.agentId}\` (model \`${inheritedModel.id}\`, effort \`${inherited.effort.value ?? inheritedModel.effort.selectionDefault}\`)`
            );
          }
        }
      }
    }

    const cfg = this.store.readConfig(record);
    const binding = {
      agentId: identityChanges.agent ?? before.agent.value,
      location: before.location.value,
    };

    if (preset.model) {
      const catalogModel = this.modelCatalog.model(binding, preset.model);
      if (!catalogModel) {
        notes.push(`⚠️ Model \`${preset.model}\` skipped — unavailable in the cached catalog.`);
      } else {
        cfg.model = catalogModel.id;
        identityChanges.model = catalogModel.id;
        if (!preset.effort) {
          cfg.reasoningEffort = catalogModel.effort.selectionDefault;
          identityChanges.effort = catalogModel.effort.selectionDefault;
        }
        cfg.lastContextUsage = undefined;
        changes.push(`Model → \`${catalogModel.id}\``);
        if (!preset.effort) changes.push(`Effort → ${catalogModel.effort.selectionDefault}`);
      }
    }

    if (preset.effort) {
      // Gate on the *effective* agent's capability, exactly like /seam effort —
      // otherwise the summary would claim a change that silently does nothing.
      const selected = this.router.describeConfig(record, { agent: binding.agentId, model: preset.model ?? undefined });
      const selectedModel = this.modelCatalog.model(binding, selected.model.value);
      const supported = selectedModel?.effort.choices.map((choice) => choice.id) ?? [];
      if (supported.includes(preset.effort)) {
        cfg.reasoningEffort = preset.effort;
        identityChanges.effort = preset.effort;
        changes.push(`Effort → ${preset.effort}`);
      } else if (selectedModel?.effort.mechanism === "modelBaked") {
        notes.push(
          `⚠️ Effort \`${preset.effort}\` skipped — \`${binding.agentId}\` bakes effort into the model choice.`
        );
      } else {
        notes.push(
          `⚠️ Effort \`${preset.effort}\` skipped — \`${binding.agentId}\` has no settable reasoning effort.`
        );
      }
    }

    if (preset.role) {
      cfg.role = preset.role;
      changes.push(`Role → \`${preset.role}\``);
    }
    if (preset.disableThreadPrefix !== null) {
      if (preset.disableThreadPrefix) cfg.disableThreadPrefix = true;
      else delete cfg.disableThreadPrefix;
      changes.push(`Auto-name → ${preset.disableThreadPrefix ? "disabled" : "enabled"}`);
    }

    if (preset.permission) {
      cfg.permissionPolicy = preset.permission;
      // Drop the deprecated flag so it can't win the legacy fallback.
      delete cfg.autoApprovePermissions;
      changes.push(`Permission → ${preset.permission}`);
    }
    if (preset.statusCardStyle === "full" || preset.statusCardStyle === "simple") {
      if (preset.statusCardStyle === "full") {
        delete cfg.statusCardStyle;
      } else {
        cfg.statusCardStyle = "simple";
      }
      changes.push(`Status card → ${preset.statusCardStyle}`);
    }

    if (preset.repoPath) {
      identityChanges.cwd = preset.repoPath;
      delete cfg.sessionCwdExplicit;
    }
    this.store.upsert({
      ...record,
      ...(identityChanges.agent ? { agentId: identityChanges.agent } : {}),
      ...(preset.repoPath ? { repoPath: null } : {}),
      configJson: this.store.writeConfig(cfg),
      updatedUtc: new Date().toISOString(),
    });
    if (Object.keys(identityChanges).length) {
      const written = this.configMutation.applyThreadOverlay({ threadId: channel.id,
        ...(channel.platform !== "discord" ? { platform: channel.platform } : {}),
        ...(record.parentRef ? { parentRef: record.parentRef } : {}), changes: identityChanges,
        actor: { id: null, name: "preset-apply" } });
      if (!written.ok) throw new Error(written.error);
    }
    if (preset.repoPath) {
      changes.push(`Repo → \`${this.repoDisplay(preset.repoPath)}\``);
    }

    if (preset.instructions) {
      notes.push(
        "ℹ️ Instructions are injected as the worker's `<seam-worker-identity>` when this preset " +
          "runs as a handoff/dispatch worker."
      );
    }

    await this.runtime.applySavedSelection(this.store.get(record.id) ?? record, before, { reload: true, keepSessionOnCwdChange: true });
    if (this.router.hasPendingRuntimeTransition(record.id)) notes.push(this.router.offlineWaitNote(record)
      ?? "Settings saved; applies when the current reply finishes.");

    this.settings!.store.presets.recordApplication(record.id, preset);
    await this.identityEffects.flush(record.id);

    const body =
      changes.length > 0
        ? changes.map((c) => `• ${c}`).join("\n")
        : "_(no overrides — all fields use defaults)_";
    return notes.length > 0 ? `${body}\n${notes.join("\n")}` : body;
  }
  private applyMessagesWhileBusy(cfg: SessionConfigState, mode: "interrupt" | "queue" | null | undefined): void {
    if (mode === null) delete cfg.messagesWhileBusy;
    else if (mode !== undefined) cfg.messagesWhileBusy = mode;
  }

  async saveEditor(draft: ThreadConfigDraft, actor: MutationActor, canEditChannelPreset: (parent: string) => boolean): Promise<
    | { ok: false; error: string }
    | { ok: true; draft: ThreadConfigDraft; snapshot: ReturnType<ConfigApplyPlan["snapshot"]>;
        fastRefusal?: string; fastRetireFailed: boolean; selectionPending?: boolean; offlineNote?: string }
  > {
    const channel: ChannelRef = { platform: "discord", id: draft.threadId,
      ...(!draft.channelOnly && draft.parentRef ? { parentId: draft.parentRef } : {}) };
    const fastNeedsFreshSession = fastModeWillResetSession(draft);
    const bound = draft.channelOnly ? null : this.settings!.store.getByChannel("discord", draft.threadId);
    if (fastNeedsFreshSession && bound) await this.runtime.applyWaiting(bound);
    const before = bound ? this.router.describeConfig(bound) : undefined;
    const requestedLocation = draft.overlay.location === undefined ? undefined : normalizeLocation(draft.overlay.location);
    // Compare touched fields with the latest save, so a revert cancels a pending selection.
    const plan = buildSavePlan(before ? { ...draft, snapshot: {
      ...snapshotFromDescribe(before, draft.snapshot.withoutThread), channelPins: draft.snapshot.channelPins,
      threadOverrides: this.threadOverrideFields(bound!),
    } } : draft);
    const hasPreset = Object.keys(plan.threadPreset).length > 0;
    const held = bound ? this.runtime.holdSaved(bound) : undefined;
    if (hasPreset) {
      const original = bound ? { ...bound } : undefined;
      const overlayBefore = this.readThreadPresetEntry(draft.threadId);
      const written = this.configMutation.applyThreadOverlay({
        threadId: draft.threadId,
        ...(draft.parentRef ? { parentRef: draft.parentRef } : {}),
        changes: plan.threadPreset,
        actor,
      });
      if (!written.ok && !written.error.includes("No effective change")) {
        return { ok: false as const, error: `Could not save: ${written.error}` };
      }
      try {
        if (bound) {
          const current = this.clearLegacyOverrides(bound, plan.threadPreset);
          const error = this.editorSelectionError(current, plan.threadPreset);
          if (error) throw new Error(error);
        }
      } catch (error) {
        const restored = this.restoreThreadPresetEntry(draft.threadId, overlayBefore);
        if (original) this.store.upsert(original);
        return { ok: false as const, error: `Could not save: ${error instanceof Error ? error.message : String(error)}${
          restored.ok ? "" : ` Overlay rollback failed: ${restored.error}`
        }` };
      }
    }
    held?.saved();
    if (plan.channelPreset && Object.keys(plan.channelPreset).length > 0) {
      if (!draft.parentRef) {
        return { ok: false as const, error: "Could not save: this thread has no parent channel to pin a channel-wide setting on." };
      }
      if (
        !canEditChannelPreset(draft.parentRef)
      ) {
        return { ok: false as const, error: "Could not save: channel-preset edits need a config admin (locked channels refuse non-admins)." };
      }
      const written = this.configMutation.applyChannelOverlay({
        channelId: draft.parentRef,
        changes: plan.channelPreset,
        actor,
        location: before?.location.value ?? resolveThreadLocation(this.config, draft.threadId),
      });
      if (!written.ok) {
        return { ok: false as const, error: `Could not save: ${written.error}` };
      }
    }
    if (draft.channelOnly) {
      this.publishChannelIdentity();
      return { ok: true as const, draft, snapshot: this.snapshot(channel), fastRefusal: undefined, fastRetireFailed: false, selectionPending: false };
    }
    if (plan.messagesWhileBusy !== undefined || plan.permission !== undefined || plan.statusCardStyle !== undefined || plan.simpleCardGif !== undefined) {
      const record = this.router.ensureSessionRecord({
        platform: "discord",
        channelRef: draft.threadId,
        ...(draft.parentRef ? { parentRef: draft.parentRef } : {}),
        cwd: this.config.REPOS_ROOT,
      });
      const cfg = this.store.readConfig(record);
      if (plan.permission !== undefined) {
        if (plan.permission === null) {
          delete cfg.permissionPolicy;
        } else {
          cfg.permissionPolicy = plan.permission;
        }
        delete cfg.autoApprovePermissions;
      }
      if (plan.statusCardStyle !== undefined) {
        if (plan.statusCardStyle === null) {
          delete cfg.statusCardStyle;
        } else {
          cfg.statusCardStyle = plan.statusCardStyle;
        }
      }
      if (plan.simpleCardGif !== undefined) {
        if (plan.simpleCardGif === null) {
          delete cfg.simpleCardGif;
        } else {
          cfg.simpleCardGif = plan.simpleCardGif;
        }
      }
      this.applyMessagesWhileBusy(cfg, plan.messagesWhileBusy);
      this.persistConfig(record, cfg);
      if (plan.permission !== undefined) await this.runtime.applyPermissionMode(record);
    }
    // Fast changes, including model changes with Fast enabled, need a fresh
    // session. Verify it and roll the flag back if that session refuses Fast.
    let fastRefusal: string | undefined;
    let retireUnverifiedSession = false;
    // Set when a possibly-Fast session could NOT be discarded — the card must
    // not read like an ordinary successful save.
    let fastRetireFailed = false;
    // After a restart a running turn may not be attached yet, and would look idle.
    const running = fastNeedsFreshSession && bound ? await this.router.reattachBusy?.(bound.id) : false;
    if (fastNeedsFreshSession && bound && before && (running || this.router.getRuntime(bound.id)?.busy)) {
      await this.runtime.applySavedSelection(this.store.get(bound.id) ?? bound, before);
    } else if (fastNeedsFreshSession) {
      if (bound) {
        await this.runtime
          .retire(bound.id, {
            clearAcpSession: true,
            bindingChange: { source: "ConfigApplyPlan.saveEditor", cause: "saved Fast-mode selection requires fresh session" },
            clearStartFailure: true,
            operatorIntent: "replace-session",
          })
          .catch((err) =>
            this.logger.warn({ err, threadId: draft.threadId }, "fast-mode session reset failed")
          );
        if (willVerifyFastMode(draft)) {
          let started = false;
          try {
            const fresh = this.store.get(bound.id) ?? bound;
            const runtime = await this.router.getOrStartRuntime(fresh, undefined, undefined, true);
            started = true;
            const described = this.router.describeConfig(fresh);
            const settled = settleFastMode({
              outcome: runtime.getFastModeOutcome(),
              agentId: described.agent.value,
              model: described.model.value,
              advertised: runtime.getConfigSelectValues(FAST_MODE_CONFIG_ID),
            });
            if (!settled.ok) {
              fastRefusal = settled.refusal;
              retireUnverifiedSession = settled.retireSession;
            }
          } catch (err) {
            fastRefusal =
              `Fast mode could not be verified — the replacement session failed to start: ` +
              `${err instanceof Error ? err.message : String(err)}`;
            this.logger.warn({ err, threadId: draft.threadId }, "fast-mode verification failed");
          }
          if (fastRefusal) {
            const now = this.router.describeConfig(this.store.get(bound.id) ?? bound);
            const sameBinding = (["agent", "location", "cwd"] as const)
              .every(field => now[field].value === before![field].value);
            let discarded = false;
            if (retireUnverifiedSession) {
              // Retire the fresh session if its Fast state is unconfirmed.
              try {
                await this.runtime.retire(bound.id, {
                  clearAcpSession: true,
                  bindingChange: { source: "ConfigApplyPlan.saveEditor", cause: fastRefusal },
                  clearStartFailure: true,
                });
                discarded = true;
              } catch (err) {
                this.logger.error({ err, threadId: draft.threadId }, "could not discard the fresh fast-mode session");
                // It may be serving Fast, so report it in the saved card.
                fastRefusal = fastModeRetirementFailure(err instanceof Error ? err.message : String(err));
                fastRetireFailed = true;
              }
            }
            // As configure_thread does: if no fresh session took over, the change goes
            // back, conversation included. A new agent, host or folder stays saved.
            let kept = false;
            if ((!started || discarded) && sameBinding) {
              const unsaved = held!.restore(["model", "effort", "fastMode"], true);
              if (unsaved) fastRefusal += `; the saved settings could not be restored: ${unsaved}`;
              kept = Boolean(held!.sessionId) && this.store.get(bound.id)?.acpSessionId === held!.sessionId;
            }
            if (kept) {
              fastRefusal += "\nModel, effort and Fast are unchanged, and the conversation is kept.";
              const { model: _model, effort: _effort, fastMode: _fast, ...overlay } = draft.overlay;
              draft = { ...draft, overlay };
            } else {
              // Roll back both the saved flag and the card draft.
              const reverted = this.configMutation.applyThreadOverlay({
                threadId: draft.threadId,
                ...(draft.parentRef ? { parentRef: draft.parentRef } : {}),
                changes: { fastMode: false },
                actor,
              });
              if (!reverted.ok) {
                this.logger.error(
                  { err: reverted.error, threadId: draft.threadId },
                  "fast-mode rollback failed; persisted flag may be stale"
                );
              }
              draft = { ...draft, overlay: { ...draft.overlay, fastMode: false } };
              if (discarded) fastRefusal += " The next turn starts a clean session with Fast off.";
            }
          }
        }
      }
    } else if (bound && before) {
      const saved = this.store.get(bound.id) ?? bound;
      const retried = requestedLocation === before.location.value && await this.runtime.retrySavedMove(saved, requestedLocation);
      if (!retried) await this.runtime.applySavedSelection(saved, before);
      const current = this.store.get(bound.id) ?? bound;
      const after = this.router.describeConfig(current);
      if (after.fastModeDescriptor?.applicationMode === "live" && before.fastMode.value !== after.fastMode.value) {
        try { await this.runtime.applyLiveFastMode(current, after.fastMode.value, before.fastMode.value, actor); }
        catch (error) {
          fastRefusal = error instanceof Error ? error.message : String(error);
          draft = { ...draft, overlay: { ...draft.overlay, fastMode: before.fastMode.value } };
        }
      }
    }

    await this.identityEffects.flush(`discord:${draft.threadId}`);
    return { ok: true as const, draft, snapshot: this.snapshot(channel), fastRefusal, fastRetireFailed,
      selectionPending: bound && before ? this.selectionPending(this.store.get(bound.id) ?? bound, before) : false,
      offlineNote: bound ? this.router.offlineWaitNote(this.store.get(bound.id) ?? bound) : undefined };
  }
}


export interface ConfigFacadeEnvironment extends Omit<ConfigApplySettings, "runtime"> {
  store: SessionStore;
  mutation: ConfigMutationService;
}

export function createConfigFacades(environment: ConfigFacadeEnvironment): { plan: ConfigApplyPlan; runtime: RuntimeTransition } {
  const mutation = new ConfigApplyPlan({ store: environment.store, mutation: environment.mutation });
  const settings: RuntimeSettingsDeps = { ...environment, mutation,
    // Platforms can cache facades before the bridge hub is wired.
    get bridgeHub() { return environment.bridgeHub; },
  };
  const runtime = new RuntimeTransition({
    store: environment.store, router: environment.router, mutation,
    modelCatalog: environment.modelCatalog,
    identityCommitted: environment.identityCommitted,
  }, settings);
  const plan = new ConfigApplyPlan({ store: environment.store, mutation: environment.mutation }, { ...environment, runtime,
    get bridgeHub() { return environment.bridgeHub; },
  });
  settings.mutation = plan;
  return { runtime, plan };
}
