import type { DelegationKind } from "../types.js";

export const DISPATCH_PANEL_TITLES = {
  handoff: "📨 Handoff", forward: "📤 Forward", wake: "⏰ Wake", watch: "👁 Watch",
  report_back: "🔁 Report-back", peek: "🔍 Peek", compact: "🗜 Compact",
  scheduled: "📅 Scheduled", choice: "🗳️ Choice",
  ingest: "🌐 Ingest", migrate_self: "🔀 Migration", chain: "🔗 Chain",
} as const;

export function dispatchPanelTitle(kind: DelegationKind | undefined, chained: boolean): string | undefined {
  if (chained) return DISPATCH_PANEL_TITLES.chain;
  // A person's waiting message that starts looks like any other turn.
  if (kind === "parked") return undefined;
  return DISPATCH_PANEL_TITLES[kind as keyof typeof DISPATCH_PANEL_TITLES] ?? DISPATCH_PANEL_TITLES.handoff;
}
