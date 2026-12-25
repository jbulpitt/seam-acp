import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { makeCodexProfile } from "@seam/adapters";

// codex-acp makes a second model call after every turn unless this is "false".
const FLAG = "CODEX_ACP_PROMPT_SUGGESTIONS";
const dir = mkdtempSync(path.join(os.tmpdir(), "codex-suggestions-"));
const stub = path.join(dir, "codex-acp");
writeFileSync(stub, `#!${process.execPath}\nprocess.stdout.write(process.env.${FLAG} ?? "unset");\n`);
chmodSync(stub, 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllEnvs(); });

/** What the spawned agent sees, through the same `spawn()` every host uses. */
async function spawnedValue(opts: { id?: string; extraEnv?: Record<string, string> } = {}): Promise<string> {
  const child = makeCodexProfile({ defaultModel: "default", cliPath: stub, ...opts }).spawn();
  let out = "";
  child.stdout!.on("data", (chunk) => { out += String(chunk); });
  await new Promise((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
  return out;
}

describe("Codex next-prompt suggestions", () => {
  it.each(["codex", "ollama-cloud"])("are off for %s", async (id) => {
    vi.stubEnv(FLAG, undefined);
    expect(await spawnedValue({ id })).toBe("false");
  });

  it("stay as the host set them", async () => {
    vi.stubEnv(FLAG, "true");
    expect(await spawnedValue()).toBe("true");
  });

  it("stay as the profile set them", async () => {
    vi.stubEnv(FLAG, undefined);
    expect(await spawnedValue({ extraEnv: { [FLAG]: "true" } })).toBe("true");
  });
});
