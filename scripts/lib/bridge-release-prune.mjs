import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const releaseName = /^[a-f0-9]{40}-[a-f0-9]{64}$/;
const recentCount = 3;
const processListOptions = { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 };

function directRelease(directory, reference) {
  if (!reference.startsWith(directory + "/")) return;
  const name = reference.slice(directory.length + 1).split("/")[0];
  if (releaseName.test(name)) return name;
}

function gone(error) {
  return error.code === "ENOENT" || error.code === "ESRCH";
}

function denied(error) {
  return error.code === "EACCES" || error.code === "EPERM";
}

async function linuxProcessPaths(pid, note, proc, owner) {
  const base = path.join(proc, pid);
  const stat = async () => {
    const raw = await fs.readFile(path.join(base, "stat"), "utf8").catch(error => {
      if (!gone(error)) throw error;
      return "";
    });
    if (!raw) return;
    const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/);
    if (fields.length < 20) throw new Error(`unreadable /proc/${pid}/stat`);
    if (["Z", "X"].includes(fields[0]) || (Number(fields[6]) & 0x00200000)) return;
    return fields[19];
  };
  if (await stat() === undefined) return;
  try {
    // Procfs can show a non-dumpable process's directory as root-owned.
    const status = await fs.readFile(path.join(base, "status"), "utf8");
    const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)[ \t]*$/m.exec(status);
    if (!uids) throw new Error(`process ownership unavailable for PID ${pid}`);
    const owned = uids.slice(1).some(uid => Number(uid) === owner);
    const readVisible = async (read, requireArgv = false) => {
      try { return await read(); }
      catch (error) { if (owned && (requireArgv || !denied(error))) throw error; }
    };
    // Managed holders and adapter children carry absolute script paths in argv.
    const argv = await readVisible(() => fs.readFile(path.join(base, "cmdline"), "utf8"), true);
    if (owned && !argv?.replaceAll("\0", "")) throw new Error(`empty command line for PID ${pid}`);
    if (argv) note(argv);
    const link = name => readVisible(() => fs.readlink(path.join(base, name)));
    const [cwd, exe, root, maps, fds] = await Promise.all([
      link("cwd"), link("exe"), link("root"),
      readVisible(() => fs.readFile(path.join(base, "maps"), "utf8")),
      readVisible(() => fs.readdir(path.join(base, "fd"))),
    ]);
    for (const value of [cwd, exe, root, maps]) if (value) note(value);
    for (const arg of argv?.split("\0") ?? []) {
      const value = arg.startsWith("-") ? arg.split("=").slice(1).join("=") : arg;
      if (!value.includes("/") || (!cwd && !path.isAbsolute(value))) continue;
      try {
        const real = await readVisible(() => fs.realpath(path.resolve(cwd ?? "/", value)));
        if (real) note(real);
      }
      catch (error) {
        if (!gone(error) && !["ENOTDIR", "ENAMETOOLONG"].includes(error.code)) {
          throw Object.assign(new Error(`could not resolve argv path for PID ${pid}: ${error.code}`), { code: error.code });
        }
      }
    }
    for (const fd of fds ?? []) {
      try { const opened = await link(path.join("fd", fd)); if (opened) note(opened); }
      catch (error) { if (!gone(error)) throw error; }
    }
  } catch (error) {
    if ((await stat()) !== undefined) throw error;
  }
}

async function macProcessPaths(note, run, owner) {
  const list = async () => {
    const { stdout } = await run("/bin/ps", ["-axww", "-o", "pid=,uid=,state=,command="], processListOptions);
    for (const row of stdout.trim().split("\n")) {
      const match = /^\s*(\d+)\s+(-?\d+)\s+(\S+)(?:\s+(.*))?$/.exec(row);
      if (!match) throw new Error("could not parse the macOS process list");
      const [, pid, uid, state, rawCommand] = match;
      if (Number(pid) === 0 || state.startsWith("Z")) continue;
      const command = rawCommand?.trim();
      if (Number(uid) === owner && (!command || /^\([^)]*\)$/.test(command))) {
        try { process.kill(Number(pid), 0); }
        catch (error) { if (gone(error)) continue; }
        throw new Error(`ps could not read the command line for PID ${pid}`);
      }
      if (command) note(pid, command);
    }
  };
  await list();
  const { stdout } = await run("/usr/sbin/lsof", ["-nP", "-F0pn"], processListOptions);
  let pid;
  for (const raw of stdout.split("\0")) {
    const field = raw.replace(/^\n/, "");
    if (field.startsWith("p")) pid = field.slice(1);
    else if (field.startsWith("n") && pid) note(pid, field.slice(1));
  }
  await list();
}

