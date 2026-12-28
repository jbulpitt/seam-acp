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

async function linuxProcessPaths(pid, note, proc) {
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
  const started = await stat();
  if (started === undefined) return;
  try {
    const [cwd, exe, root, argv, maps, fds] = await Promise.all([
      ...["cwd", "exe", "root"].map(name => fs.readlink(path.join(base, name))),
      fs.readFile(path.join(base, "cmdline"), "utf8"), fs.readFile(path.join(base, "maps"), "utf8"),
      fs.readdir(path.join(base, "fd")),
    ]);
    note(cwd); note(exe); note(root); note(argv); note(maps);
    for (const arg of argv.split("\0")) {
      const value = arg.startsWith("-") ? arg.split("=").slice(1).join("=") : arg;
      if (!value.includes("/") || !value) continue;
      try { note(await fs.realpath(path.resolve(cwd, value))); }
      catch (error) {
        if (!gone(error) && !["ENOTDIR", "ENAMETOOLONG"].includes(error.code)) {
          throw Object.assign(new Error(`could not resolve argv path for PID ${pid}: ${error.code}`), { code: error.code });
        }
      }
    }
    for (const fd of fds) {
      try { note(await fs.readlink(path.join(base, "fd", fd))); }
      catch (error) { if (!gone(error)) throw error; }
    }
  } catch (error) {
    if ((await stat()) !== undefined) throw error;
  }
}

async function macProcessPaths(note, run) {
  const list = async () => {
    const { stdout } = await run("/bin/ps", ["-axww", "-o", "pid=,state=,command="], processListOptions);
    return stdout.trim().split("\n").map(row => {
      const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(row);
      if (!match) throw new Error("could not parse the macOS process list");
      return { pid: match[1], state: match[2], command: match[3] };
    }).filter(row => Number(row.pid) > 0 && !row.state.startsWith("Z"));
  };
  const processes = await list();
  const { stdout, stderr } = await run("/usr/sbin/lsof", ["-nP", "-F0pfn"], processListOptions);
  if (stderr.trim()) throw new Error(stderr.trim());
  let pid, fd;
  const seenCwd = new Set();
  for (const raw of stdout.split("\0")) {
    const field = raw.replace(/^\n/, "");
    if (field.startsWith("p")) pid = field.slice(1);
    else if (field.startsWith("f")) fd = field.slice(1);
    else if (field.startsWith("n") && pid) {
      if (fd === "cwd") seenCwd.add(pid);
      note(pid, field.slice(1));
    }
  }
  for (const row of processes) note(row.pid, row.command);
  for (const row of await list()) {
    note(row.pid, row.command);
    if (seenCwd.has(row.pid)) continue;
    try { process.kill(Number(row.pid), 0); }
    catch (error) { if (gone(error)) continue; }
    throw Object.assign(new Error(`lsof could not inspect PID ${row.pid}`), { code: "EACCES" });
  }
}

/** Return only matched release names and PIDs, never argv or file lists. */
export async function scanReleaseProcesses(directory, { proc = "/proc", platform = process.platform, run = exec } = {}) {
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
    for (const pid of pids) await linuxProcessPaths(pid, text => note(pid, text), proc);
    for (const pid of await list()) if (!pids.has(pid)) await linuxProcessPaths(pid, text => note(pid, text), proc);
  } else if (platform === "darwin") await macProcessPaths(note, run);
  else throw new Error(`cannot inspect processes on ${platform}`);
  return [...usage].map(([name, pids]) => [name, [...pids]]);
}

async function observeReleaseUse(directory) {
  const program = `
    const { scanReleaseProcesses } = await import(${JSON.stringify(import.meta.url)});
    try { console.log(JSON.stringify({ usage: await scanReleaseProcesses(process.argv[1]) })); }
    catch (error) { console.log(JSON.stringify({ error: error.message, code: error.code })); }
  `;
  const args = [process.execPath, "--input-type=module", "-e", program, directory];
  const run = async (file, argv) => {
    const { stdout } = await exec(file, argv, { timeout: 25_000, maxBuffer: 1024 * 1024 });
    const result = JSON.parse(stdout);
    if (result.error) throw Object.assign(new Error(result.error), { code: result.code });
    return result.usage;
  };
  try { return await run(args[0], args.slice(1)); }
  catch (error) {
    if (!["EACCES", "EPERM"].includes(error.code) || process.getuid() === 0) throw error;
    try { return await run("/usr/bin/sudo", ["-n", "--", ...args]); }
    catch (e) {
      throw new Error(`${error.message}. Read-only process inspection via sudo failed: ${e.stderr?.trim() || e.message.split("\n").at(-1)}`);
    }
  }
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
