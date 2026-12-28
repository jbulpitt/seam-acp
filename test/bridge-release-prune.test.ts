import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { planReleasePruning, queueReleasePruning, scanReleaseProcesses } from "../scripts/lib/bridge-release-prune.mjs";

let root: string;
let directory: string;
const name = (n: number) => `${n.toString(16).padStart(40, "0")}-${"a".repeat(64)}`;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-release-prune-"));
  directory = path.join(root, "releases");
  await fs.mkdir(directory);
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function releases(count: number) {
  for (let i = 1; i <= count; i++) {
    const dir = path.join(directory, name(i));
    await fs.mkdir(dir);
    await fs.utimes(dir, i, i);
  }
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
  const pid = path.join(proc, "123");
  await fs.mkdir(path.join(pid, "fd"), { recursive: true });
  await fs.writeFile(path.join(proc, "mounts"), "proc /proc proc rw 0 0\n");
  await fs.writeFile(path.join(pid, "stat"), "123 (agent) S " + Array(20).fill(0).join(" "));
  await fs.symlink(path.join(directory, name(1)), path.join(pid, "cwd"));
  await fs.symlink(path.join(directory, name(2), "node"), path.join(pid, "exe"));
  await fs.symlink(root, path.join(pid, "root"));
  await fs.symlink(path.join(directory, name(3), "open"), path.join(pid, "fd", "5"));
  await fs.writeFile(path.join(pid, "maps"), `100 200 r--p 0 01:01 42 ${directory}/${name(4)}/library.node\n`);
  await fs.writeFile(path.join(pid, "cmdline"), `node\0${directory}/${name(5)}/adapter-child.js\0`);
  expect(Object.fromEntries(await scanReleaseProcesses(directory, { proc, platform: "linux" }))).toEqual(
    Object.fromEntries(Array.from({ length: 5 }, (_, i) => [name(i + 1), [123]])));
  await fs.unlink(path.join(pid, "maps"));
  await expect(scanReleaseProcesses(directory, { proc, platform: "linux" })).rejects.toThrow("maps");
});

it("uses macOS command lines, cwd and open-file records, and refuses an unobserved live PID", async () => {
  const pid = process.pid;
  const run = async (file: string) => file.endsWith("/ps")
    ? { stderr: "", stdout: ` ${pid} S node ${directory}/${name(1)}/adapter-child.js\n` }
    : { stderr: "", stdout: `p${pid}\0\nfcwd\0n${directory}/${name(2)}\0\nf4\0n${directory}/${name(3)}/state\0\n` };
  expect(Object.fromEntries(await scanReleaseProcesses(directory, { platform: "darwin", run }))).toEqual({
    [name(1)]: [pid], [name(2)]: [pid], [name(3)]: [pid],
  });
  await expect(scanReleaseProcesses(directory, { platform: "darwin",
    run: async file => file.endsWith("/ps") ? run(file) : { stdout: "", stderr: "" },
  })).rejects.toThrow(`lsof could not inspect PID ${pid}`);
});
