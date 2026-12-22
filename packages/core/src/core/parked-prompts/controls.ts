import type { ParkedPrompt } from "./types.js";
import type { PanelButton } from "../types.js";

export const QUEUED_BATCH_COMPONENT = "seam-queue:";
export function queuedBatchActions(batch: ParkedPrompt): PanelButton[][] {
  return [[{ label: "Interrupt", style: "primary", customId: `${QUEUED_BATCH_COMPONENT}interrupt:${batch.id}:${batch.revision ?? 0}` },
    { label: "Cancel", style: "danger", customId: `${QUEUED_BATCH_COMPONENT}cancel:${batch.id}:${batch.revision ?? 0}` }]];
}
export function parseQueuedBatchAction(id: string): { action: "interrupt" | "cancel"; id: string; revision: number } | null {
  const match = /^seam-queue:(interrupt|cancel):([\w-]+):(\d+)$/.exec(id);
  if (!match) return null;
  const revision = Number(match[3]);
  return Number.isSafeInteger(revision) ? { action: match[1] as "interrupt" | "cancel", id: match[2]!, revision } : null;
}
