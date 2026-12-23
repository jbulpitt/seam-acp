import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeProjectSlug, makeClaudeProfile } from "@seam/adapters";
import { claudeProjectSlug as relocateSlug } from "../packages/core/src/core/relocate-repo.js";

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "seam-claude-slug-")));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Saves a transcript where Claude Code would for `folder`, then lists sessions for `cwd`. */
async function listed(folderName: string, cwd: string): Promise<string[]> {
  const project = path.join(root, "projects", folderName);
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "session-1.jsonl"), JSON.stringify({
    type: "user", timestamp: "2026-12-22T12:00:00Z", message: { content: "fixture prompt" },
  }) + "\n");
  const manager = makeClaudeProfile({ configDir: root, defaultModel: "default" }).sessionManager!;
  return (await manager.listSessions(cwd)).map(session => session.sessionId);
}

describe("Claude project folder names", () => {
  it("lists sessions for a folder with underscores and other punctuation (#1310)", async () => {
    const cwd = "/fixture/G_1 (copy)/repo.b";
    expect(await listed("-fixture-G-1--copy--repo-b", cwd)).toEqual(["session-1"]);
  });

  it("finds sessions of a symlinked folder under its real path", async () => {
    const target = path.join(root, "real_repo");
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(root, "link"));
    const folderName = target.replace(/[^a-zA-Z0-9]/g, "-");
    expect(await listed(folderName, path.join(root, "link"))).toEqual(["session-1"]);
  });

  it("cuts a name past 200 characters and appends a hash of the path", () => {
    const cwd = "/srv/" + "a".repeat(120) + "/" + "b_c.".repeat(30);
    const plain = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    expect(claudeProjectSlug(cwd)).toBe(`${plain.slice(0, 200)}-am6idk`);
  });

  it("gives repository relocation the same name", () => {
    expect(relocateSlug("/home/operator/Projects/G_1.0")).toBe("-home-operator-Projects-G-1-0");
  });
});