/** Return only matched release names and PIDs, never argv or file lists. */
export async function scanReleaseProcesses(directory, { proc = "/proc", platform = process.platform, run = exec } = {}) {
  const owner = (await fs.stat(directory)).uid;
  const usage = new Map();
  const prefix = directory + "/";
  const note = (pid, text) => {
    for (let at = text.indexOf(prefix); at !== -1; at = text.indexOf(prefix, at + prefix.length)) {
      const name = text.slice(at + prefix.length).match(/^[a-f0-9]{40}-[a-f0-9]{64}(?![a-f0-9])/)?.[0];
      if (!name) continue;
      const pids = usage.get(name) ?? new Set();
      pids.add(Number(pid));
      usage.set(name, pids);
    }
  };
  if (platform === "linux") {
    const mount = (await fs.readFile(path.join(proc, "mounts"), "utf8")).split("\n").find(row => row.split(" ")[1] === "/proc");
    if (!mount) throw new Error("cannot identify the procfs mount");
    if (process.getuid() !== 0 && /(?:,| )hidepid=(?!0(?:,| ))/.test(mount)) {
      throw Object.assign(new Error("procfs hides processes from this user"), { code: "EACCES" });
    }
    const list = async () => (await fs.readdir(proc)).filter(entry => /^\d+$/.test(entry));
    const pids = new Set(await list());
    for (const pid of pids) await linuxProcessPaths(pid, text => note(pid, text), proc, owner);
    for (const pid of await list()) if (!pids.has(pid)) await linuxProcessPaths(pid, text => note(pid, text), proc, owner);
  } else if (platform === "darwin") await macProcessPaths(note, run, owner);
  else throw new Error(`cannot inspect processes on ${platform}`);
  return [...usage].map(([name, pids]) => [name, [...pids]]);
}

async function observeReleaseUse(directory) {
  const program = `
    const { scanReleaseProcesses } = await import(${JSON.stringify(import.meta.url)});
    try { console.log(JSON.stringify({ usage: await scanReleaseProcesses(process.argv[1]) })); }
    catch (error) { console.log(JSON.stringify({ error: error.message, code: error.code })); }
  `;
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", program, directory],
    { timeout: 25_000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout);
  if (result.error) throw Object.assign(new Error(result.error), { code: result.code });
  return result.usage;
}

export async function planReleasePruning(directory, protectedPaths, scan = observeReleaseUse) {
  const roots = await fs.readdir(directory, { withFileTypes: true });
  const releases = [];
  for (const entry of roots) {
    if (!releaseName.test(entry.name)) continue;
    if (!entry.isDirectory()) throw new Error(`${entry.name} is not a release directory`);
    const full = path.join(directory, entry.name);
    const stat = await fs.lstat(full);
    if (!stat.isDirectory()) throw new Error(`${entry.name} changed during listing`);
    releases.push({ name: entry.name, stat, reasons: [] });
  }
  releases.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.name.localeCompare(b.name));
  const byName = new Map(releases.map(entry => [entry.name, entry]));
  for (const [reason, entrypoint] of Object.entries(protectedPaths)) {
    const name = directRelease(directory, entrypoint);
    if (name) {
      if (!byName.has(name)) throw new Error(`${reason} release is missing`);
      byName.get(name).reasons.push(reason);
    }
  }
  for (const row of releases.filter(row => !row.reasons.length).slice(0, recentCount)) row.reasons.push("recent");
  if (releases.some(row => !row.reasons.length)) {
    for (const [name, pids] of await scan(directory)) byName.get(name)?.reasons.push(`live PIDs ${pids.join(",")}`);
  }
  return releases;
}

export async function queueReleasePruning(directory, rows, logPath) {
  const candidates = rows.filter(row => !row.reasons.length);
  if (!candidates.length) return false;
  const batch = await fs.mkdtemp(path.join(directory, ".prune-"));
  const moved = [];
  try {
    for (const row of candidates) {
      const source = path.join(directory, row.name);
      const stat = await fs.lstat(source);
      if (!stat.isDirectory() || stat.ino !== row.stat.ino || stat.dev !== row.stat.dev) {
        throw new Error(`release changed before pruning: ${row.name}`);
      }
      await fs.rename(source, path.join(batch, row.name));
      moved.push(row.name);
    }
    const log = await fs.open(logPath, "wx", 0o600);
    try {
      // Only detached storage cleanup runs after the rollout lock is released.
      const child = spawn("/usr/bin/nice", ["-n", "15", "/bin/sh", "-c",
        'if /bin/rm -rf "$1"; then echo "prune=completed"; else code=$?; echo "prune=failed exit_code=$code"; exit "$code"; fi',
        "bridge-release-prune", batch], { detached: true, stdio: ["ignore", log.fd, log.fd] });
      await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      child.unref();
    } finally { await log.close().catch(() => {}); }
    return true;
  } catch (error) {
    for (const name of moved) await fs.rename(path.join(batch, name), path.join(directory, name));
    await fs.rmdir(batch);
    throw error;
  }
}
