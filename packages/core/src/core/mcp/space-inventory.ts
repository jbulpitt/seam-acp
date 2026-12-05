import type { ConfigDescription } from "../session-router.js";
import type { SessionRecord } from "../types.js";
import type { GoogleChatSpace } from "../../platforms/google-chat/spaces.js";
import { spaceTarget } from "../space-target.js";
import type { ThreadEntry } from "./seam-mcp-server.js";

export interface SpaceEntry {
  id: string;
  name: string | null;
  link?: string;
  sessionId: string;
  parentRef: string | null;
  isSelf: boolean;
  status: "active" | "gone" | "unavailable";
  error?: string;
  agent: string;
  model: string;
  effort: string | null;
  location: string;
  cwd: string;
  busy: boolean;
  queueState?: ThreadEntry["queueState"];
  workProgress?: ThreadEntry["workProgress"];
  lastActivityUtc: string;
}

export interface SpaceInventoryDeps {
  listSessions: () => SessionRecord[];
  storedSpace: (name: string) => GoogleChatSpace | undefined;
  getSpace: (id: string) => Promise<GoogleChatSpace | undefined>;
  describeConfig: (record: SessionRecord) => ConfigDescription;
  isRuntimeBusy: (id: string) => boolean;
  inspectChannels: (refs: readonly string[]) => Promise<ReadonlyMap<string, {
    queue: { state: NonNullable<ThreadEntry["queueState"]> };
    workProgress: NonNullable<ThreadEntry["workProgress"]>;
  }>>;
}

/** Space roots have their own session context, not a synthetic Discord parent. */
export async function listSpaceEntries(caller: SessionRecord, deps: SpaceInventoryDeps): Promise<SpaceEntry[]> {
  const roots = deps.listSessions().filter(record => record.platform === "google-chat"
    && !record.channelRef.includes(".")
    && deps.storedSpace(spaceTarget(record.channelRef))?.spaceType !== "DIRECT_MESSAGE");
  const inspections = await deps.inspectChannels(roots.map(record => `google-chat:${record.channelRef}`));
  const entries = await Promise.all(roots.map(async record => {
    let space = deps.storedSpace(spaceTarget(record.channelRef));
    let status: SpaceEntry["status"] = "active", error: string | undefined;
    try {
      const live = await deps.getSpace(record.channelRef);
      if (!live) status = "gone";
      else space = { ...space, ...live };
    } catch (err) {
      status = "unavailable";
      error = err instanceof Error ? err.message : String(err);
    }
    if (space?.spaceType === "DIRECT_MESSAGE") return undefined;
    const cfg = deps.describeConfig(record);
    const inspection = inspections.get(`google-chat:${record.channelRef}`);
    return {
      id: spaceTarget(record.channelRef), name: space?.displayName ?? null,
      ...(space?.spaceUri ? { link: space.spaceUri } : {}), sessionId: record.id,
      parentRef: record.parentRef, isSelf: record.id === caller.id, status,
      ...(error ? { error } : {}), agent: cfg.agent.value, model: cfg.model.value,
      effort: cfg.effort.value, location: cfg.location.value, cwd: cfg.cwd.value,
      busy: deps.isRuntimeBusy(record.id) || Boolean(inspection && inspection.queue.state !== "idle" && inspection.queue.state !== "stalled"),
      queueState: inspection?.queue.state, workProgress: inspection?.workProgress, lastActivityUtc: record.updatedUtc,
    } satisfies SpaceEntry;
  }));
  return entries.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .sort((a, b) => b.lastActivityUtc.localeCompare(a.lastActivityUtc) || a.id.localeCompare(b.id));
}
