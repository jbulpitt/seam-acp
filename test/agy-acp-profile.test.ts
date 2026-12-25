/** #1098 pilot: `agy-acp` is offered only by flag and launches `agy acp` in the session folder. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadHostAdapters } from "../packages/bridge/src/inventory.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function host(extra: NodeJS.ProcessEnv = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-acp-")));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "agy"), "#!/bin/sh\necho \"$*\"\npwd\nenv\n", { mode: 0o755 });
  const env = { AGY_ENABLED: "true", AGY_PIN: "unpinned", AGY_DEFAULT_MODEL: "gemini-test-low",
    HOME: dir, PATH: `${dir}:/usr/bin:/bin`, PROVIDER_SECRET: "not for agy", ...extra };
  return { dir, adapters: loadHostAdapters("copilot", { env, cwd: dir, exists: (bin) => bin === "agy" }) };
}

describe("agy-acp", () => {
  it("is off unless the host enables it", () => {
    const { adapters } = host();
    expect([...adapters.keys()]).toContain("agy");
    expect(adapters.has("agy-acp")).toBe(false);
  });

  it("runs `agy acp` in the session folder with self-update off and an approved environment", async () => {
    const { dir, adapters } = host({ AGY_ACP_ENABLED: "true" });
    const session = path.join(dir, "project");
    fs.mkdirSync(session);
    const child = adapters.get("agy-acp")!.spawn(undefined, undefined, [], { cwd: session });
    let output = "";
    for await (const chunk of child.stdout) output += chunk;
    const [argv, cwd, ...environment] = output.trim().split("\n");
    expect(argv).toBe("acp");
    expect(cwd).toBe(session);
    expect(environment).toContain("AGY_CLI_DISABLE_AUTO_UPDATE=true");
    expect(environment.join("\n")).not.toContain("PROVIDER_SECRET");
  });
});
