import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readSessiondProcessIdentity } from "../packages/bridge/src/sessiond-server.js";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function readWhenPresent(file: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  do {
    try { return await fs.readFile(file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await delay(10);
  } while (Date.now() < deadline);
  throw new Error(`timed out waiting for ${file}`);
}

it("publishes native-tree PIDs only after the complete JSON is written", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-native-publication-"));
  const target = path.join(root, "8912.json");
  const ready = path.join(root, "opened");
  const release = path.join(root, "release");
  const finished = path.join(root, "written");
  const preload = path.join(root, "pause-write.mjs");
  // Hold the actual fixture write after open/truncate, before its first byte.
  await fs.writeFile(preload, `
    import fs from "node:fs";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, data, options) => {
      if (typeof file !== "string" || path.dirname(file) !== ${JSON.stringify(root)}
          || !path.basename(file).startsWith("8912.json")) return write(file, data, options);
      const fd = fs.openSync(file, "w");
      try {
        write(${JSON.stringify(`${ready}.tmp`)}, JSON.stringify({ file, data }));
        fs.renameSync(${JSON.stringify(`${ready}.tmp`)}, ${JSON.stringify(ready)});
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(${JSON.stringify(release)})) {
          if (Date.now() >= deadline) throw new Error("publication gate was not released");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        fs.writeSync(fd, data);
      } finally { fs.closeSync(fd); }
      write(${JSON.stringify(finished)}, "complete");
    };
    syncBuiltinESMExports();
  `);
  const child = spawn(process.execPath, ["--import", preload,
    fileURLToPath(new URL("./fixtures/native-tree-agent.mjs", import.meta.url)), "--native"], {
    detached: true, stdio: "ignore",
    env: { ...process.env, SEAM_NATIVE_TREE_FIXTURE: root, SEAM_NATIVE_TREE_SLOT: "8912" },
  });
  const exited = once(child, "exit");
  await once(child, "spawn");
  const identity = child.pid && readSessiondProcessIdentity(child.pid);
  let toolPid: number | undefined;
  try {
    const publication = JSON.parse(await readWhenPresent(ready)) as { file: string; data: string };
    const expected = JSON.parse(publication.data);
    toolPid = expected.tool;
    const duringWrite = await fs.readFile(target, "utf8").then(
      text => {
        try { return { tree: JSON.parse(text) }; }
        catch (error) { return { bytes: Buffer.byteLength(text), error: String(error) }; }
      }, error => ({ code: (error as NodeJS.ErrnoException).code }));
    await fs.writeFile(release, "release");
    await readWhenPresent(finished);
    const completed = JSON.parse(await readWhenPresent(target));
    expect(completed).toEqual(expected);
    expect(completed.native).toBe(child.pid);
    expect(readSessiondProcessIdentity(completed.tool)).toBeDefined();
    expect(duringWrite).toEqual({ code: "ENOENT" });
  } finally {
    await fs.writeFile(release, "release");
    if (identity && readSessiondProcessIdentity(identity.pid)?.started === identity.started) {
      process.kill(-identity.pid, "SIGKILL");
    }
    await exited;
    const deadline = Date.now() + 5_000;
    while (toolPid && readSessiondProcessIdentity(toolPid) && Date.now() < deadline) await delay(10);
    expect(child.pid && readSessiondProcessIdentity(child.pid)).toBeUndefined();
    expect(toolPid && readSessiondProcessIdentity(toolPid)).toBeUndefined();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 20_000);
