import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export const PROCESS_GROUP_KILL_GRACE_MS = 2_000;
export const PROCESS_GROUP_REAP_MS = 2_000;
const PS_SCAN_RETRY_BUDGET_MS = 10_000;
const PS_SCAN_RETRY_PAUSE_MS = 100;

export interface ProcessIdentity {
  pid: number;
  pgid: number;
  started: string;
}

interface ProcessRow extends ProcessIdentity { ppid: number }

const PS_PROCESS_FIELDS = ["-o", "pid=", "-o", "ppid=", "-o", "stat=", "-o", "pgid=", "-o", "lstart="];

function parsePsProcess(row: string, includeExited = false): ProcessRow | undefined {
  const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.+)$/.exec(row.trim());
  if (!match || (!includeExited && match[3]!.startsWith("Z"))) return undefined;
  return { pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[4]),
    started: match[5]!.trim().replace(/\s+/g, " ") };
}

function psTimedOut(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
}

function readProcessRow(pid: number, includeExited = false, propagateTimeout = false): ProcessRow | undefined {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close === -1) return undefined;
      const fields = stat.slice(close + 2).trim().split(/\s+/);
      if (!includeExited && (fields[0] === "Z" || fields[0] === "X")) return undefined;
      const pgid = Number(fields[2]);
      const started = fields[19];
      if (!Number.isSafeInteger(pgid) || !started) return undefined;
      return { pid, ppid: Number(fields[1]), pgid, started: `linux:${started}` };
    } catch { return undefined; }
  }
  try {
    const raw = execFileSync("/bin/ps", ["-p", String(pid), ...PS_PROCESS_FIELDS], {
      encoding: "utf8", timeout: 1_000, maxBuffer: 8 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
    const row = parsePsProcess(raw, includeExited);
    if (row?.pid === pid) return row;
  } catch (error) {
    if (propagateTimeout && psTimedOut(error)) throw error;
  }
  return undefined;
}

/** Kernel/ps identity, shared with the durable slot supervisor. */
export function readProcessIdentity(pid: number, includeExited = false): ProcessIdentity | undefined {
  const row = readProcessRow(pid, includeExited);
  if (row) return { pid: row.pid, pgid: row.pgid, started: row.started };
}

/** Kill still-owned descendants leaf first, even across process groups. */
export function killProcessDescendants(root: ProcessIdentity): void {
  const rows = process.platform === "linux"
    ? readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(name => readProcessRow(Number(name)))
    : execFileSync("/bin/ps", ["-ax", ...PS_PROCESS_FIELDS], {
      encoding: "utf8", timeout: 1_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    }).split("\n").map(row => parsePsProcess(row));
  const byPid = new Map<number, ProcessRow>();
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    if (!row) continue;
    byPid.set(row.pid, row);
    const siblings = children.get(row.ppid) ?? [];
    siblings.push(row);
    children.set(row.ppid, siblings);
  }
  if (byPid.get(root.pid)?.started !== root.started) return;
  const tree = [byPid.get(root.pid)!];
  for (const row of tree) tree.push(...(children.get(row.pid) ?? []));

  const stillOwned = (row: ProcessRow): boolean => {
    for (let ancestor: ProcessRow | undefined = row; ancestor; ancestor = byPid.get(ancestor.ppid)) {
      const current = readProcessRow(ancestor.pid);
      if (current?.started !== ancestor.started || current.ppid !== ancestor.ppid) return false;
      if (ancestor.pid === root.pid) return true;
    }
    return false;
  };
  for (const row of tree.slice(1).reverse()) {
    if (!stillOwned(row)) continue;
    try { process.kill(row.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
}

/** A dead leader can still own tools; zombies cannot execute more work. */
export function ownedProcessGroupAlive(identity: ProcessIdentity): boolean {
  const leader = readProcessRow(identity.pid, true, true);
  if (leader && (leader.started !== identity.started || leader.pgid !== identity.pgid)) return false;
  if (process.platform === "linux") {
    try { process.kill(-identity.pgid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
    return readdirSync("/proc").some(name => /^\d+$/.test(name) && readProcessIdentity(Number(name))?.pgid === identity.pgid);
  }
  const members = execFileSync("/bin/ps", ["-ax", "-o", "pgid=", "-o", "stat="], {
    encoding: "utf8", timeout: 1_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  });
  return members.trim().split("\n").some(line => {
    const [pgid, state] = line.trim().split(/\s+/);
    return Number(pgid) === identity.pgid && !!state && !state.startsWith("Z");
  });
}

export type ProcessGroupOwnership = { type: "own_group" | "release_group"; identity: ProcessIdentity };
let owner: ((message: ProcessGroupOwnership) => void) | undefined;
const registered = new WeakMap<ChildProcess, ProcessIdentity>();

/** Only adapter-child installs this observer; ordinary adapter users stay unchanged. */
export function observeOwnedProcessGroups(observer: (message: ProcessGroupOwnership) => void): void {
  owner = observer;
}

export function registerOwnedProcessGroup(child: ChildProcess): void {
  if (!owner || child.pid === undefined || registered.has(child)) return;
  const identity = readProcessIdentity(child.pid, true);
  if (!identity || identity.pgid !== child.pid) return;
  registered.set(child, identity);
  owner({ type: "own_group", identity });
}

export function registeredProcessGroup(child: ChildProcess): ProcessIdentity | undefined {
  return registered.get(child);
}

/** Release only after the group's existing reap has succeeded, not on leader exit. */
export function releaseOwnedProcessGroup(child: ChildProcess): void {
  const identity = registered.get(child);
  if (!identity) return;
  owner?.({ type: "release_group", identity });
  registered.delete(child);
}

/** Own detached process groups only. A leader's exit does not reap its tools. */
export async function terminateProcessGroup(
  child: ChildProcess | ProcessIdentity,
  graceMs = PROCESS_GROUP_KILL_GRACE_MS,
): Promise<boolean> {
  const owned = "started" in child ? child : registeredProcessGroup(child);
  const direct = "started" in child ? undefined : child;
  const pid = child.pid;
  if (pid === undefined) return true;
  const psOwner = process.platform === "linux" ? undefined : owned;
  let retryTimeMs = 0;
  let firstTimeout: unknown;
  const inspect = async (identity: ProcessIdentity): Promise<boolean> => {
    for (;;) {
      const started = performance.now();
      try { return ownedProcessGroupAlive(identity); }
      catch (error) {
        if (!psTimedOut(error)) throw error;
        firstTimeout ??= error;
        const remaining = PS_SCAN_RETRY_BUDGET_MS - retryTimeMs - (performance.now() - started);
        if (remaining <= 0) throw firstTimeout;
        await delay(Math.min(remaining, PS_SCAN_RETRY_PAUSE_MS));
        retryTimeMs += performance.now() - started;
        if (retryTimeMs >= PS_SCAN_RETRY_BUDGET_MS) throw firstTimeout;
      }
    }
  };
  const alive = (): boolean => {
    if (owned) return ownedProcessGroupAlive(owned);
    try { process.kill(-pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  };
  // Pause the signal grace clock during failed scans and their retry delays.
  const graceClock = () => psOwner ? performance.now() - retryTimeMs : Date.now();
  const exited = () => !direct || direct.exitCode !== null || direct.signalCode !== null;
  const stopped = () => !alive() && exited();
  const inspectedStop = async (identity: ProcessIdentity) => !(await inspect(identity)) && exited();
  const wait = async (ms: number): Promise<boolean> => {
    const until = graceClock() + ms;
    while (!(psOwner ? await inspectedStop(psOwner) : stopped()) && graceClock() < until) await delay(20);
    return psOwner ? await inspectedStop(psOwner) : stopped();
  };
  for (const [signal, ms] of [["SIGTERM", graceMs], ["SIGKILL", PROCESS_GROUP_REAP_MS]] as const) {
    if (!owned || (psOwner ? await inspect(psOwner) : alive())) {
      try { process.kill(-pid, signal); } catch { /* Verify absence even if signalling failed. */ }
    }
    if (await wait(ms)) {
      if (direct) releaseOwnedProcessGroup(direct);
      return true;
    }
  }
  return false;
}
