/**
 * Location binding (D1 / D9 / D10 / #86 / #474).
 *
 * Addressable instances are `agentId@location` where
 * `location ∈ { "local", <bridgeId> }`. Omit / undefined / "" ⇒ `local`.
 *
 * Availability at a location is a separate fact from registration (#474).
 * `AGENT_LOCATION_DENY=copilot@local` withholds that pair from pickers and
 * from spawn; the profile stays registered so `copilot@remote-host` still
 * resolves. Same contract as `retired-agents.ts`: fail clearly, never
 * silently substitute. Adjacent to #468, which asks the same question from
 * the other end of the wire (does this bridge hold the adapter?).
 */
import type { AgentAdapter } from "@seam/adapters";
import type { BridgeHostConfig } from "../config.js";
import type { ExecutionIdentity } from "./dispatch/execution-identity.js";

export const LOCAL_LOCATION = "local";
export const LOCAL_HOST_EMOJI = "🏠";
export const REMOTE_HOST_EMOJI = "🖥️";

const BRIDGE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface AgentAtLocation {
  agentId: string;
  location: string;
  /** True when the caller wrote an explicit `@location` suffix. */
  explicit: boolean;
}

export interface HostInfo {
  id: string;
  emoji: string;
  shortName: string;
  ready: boolean;
  workspaceRoot?: string;
}

export function normalizeLocation(location: string | undefined | null): string {
  const trimmed = (location ?? "").trim();
  return trimmed.length > 0 ? trimmed : LOCAL_LOCATION;
}

export function isLocalLocation(location: string | undefined | null): boolean {
  return normalizeLocation(location) === LOCAL_LOCATION;
}

export function isValidLocationId(location: string): boolean {
  const loc = normalizeLocation(location);
  if (loc === LOCAL_LOCATION) return true;
  return BRIDGE_ID_RE.test(loc);
}

export function parseAgentAtLocation(raw: string): AgentAtLocation {
  const trimmed = raw.trim();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) {
    return { agentId: trimmed, location: LOCAL_LOCATION, explicit: false };
  }
  const agentId = trimmed.slice(0, at);
  const location = normalizeLocation(trimmed.slice(at + 1));
  if (!agentId) {
    return { agentId: trimmed, location: LOCAL_LOCATION, explicit: false };
  }
  return { agentId, location, explicit: true };
}

export function formatAgentAtLocation(agentId: string, location?: string | null): string {
  return `${agentId}@${normalizeLocation(location)}`;
}

export function hostEmoji(host: Pick<BridgeHostConfig, "emoji"> | undefined, location: string): string {
  if (isLocalLocation(location)) return LOCAL_HOST_EMOJI;
  return host?.emoji?.trim() || REMOTE_HOST_EMOJI;
}

export function hostShortName(
  host: Pick<BridgeHostConfig, "shortName" | "id"> | undefined,
  location: string
): string {
  if (isLocalLocation(location)) return LOCAL_LOCATION;
  return host?.shortName?.trim() || host?.id || location;
}

export function listHosts(opts: {
  bridges: Iterable<BridgeHostConfig>;
  connected?: ReadonlySet<string>;
}): HostInfo[] {
  const hosts: HostInfo[] = [
    {
      id: LOCAL_LOCATION,
      emoji: LOCAL_HOST_EMOJI,
      shortName: LOCAL_LOCATION,
      ready: opts.connected?.has(LOCAL_LOCATION) === true,
    },
  ];
  for (const b of opts.bridges) {
    hosts.push({
      id: b.id,
      emoji: hostEmoji(b, b.id),
      shortName: hostShortName(b, b.id),
      ready: opts.connected?.has(b.id) === true,
      ...(b.workspaceRoot ? { workspaceRoot: b.workspaceRoot } : {}),
    });
  }
  return hosts;
}

export interface AgentLocationChoice {
  value: string;
  label: string;
  description: string;
}

/** Flattened picker entries from each bridge's advertised inventory. Local is
 *  a bridge too (#575), so the controller never invents a local capability
 *  merely because it has a metadata profile for that agent. A deny-list entry
 *  is omitted rather than shown disabled — offering a choice that spawn will
 *  refuse is how the picker becomes decoration. */
