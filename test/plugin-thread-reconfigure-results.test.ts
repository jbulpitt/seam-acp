import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createThreadReconfigurePlugin } from "../packages/core/src/plugins/thread-reconfigure/index.js";
import type { BulkPlan, BulkRow } from "../packages/core/src/plugins/thread-reconfigure/ports.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const actor = { id: "admin", name: "Admin" };
const identity = { agent: "codex", model: "old", effort: "low", role: "worker", disableThreadPrefix: false, fastMode: false };
const planned: BulkRow = { before: { id: "thread", name: "Worker", parentId: "project", guildId: "guild", identity, preset: null },
  after: { ...identity, model: "new" }, status: "eligible", consequence: "reset" };

async function render(transport: "Discord" | "MCP", row: BulkRow, phase: "preview" | "result" | "unconfirmed" = "result") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-bulk-results-")); dirs.push(dir);
  const file = path.join(dir, "previews.json");
  const saved: BulkPlan & { result?: BulkRow[]; applying?: boolean } = {
    id: "preview", actor, origin: "origin", request: { scope: "all", targetModel: "new" }, rows: [planned], notes: [],
    ...(phase === "result" ? { result: [row] } : phase === "unconfirmed" ? { applying: true } : {}),
  };
  fs.writeFileSync(file, JSON.stringify([saved]));
  const ports = { preview: vi.fn(), apply: vi.fn() };
  const plugin = createThreadReconfigurePlugin(ports);
  await plugin.activate!({ storage: { path: () => file } } as never);
  let text: string;
  if (transport === "Discord") {
    const reply = vi.fn(async () => {});
    await plugin.contributions.slash!.find(c => c.leaf.name === "page")!.handle({ actor, threadId: "origin",
      string: (key: string) => key === "id" ? "preview" : null, reply } as never, {} as never);
    text = (reply.mock.calls as any)[0][0].embeds[0].description;
  } else {
    const result = await plugin.contributions.mcp!.find(c => c.descriptor.name === "thread_reconfiguration_page")!.handle({
      actor, threadId: "origin", args: { id: "preview" },
    }, {} as never);
    text = result.content.map(c => c.text).join("\n");
  }
  expect(ports.preview).not.toHaveBeenCalled(); expect(ports.apply).not.toHaveBeenCalled();
  return text;
}

describe.each(["Discord", "MCP"] as const)("%s bulk preview/result wording", transport => {
  it("warns about a planned reset in an eligible preview", async () => {
    const text = await render(transport, planned, "preview");
    expect(text).toContain("would reset context"); expect(text).toContain("saved not attempted; runtime not applied");
  });
  it.each([undefined, false])("reports a skipped busy row as no write, including legacy saved=%s", async saved => {
    const text = await render(transport, { ...planned, status: "skipped", reason: "busy or changed during preparation", saved });
    expect(text).toContain("skipped: busy or changed during preparation");
    expect(text).toContain("saved false; runtime not applied"); expect(text).not.toMatch(/context reset|would reset/);
  });
  it("reports a failure before the write without claiming a reset", async () => {
    const text = await render(transport, { ...planned, status: "failed", saved: false, reason: "Discord read failed" });
    expect(text).toContain("failed: Discord read failed"); expect(text).toContain("saved false; runtime not applied");
    expect(text).not.toMatch(/context reset|would reset/);
  });
  it.each([undefined, true])("keeps a failed write/runtime outcome uncertain when saved=%s", async saved => {
    const text = await render(transport, { ...planned, status: "failed", saved, runtime: "unverified", reason: "mirror interrupted" });
    expect(text).toContain("failed: mirror interrupted"); expect(text).toContain("reset unconfirmed");
    expect(text).toContain(`saved ${saved === undefined ? "unknown" : "true"}; runtime unverified`);
    expect(text).not.toContain("— context resets");
  });
  it("reports a successful reset separately from one waiting for busy work", async () => {
    const changed: BulkRow = { ...planned, status: "changed", saved: true, runtime: "next-acquisition" };
    const applied = await render(transport, changed);
    expect(applied).toContain("context reset;"); expect(applied).toContain("saved true; runtime next-acquisition");
    const pending = await render(transport, { ...changed, runtime: "pending" });
    expect(pending).toContain("context reset pending;"); expect(pending).toContain("saved true; runtime pending");
  });
  it("keeps a restored in-progress application planned and unconfirmed", async () => {
    const text = await render(transport, planned, "unconfirmed");
    expect(text).toContain("Started/unconfirmed"); expect(text).toContain("reset unconfirmed");
    expect(text).toContain("saved UNKNOWN; runtime UNKNOWN"); expect(text).not.toContain("— context resets");
  });
  it("does not infer a completed reset from a legacy result without a runtime outcome", async () => {
    const text = await render(transport, { ...planned, status: "changed", saved: true });
    expect(text).toContain("reset unconfirmed"); expect(text).toContain("saved true; runtime unverified");
  });
});
