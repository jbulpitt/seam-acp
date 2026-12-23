import type Database from "better-sqlite3";
import type { ExecutionIdentity } from "./dispatch/execution-identity.js";

/** A setting that can come from a default rather than from someone's choice. */
export type ChoosableField = "model" | "effort" | "cwd";

/** What a running agent process was given. */
export type ProcessStart = Pick<ExecutionIdentity, "agent" | "location" | "model" | "effort" | "cwd"> & {
  /** What the last folder save chose; absent when none was recorded. */
  keepSessionOnCwdChange?: boolean;
  /** Fields set for the thread or channel rather than defaulted; absent when not recorded. */
  chosen?: readonly ChoosableField[];
};

/** Kept per bridge slot, so a restart can tell what was saved since the process started (#1302).
 *  Older builds do not read this table. */
export class ProcessStartStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_process_starts (
      location TEXT NOT NULL, slot INTEGER NOT NULL, acp_session_id TEXT NOT NULL,
      agent TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL, cwd TEXT NOT NULL,
      keep_on_cwd_change INTEGER, chosen TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (location, slot))`);
  }

  record(slot: number, acpSessionId: string, start: ProcessStart): void {
    // The session's earlier processes are gone.
    this.db.prepare("DELETE FROM agent_process_starts WHERE location=? AND acp_session_id=?")
      .run(start.location, acpSessionId);
    this.db.prepare(`INSERT OR REPLACE INTO agent_process_starts
      (location, slot, acp_session_id, agent, model, effort, cwd, chosen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(start.location, slot, acpSessionId, start.agent, start.model, start.effort, start.cwd,
        (start.chosen ?? []).join(","));
  }

  get(location: string, slot: number, acpSessionId: string): ProcessStart | null {
    const row = this.db.prepare(`SELECT agent, location, model, effort, cwd, chosen, keep_on_cwd_change AS keep
      FROM agent_process_starts WHERE location=? AND slot=? AND acp_session_id=?`)
      .get(location, slot, acpSessionId) as
      (Omit<ProcessStart, "chosen"> & { chosen: string; keep: number | null }) | undefined;
    if (!row) return null;
    const { keep, chosen, ...start } = row;
    return { ...start, chosen: chosen.split(",").filter(Boolean) as ChoosableField[],
      ...(keep === null ? {} : { keepSessionOnCwdChange: keep === 1 }) };
  }

  /** A model or effort applied to the running process. */
  setSelection(location: string, slot: number, model: string, effort: string, chosen: readonly ChoosableField[]): void {
    this.db.prepare("UPDATE agent_process_starts SET model=?, effort=?, chosen=? WHERE location=? AND slot=?")
      .run(model, effort, chosen.join(","), location, slot);
  }

  setFolderChoice(location: string, slot: number, keep: boolean): void {
    this.db.prepare("UPDATE agent_process_starts SET keep_on_cwd_change=? WHERE location=? AND slot=?")
      .run(keep ? 1 : 0, location, slot);
  }
}
