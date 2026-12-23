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

describe("bulk apply that outlasts the caller", () => {
  async function started() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-bulk-results-")); dirs.push(dir);
    const file = path.join(dir, "previews.json");
    fs.writeFileSync(file, JSON.stringify([{ id: "preview", actor, origin: "origin",
      request: { scope: "all", targetModel: "new" }, rows: [planned], notes: [] }]));
    let finish!: (rows: BulkRow[]) => void; let fail!: (error: Error) => void;
    const ports = { preview: vi.fn(), apply: vi.fn(() => new Promise<BulkRow[]>((done, refuse) => { finish = done; fail = refuse; })) };
    const plugin = createThreadReconfigurePlugin(ports);
    const warn = vi.fn();
    await plugin.activate!({ storage: { path: () => file }, logger: { warn } } as never);
    const call = async (name: string) => (await plugin.contributions.mcp!.find(c => c.descriptor.name === name)!.handle({
      actor, threadId: "origin", args: { id: "preview" },
    }, {} as never)).content.map(c => c.text).join("\n");
    vi.useFakeTimers();
    try {
      const answer = call("apply_thread_reconfiguration");
      await vi.advanceTimersByTimeAsync(10_000);
      const early = await answer;
      expect(early).toContain("Preview ID preview"); expect(early).toContain("Still applying");
    } finally { vi.useRealTimers(); }
    return { dir, warn, call, finish, fail, ports, saved: () => JSON.parse(fs.readFileSync(file, "utf8"))[0] };
  }

  it("answers with the id, then shows the results on the page", async () => {
    const h = await started();
    await expect(h.call("apply_thread_reconfiguration")).rejects.toThrow("has started");
    h.finish([{ ...planned, status: "changed", saved: true, runtime: "next-acquisition" }]);
    await vi.waitFor(() => expect(h.saved().result).toHaveLength(1));
    const page = await h.call("thread_reconfiguration_page");
    expect(page).toContain("Result preview"); expect(page).not.toContain("Still applying");
    expect(h.ports.apply).toHaveBeenCalledTimes(1);
  });
  it("keeps the real cause when the background apply stops", async () => {
    const h = await started();
    const error = new Error("database is closed");
    h.fail(error);
    await vi.waitFor(async () => expect(await h.call("thread_reconfiguration_page")).toContain("Apply stopped: database is closed"));
    expect(h.warn).toHaveBeenCalledWith({ err: error, preview: "preview" }, "bulk apply stopped");
  });
  it("logs results it could not save", async () => {
    const h = await started();
    fs.rmSync(h.dir, { recursive: true });
    h.finish([{ ...planned, status: "changed", saved: true, runtime: "next-acquisition" }]);
    await vi.waitFor(() => expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({ preview: "preview" }), "bulk apply results not saved"));
  });
});