export function listAgentLocationChoices(opts: {
  profiles: ReadonlyArray<Pick<AgentAdapter, "id" | "displayName">>;
  hosts: ReadonlyArray<HostInfo>;
  /** bridgeId → installed agent ids. Omitted/empty for a remote host ⇒ no
   *  remote rows for that host (do not invent VPS agents on a Mac). */
  agentsByHost?: ReadonlyMap<string, ReadonlySet<string>>;
  /** `agentId@location` pairs withheld from this picker. */
  deny?: readonly AgentLocationDeny[];
}): AgentLocationChoice[] {
  const deny = opts.deny ?? [];
  const out: AgentLocationChoice[] = [];
  for (const host of opts.hosts) {
    const advertisedIds = opts.agentsByHost?.get(host.id);
    const profiles = [
      ...opts.profiles.filter((p) => advertisedIds?.has(p.id)),
      ...[...(advertisedIds ?? [])]
        .filter((id) => !opts.profiles.some((profile) => profile.id === id))
        .sort()
        .map((id) => ({ id, displayName: id })),
    ];
    for (const p of profiles) {
      if (isAgentLocationDenied(p.id, host.id, deny)) continue;
      const value = formatAgentAtLocation(p.id, host.id);
      const offline = host.id !== LOCAL_LOCATION && !host.ready ? " (offline)" : "";
      out.push({
        value,
        label: `${host.emoji} ${p.displayName} @ ${host.shortName}`.slice(0, 100),
        description: `${value}${offline}`.slice(0, 100),
      });
    }
  }
  return out;
}

export function formatHostPrefixed(
  agentId: string,
  location: string | undefined,
  emoji: string
): string {
  return `${emoji} ${formatAgentAtLocation(agentId, location)}`;
}

export type DispatchWorkerTarget =
  | { kind: "thread"; threadId: string }
  | { kind: "named"; name: string; location?: string };

/**
 * Parse a handoff/dispatch worker. Discord snowflake, or a ref `isThread`
 * recognises (an existing session on another platform) → live thread.
 * `name@location` (explicit suffix) carries a host; bare names are
 * presets (or agent ids) on `local` unless the caller sets spec.location.
 */
export function parseDispatchWorker(
  worker: string,
  isThread: (ref: string) => boolean = () => false,
): DispatchWorkerTarget {
  const trimmed = worker.trim();
  const parsed = parseAgentAtLocation(trimmed);
  if (!parsed.explicit && (/^\d{15,}$/.test(parsed.agentId) || isThread(parsed.agentId))) {
    return { kind: "thread", threadId: parsed.agentId };
  }
  if (parsed.explicit) {
    return {
      kind: "named",
      name: parsed.agentId,
      location: parsed.location,
    };
  }
  return { kind: "named", name: parsed.agentId };
}

/**
 * Host-scoped availability (#474).
 *
 * Each bridge advertises its installed agents. `COPILOT_ENABLED=false`
 * withholds Copilot only on the host reading it. A controller deny list
 * independently withholds one `agentId@location`.
 *
 * #468 (bridge) asks "does this host hold this adapter?" and refuses a stated
 * id it cannot serve rather than substituting. This module asks the adjacent
 * controller question — "is this known agent allowed at this location?" —
 * and uses the same answer: refuse the slot, name what was asked for, never
 * substitute. The two are not one function (inventory vs policy) but they
 * share the failure mode they replace (blast radius 5, silently wrong).
 */

export interface AgentLocationDeny {
  agentId: string;
  location: string;
}

export type DeniedAgentLocationKind = "session" | "select" | "config";

/** Thrown so a caller that only pattern-matches the happy path cannot ignore it
 *  — the shape of mistake #468 extracted `UnknownAgentError` to prevent. */
export class DeniedAgentLocationError extends Error {
  readonly agentId: string;
  readonly location: string;
  constructor(agentId: string, location: string, kind: DeniedAgentLocationKind = "session") {
    super(deniedAgentLocationMessage(agentId, location, kind));
    this.name = "DeniedAgentLocationError";
    this.agentId = agentId;
    this.location = location;
  }
}

/**
 * Parse `AGENT_LOCATION_DENY`. Empty = nobody is withheld.
 * Each entry MUST be explicit `agentId@location` — a bare id would be a
 * global ban. Each entry names the host whose binding is withheld.
 */
export function parseAgentLocationDeny(raw: string): AgentLocationDeny[] {
  const out: AgentLocationDeny[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const parsed = parseAgentAtLocation(part);
    if (!parsed.explicit) {
      throw new Error(
        `Invalid configuration: AGENT_LOCATION_DENY entry "${part}" must be agentId@location ` +
          `(a bare id does not name a host). ` +
          `seam-acp will not guess the location.`
      );
    }
    if (!isValidLocationId(parsed.location)) {
      throw new Error(
        `Invalid configuration: AGENT_LOCATION_DENY entry "${part}" has an invalid location id.`
      );
    }
    const key = formatAgentAtLocation(parsed.agentId, parsed.location);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ agentId: parsed.agentId, location: parsed.location });
  }
  return out;
}

export function isAgentLocationDenied(
  agentId: string,
  location: string | undefined | null,
  deny: readonly AgentLocationDeny[],
): boolean {
  if (deny.length === 0) return false;
  const loc = normalizeLocation(location);
  const id = agentId.trim();
  return deny.some((entry) => entry.agentId === id && entry.location === loc);
}

