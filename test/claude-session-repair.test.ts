import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { makeClaudeProfile } from "../packages/adapters/src/profiles/claude.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { force: true, recursive: true })));

it("keeps a copy before repairing a session and removes it when the session is deleted", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-repair-"));
  dirs.push(dir);
  const project = path.join(dir, "projects", "-synthetic-repo");
  mkdirSync(project, { recursive: true });
  const file = path.join(project, "session.jsonl");
  const original = [
    { type: "assistant", message: { content: [{ type: "text", text: "reply" }] } },
    { type: "user", message: { content: [{ type: "image", source: {} }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n");
  writeFileSync(file, original);
  const manager = makeClaudeProfile({ configDir: dir, defaultModel: "default" }).sessionManager!;

  await manager.repairSession!("/synthetic/repo", "session");

  const backups = readdirSync(project).filter((name) => name.endsWith(".bak"));
  expect(backups).toHaveLength(1);
  expect(readFileSync(path.join(project, backups[0]!), "utf8")).toBe(original);
  expect(readFileSync(file, "utf8")).not.toBe(original);

  await manager.deleteSession("/synthetic/repo", "session");
  expect(readdirSync(project)).toEqual([]);
});
