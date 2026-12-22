import type { CatalogModel } from "@seam/adapters";
import type { Config } from "../../config.js";
import type { SessionRouter } from "../session-router.js";
import type { SessionStore } from "../session-store.js";
import type { CatalogPublication } from "./service.js";

export interface CatalogPinReference {
  kind: "preset" | "thread" | "canary" | "thread-default" | "channel-default" | "schedule";
  id: string;
  agentId: string;
  /** Null means a default/preset applies when dispatched on this binding. */
  location: string | null;
  model: string;
  source: string;
}

type PinReaders = {
  store: Pick<SessionStore, "listPresets" | "listSessionsUncapped" | "listScheduledEnabled">;
  router: Pick<SessionRouter, "describeConfig" | "previewSessionRecord">;
  config: Pick<Config, "threadPresets" | "channelPresets" | "REPOS_ROOT" | "DEFAULT_AGENT">;
};

/** Read only resolved settings and identifiers, never prompts or output. */
export function catalogPinReferences({ store, router, config }: PinReaders): CatalogPinReference[] {
  const references: CatalogPinReference[] = [];
  const sessions = store.listSessionsUncapped();
  const byChannel = new Map(sessions.map(record => [`${record.platform}:${record.channelRef}`, record]));
  for (const record of sessions) {
    const d = router.describeConfig(record);
    references.push({ kind: d.role.value === "canary" ? "canary" : "thread", id: record.id,
      agentId: d.agent.value, location: d.location.value, model: d.model.value, source: d.model.source });
  }
  for (const [id, pin] of config.threadPresets) {
    if (sessions.some(record => record.channelRef === id) || !pin.model || !pin.agent) continue;
    references.push({ kind: "thread-default", id, agentId: pin.agent.value,
      location: pin.location ?? "local", model: pin.model.value, source: "thread preset" });
  }
  for (const [id, pin] of config.channelPresets) {
    if (!pin.model) continue;
    references.push({ kind: "channel-default", id, agentId: pin.agent?.value ?? config.DEFAULT_AGENT,
      location: null, model: pin.model.value, source: "channel preset" });
  }
  for (const preset of store.listPresets()) {
    if (!preset.model || !preset.agentId) continue;
    references.push({ kind: "preset", id: preset.id, agentId: preset.agentId,
      location: null, model: preset.model, source: "named preset" });
  }
  for (const row of store.listScheduledEnabled()) {
    const record = byChannel.get(`${row.platform}:${row.channelRef}`) ?? router.previewSessionRecord({
      platform: row.platform, channelRef: row.channelRef,
      ...(row.parentRef ? { parentRef: row.parentRef } : {}), cwd: config.REPOS_ROOT,
    });
    const d = router.describeConfig(record);
    const override = row.sessionMode !== "live" && row.model?.trim();
    references.push({ kind: "schedule", id: row.id, agentId: d.agent.value, location: d.location.value,
      model: override || d.model.value, source: override ? "schedule" : d.model.source });
  }
  return references;
}

function selected(models: readonly CatalogModel[], value: string): CatalogModel | undefined {
  return value === "default" ? models.find(model => model.default)
    : models.find(model => model.id === value || model.aliases.includes(value));
}

/** A confirmed publication describes its operational scope, not a successor policy. */
export function catalogPinImpact(event: CatalogPublication, readPins: () => readonly CatalogPinReference[]) {
  const { previous, snapshot, binding } = event;
  if (!previous || previous.candidate.scope.fingerprint !== snapshot.candidate.scope.fingerprint
    || previous.candidate.scope.provider !== snapshot.candidate.scope.provider) return null;
  const before = previous.candidate.models;
  const after = snapshot.candidate.models;
  const bindings = event.affectedBindings ?? [binding];
  const available = (model: CatalogModel | undefined) => !!model
    && model.lifecycle !== "retired" && model.availability === "available";
  if (!before.some(model => available(model)
    && [model.id, ...model.aliases].some(value => !available(selected(after, value))))) return null;
  const affected = readPins().flatMap(pin => {
    if (!bindings.some(b => pin.agentId === b.agentId && (pin.location === null || pin.location === b.location))) return [];
    const oldModel = selected(before, pin.model);
    if (!available(oldModel) || available(selected(after, pin.model))) return [];
    return [{ ...pin, previousModel: oldModel!.id,
      applicability: pin.location === null ? "when used on this binding" : "configured binding" }];
  });
  if (!affected.length) return null;
  return {
    binding: `${binding.agentId}@${binding.location}`,
    scopeKey: snapshot.scopeKey,
    previousGeneration: previous.generation, generation: snapshot.generation,
    affectedModels: [...new Set(affected.map(pin => pin.previousModel))].sort(),
    affectedReferences: affected.length, references: affected.slice(0, 100),
    omittedReferences: Math.max(0, affected.length - 100),
  };
}
