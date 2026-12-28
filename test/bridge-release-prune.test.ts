import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { planReleasePruning, queueReleasePruning, scanReleaseProcesses } from "../scripts/lib/bridge-release-prune.mjs";

let root: string;
let directory: string;
const name = (n: number) => `${n.toString(16).padStart(40, "0")}-${"a".repeat(64)}`;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-release-prune-"));
  directory = path.join(root, "releases");
  await fs.mkdir(directory);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function releases(count: number) {
  for (let i = 1; i <= count; i++) {
    const dir = path.join(directory, name(i));
    await fs.mkdir(dir);
    await fs.utimes(dir, i, i);
  }
}

async function linuxProcess(proc: string, pid: number, uid: number, argv: string) {
  const base = path.join(proc, String(pid));
  await fs.mkdir(path.join(base, "fd"), { recursive: true });
  await fs.writeFile(path.join(base, "stat"), `${pid} (agent) S ${Array(20).fill(0).join(" ")}`);
  await fs.writeFile(path.join(base, "status"), `Uid:\t${Array(4).fill(uid).join("\t")}\n`);
  await fs.writeFile(path.join(base, "cmdline"), argv);
  await fs.writeFile(path.join(base, "maps"), "");
  return base;
}

it("keeps the live bridge, daemon, rollback, older live releases and three other recent releases", async () => {
  await releases(9);
  const rows = await planReleasePruning(directory, {
    bridge: path.join(directory, name(2), "index.js"),
    sessiond: path.join(directory, name(3), "sessiond.js"),
    rollback: path.join(directory, name(4), "index.js"),
  }, async () => [[name(1), [25, 26]], [name(7), [27]]]);
  expect(Object.fromEntries(rows.map(row => [row.name, row.reasons]))).toEqual({
    [name(1)]: ["live PIDs 25,26"],
    [name(2)]: ["bridge"],
    [name(3)]: ["sessiond"],
    [name(4)]: ["rollback"],
    [name(5)]: [],
    [name(6)]: [],
    [name(7)]: ["recent", "live PIDs 27"],
    [name(8)]: ["recent"],
    [name(9)]: ["recent"],
  });
  expect((await fs.readdir(directory))).toHaveLength(9);
});

it("refuses an incomplete process scan and a release directory that is a symlink", async () => {
  await releases(5);
  await expect(planReleasePruning(directory, {}, async () => { throw new Error("cannot inspect PID 23"); }))
    .rejects.toThrow("cannot inspect PID 23");
  expect(await fs.readdir(directory)).toHaveLength(5);
  await fs.symlink(root, path.join(directory, name(6)));
  await expect(planReleasePruning(directory, {}, async () => [])).rejects.toThrow("is not a release directory");
  expect((await fs.lstat(path.join(directory, name(6)))).isSymbolicLink()).toBe(true);
});

it("detaches deletion inside releases and leaves a nested symlink target intact", async () => {
  await releases(4);
  const protectedFile = path.join(root, "outside");
  await fs.writeFile(protectedFile, "keep");
  await fs.symlink(protectedFile, path.join(directory, name(1), "link"));
  // Adding a symlink updates the release timestamp.
  await fs.utimes(path.join(directory, name(1)), 1, 1);
  const rows = await planReleasePruning(directory, {}, async () => []);
  const log = path.join(directory, ".prune.log");
  expect(await queueReleasePruning(directory, rows, log)).toBe(true);
  await expect.poll(() => fs.readFile(log, "utf8")).toBe("prune=completed\n");
  expect(await fs.readFile(protectedFile, "utf8")).toBe("keep");
  expect((await fs.readdir(directory)).sort()).toEqual([".prune.log", name(2), name(3), name(4)]);
});

it("counts Linux cwd, executable, argv, an open file and a mapped file as live references", async () => {
  await releases(5);
  const proc = path.join(root, "proc");
  const pid = await linuxProcess(proc, 123, process.getuid!(), `node\0${directory}/${name(5)}/adapter-child.js\0`);
  await fs.writeFile(path.join(proc, "mounts"), "proc /proc proc rw 0 0\n");
  await fs.symlink(path.join(directory, name(1)), path.join(pid, "cwd"));
  await fs.symlink(path.join(directory, name(2), "node"), path.join(pid, "exe"));
  await fs.symlink(root, path.join(pid, "root"));
  await fs.symlink(path.join(directory, name(3), "open"), path.join(pid, "fd", "5"));
  await fs.writeFile(path.join(pid, "maps"), `100 200 r--p 0 01:01 42 ${directory}/${name(4)}/library.node\n`);
  expect(Object.fromEntries(await scanReleaseProcesses(directory, { proc, platform: "linux" }))).toEqual(
    Object.fromEntries(Array.from({ length: 5 }, (_, i) => [name(i + 1), [123]])));
  await fs.unlink(path.join(pid, "maps"));
  await expect(scanReleaseProcesses(directory, { proc, platform: "linux" })).rejects.toThrow("maps");
});

it("uses readable Linux argv for foreign and non-dumpable processes even when releases are root-owned", async () => {
  const actualStat = fs.stat.bind(fs);
  vi.spyOn(fs, "stat").mockResolvedValueOnce({ ...(await actualStat(directory)), uid: 0 });
  const proc = path.join(root, "proc");
  const owned = await linuxProcess(proc, 23, 0, `node\0${directory}/${name(1)}/slot-holder.js\0`);
  await linuxProcess(proc, 24, 1, `node\0${directory}/${name(2)}/adapter-child.js\0`);
  const foreign = await linuxProcess(proc, 25, 1, "");
  await fs.unlink(path.join(foreign, "cmdline"));
  await fs.writeFile(path.join(proc, "mounts"), "proc /proc proc rw 0 0\n");
  vi.spyOn(fs, "readlink").mockRejectedValue(Object.assign(new Error("fixture process link inaccessible"), { code: "EACCES" }));
  expect(Object.fromEntries(await scanReleaseProcesses(directory, { proc, platform: "linux" }))).toEqual({
    [name(1)]: [23], [name(2)]: [24],
  });
  await fs.unlink(path.join(owned, "cmdline"));
  vi.mocked(fs.stat).mockResolvedValueOnce({ ...(await actualStat(directory)), uid: 0 });
  await expect(scanReleaseProcesses(directory, { proc, platform: "linux" })).rejects.toThrow("cmdline");
});

it("uses macOS argv when lsof omits a process and refuses a missing owner command line", async () => {
  const pid = process.pid;
  const owner = process.getuid!();
  const other = owner === 0 ? 1 : 0;
  const run = async (file: string) => file.endsWith("/ps")
    ? { stderr: "", stdout: ` ${pid} ${owner} S node ${directory}/${name(1)}/adapter-child.js\n 1 ${other} S node ${directory}/${name(2)}/slot-holder.js\n  867    -2 S    /usr/sbin/distnoted agent\n` }
    : { stderr: "", stdout: `p${pid}\0\nn${directory}/${name(3)}/state\0\n` };
  expect(Object.fromEntries(await scanReleaseProcesses(directory, { platform: "darwin", run }))).toEqual({
    [name(1)]: [pid], [name(2)]: [1], [name(3)]: [pid],
  });
  await expect(scanReleaseProcesses(directory, { platform: "darwin",
    run: async file => file.endsWith("/ps") ? { stdout: `${pid} ${owner} S\n` } : run(file),
  })).rejects.toThrow(`ps could not read the command line for PID ${pid}`);
});