/**
 * #622: apply `AGENT_LOCATION_DENY` to a list of bindings, whatever built it.
 *
 * Refuses exactly the denied `agentId@location` pairs; every other binding,
 * including the same agent at another location, is kept. The model catalog
 * filtered denied profiles out of its LOCAL list, then re-added them from two
 * other sources — durable observations recorded before the deny, and the
 * connected-bridge loop, where #593 made "local" a real bridge that still
 * advertises the adapter. So a denied copilot@local was refreshed anyway:
 * each refresh spawned `copilot --acp` on the local bridge, copilot started
 * its xvfb-wrapped Playwright MCP, and the probe's kill orphaned the display —
 * 86 spawns in two minutes after one restart. Filtering the final list closes
 * every source at once, including any added later.
 */
export function withoutDeniedBindings<T extends { agentId: string; location: string }>(
  bindings: readonly T[],
  deny: readonly AgentLocationDeny[],
): T[] {
  return bindings.filter(({ agentId, location }) => !isAgentLocationDenied(agentId, location, deny));
}

export function assertAgentLocationAllowed(
  agentId: string,
  location: string | undefined | null,
  deny: readonly AgentLocationDeny[],
  kind: DeniedAgentLocationKind = "session",
): void {
  const loc = normalizeLocation(location);
  if (isAgentLocationDenied(agentId, loc, deny)) {
    throw new DeniedAgentLocationError(agentId.trim(), loc, kind);
  }
}

export function deniedAgentLocationMessage(
  agentId: string,
  location: string,
  kind: DeniedAgentLocationKind = "session",
): string {
  const pair = formatAgentAtLocation(agentId, location);
  if (kind === "config") {
    return (
      `DEFAULT_AGENT="${agentId}" is not available at "${location}" ` +
      `(AGENT_LOCATION_DENY includes ${pair}). ` +
      `Set DEFAULT_AGENT to an agent allowed at local, or remove ${pair} from AGENT_LOCATION_DENY. ` +
      `seam-acp will not substitute one for you.`
    );
  }
  if (kind === "select") {
    return (
      `Agent "${agentId}" is not available at location "${location}" (AGENT_LOCATION_DENY). ` +
      `It is not offered in the picker.`
    );
  }
  return (
    `Agent "${agentId}" is not available at location "${location}" (AGENT_LOCATION_DENY). ` +
    `This thread is still bound to it, so it cannot start a turn. ` +
    `Move it with \`/seam config agent\` to a host where it is allowed, or remove \`${pair}\` from AGENT_LOCATION_DENY. ` +
    `Switching agents starts a fresh session — the previous conversation context is not carried over.`
  );
}

function denyCopyForAgent(
  agentId: string,
  deny: readonly AgentLocationDeny[],
  kind: DeniedAgentLocationKind,
): string | null {
  const hit = deny.find((entry) => entry.agentId === agentId.trim());
  if (!hit) return null;
  return deniedAgentLocationMessage(agentId.trim(), hit.location, kind);
}

/** Production picker callers live in orchestrator.ts (off-limits for #474).
 *  index.ts installs the parsed list here; `agentLocationPickerChoices` reads it. */
let installedDeny: readonly AgentLocationDeny[] = [];

export function setAgentLocationDeny(deny: readonly AgentLocationDeny[]): void {
  installedDeny = deny;
}

export function getAgentLocationDeny(): readonly AgentLocationDeny[] {
  return installedDeny;
}

/**
 * Wire the deny list onto a SessionRouter. getProfile returning undefined is
 * what `isAgentAvailable` and leftover-session planning consult;
 * planRuntimeSpawn is wrapped so a mutation that restores getProfile still
 * cannot ask the local bridge to spawn a denied adapter.
 */
export function installAgentLocationDeny<R>(
  router: {
    getProfile: (id: string, location?: string, retained?: boolean) => unknown;
    planRuntimeSpawn: (record: R, retained?: boolean, started?: ExecutionIdentity) => { agentId: string; location: string };
    unregisteredAgentMessage: (agentId: string, fallback: string) => string;
    unregisteredAgentSessionMessage: (agentId: string, fallback: string) => string;
  },
  deny: readonly AgentLocationDeny[],
): void {
  if (deny.length === 0) return;
  const origGet = router.getProfile.bind(router);
  router.getProfile = (id, location = LOCAL_LOCATION, retained) => {
    if (isAgentLocationDenied(id, location, deny)) return undefined;
    return origGet(id, location, retained);
  };
  const origPlan = router.planRuntimeSpawn.bind(router);
  router.planRuntimeSpawn = (record, retained, started) => {
    const plan = origPlan(record, retained, started);
    assertAgentLocationAllowed(plan.agentId, plan.location, deny);
    return plan;
  };
  const origSelect = router.unregisteredAgentMessage.bind(router);
  router.unregisteredAgentMessage = (agentId, fallback) =>
    denyCopyForAgent(agentId, deny, "select") ?? origSelect(agentId, fallback);
  const origSession = router.unregisteredAgentSessionMessage.bind(router);
  router.unregisteredAgentSessionMessage = (agentId, fallback) =>
    denyCopyForAgent(agentId, deny, "session") ?? origSession(agentId, fallback);
}
