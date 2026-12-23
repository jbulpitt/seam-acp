import { afterEach, describe, expect, it, vi } from "vitest";
import { namingFixture } from "./plugin-naming-fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

// Discord's limit as discord.js shows it: the rename call simply does not resolve for minutes.
async function heldRename() {
  const h = await namingFixture();
  cleanups.push(h.close);
  const record = await h.create();
  let release!: () => void;
  const window = new Promise<void>(resolve => { release = resolve; });
  h.renameThread.mockClear();
  h.renameThread.mockImplementationOnce(async (channel, name) => { await window; h.names.set(channel.id, name); });
  const role = async (value: string) => {
    const row = h.store.get(record.id)!;
    h.store.upsert({ ...row, configJson: h.store.writeConfig({ ...h.store.readConfig(row), role: value }) });
    await h.orchestrator.flushIdentityEffects(record.id);
  };
  const prefix = () => h.store.get(record.id)!.namePrefix;
  return { ...h, record, role, prefix, release };
}

describe("a thread rename Discord is holding", () => {
  it("does not hold the caller, sends only the newest name, and stores its prefix once it lands", async () => {
    const h = await heldRename();
    const title = h.names.get("thread");
    const prefix = h.prefix();
    await h.role("qa");
    await h.role("worker");
    await h.role("orchestrator");
    // Still the old title, and the stored prefix still matches it, so a restart here loses nothing.
    expect(h.names.get("thread")).toBe(title);
    expect(h.prefix()).toBe(prefix);

    h.release();
    await vi.waitFor(() => expect(h.names.get("thread")).toMatch(/🪄.*my task$/u));
    expect(h.renameThread.mock.calls.map(([, name]) => name)).toEqual([expect.stringContaining("🧪"), expect.stringContaining("🪄")]);
    expect(h.names.get("thread")!.startsWith(h.prefix()!)).toBe(true);
  }, 30_000);

  it("says the title will follow, and a later change keeps the newest base name", async () => {
    const h = await heldRename();
    await h.role("qa");
    const { reply, editReply } = await h.slash("rename", { "role-name": true });
    expect(JSON.stringify([...reply.mock.calls, ...editReply.mock.calls])).toContain("when Discord allows it");

    const unchanged = { before: "same", after: "same", changed: false };
    const caller = h.store.get(h.record.id)!;
    const shown = await h.orchestrator.presentThreadConfigurationChange(caller, caller, {
      ok: true, sessionReset: false, runtimeReloaded: false, warnings: [], threadIdentityUpdated: true,
      applied: { agent: "codex", model: "gpt-6.1-sol", effort: "auto", role: "qa", location: "local" },
      changes: { agent: unchanged, model: unchanged, effort: unchanged, role: unchanged, disableThreadPrefix: unchanged, fastMode: unchanged },
    } as never);
    expect(shown).toMatchObject({ threadIdentityUpdated: false, threadTitlePending: true });
    await h.role("orchestrator");
    h.release();
    // The base asked for last is "qa", though Discord still showed "my task" when the role changed again.
    await vi.waitFor(() => expect(h.names.get("thread")).toMatch(/🪄.* qa$/u));
  }, 30_000);
});
