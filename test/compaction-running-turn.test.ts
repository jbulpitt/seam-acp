import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

/** A typed turn is waiting on the agent; only the compaction's model calls are stubbed. */
async function duringTypedTurn() {
  const h = await savedSessionHost({ ...executables, promptGate: true });
  await writeFile(path.join(h.root, "compact.md"), "Summarize.");
  const router = h.makeRouter();
  const orch = h.makeOrchestrator(router, {
    sendPanel: async (channel: unknown) => ({ channel, id: "fixture-card" }),
    fetchThreadMessages: async () => [{ authorIsBot: false, authorName: "Fixture", text: "earlier work" }],
  });
  const seeded = vi.fn(async () => "compacted");
  Object.assign(orch as any, {
    seedNewSession: seeded,
    runPremiumCompactionForSession: async () => ({ assembledSeed: "SEED", stats: { chunks: 1 } }),
    formatPremiumReport: () => "report",
    buildDefaultCompactionSeed: async () => ({ seed: "SEED", keptTurns: 1, summarizedTurns: 0, pinnedCount: 0 }),
    compactionModelFor: () => "default",
    compactionWindowFor: () => 100_000,
    makeCompactionRunAgent: () => async () => "SUMMARY",
  });
  const channel = { platform: "discord", id: h.record.channelRef };
  await orch.submitUserMessage({ channel, messageId: "typed-1", authorId: "fixture-user", authorIsBot: false, text: "work" });
  await vi.waitFor(async () => expect((await h.requests()).some(r => r.method === "session/prompt")).toBe(true),
    { timeout: 10_000 });
  const record = () => h.store.get(h.record.id)!;
  return { h, router, orch, channel, record, seeded };
}
type Turn = Awaited<ReturnType<typeof duringTypedTurn>>;

const browser = (t: Turn) => (t.orch as any).makeSessionActions(t.record(), t.router.getProfile("codex", "fixture"),
  {}, { agentId: "codex", location: "fixture" }, t.h.root);
const importSession = (t: Turn) => {
  const actions = browser(t);
  actions.summarize = async (_id: string, _kind: string, _cwd: string, complete: (summary: string) => Promise<void>) =>
    complete("SUMMARY");
  return actions.import(t.record().acpSessionId, t.h.root, "default", async () => {});
};
const routes: Array<[string, (t: Turn) => Promise<unknown>]> = [
  ["the compact tool", t => t.orch.compactThread(t.record())],
  ["Compact from Thread", t => browser(t).compactFromThread(t.channel)],
  ["the session browser's Compact", t => browser(t).compact(t.record().acpSessionId, t.record().acpSessionId)],
  ["the session browser's Import", importSession],
];

/** Starts the compaction and lets it run as far as it can while the turn is still going. */
async function startCompaction(t: Turn, run: () => Promise<unknown>) {
  let settled = false;
  const done = run().finally(() => { settled = true; });
  done.catch(() => {});
  await vi.waitFor(() => expect(t.seeded).toHaveBeenCalled(), { timeout: 10_000 });
  await new Promise(resolve => setTimeout(resolve, 500));
  return { done, settled: () => settled };
}

describe("a compaction that finishes during a message's turn (#1398)", () => {
  it.each(routes)("by %s attaches the new session after the turn", async (_name, compact) => {
    const t = await duringTypedTurn();
    try {
      const saved = t.record().acpSessionId;
      const compaction = await startCompaction(t, () => compact(t));
      expect(compaction.settled()).toBe(false);
      expect(t.record().acpSessionId).toBe(saved);

      await t.h.releasePrompt();
      await compaction.done;

      expect(t.record().acpSessionId).toBe("compacted");
      expect(t.h.store.turnAttempts.get("inbound-typed-1")!.outcome).toMatchObject({ status: "completed" });
      expect(t.h.notices.map(n => n.text).join("\n")).toContain("ORIGINAL_FINISHED");
    } finally { await t.h.close(); }
  }, 40_000);

  it("still attaches when an admin force-recovers the thread during the wait", async () => {
    const t = await duringTypedTurn();
    try {
      const compaction = await startCompaction(t, () => t.orch.compactThread(t.record()));

      await t.orch.recoverChannel(t.h.record.channelRef, "force");
      await t.h.releasePrompt();
      await compaction.done;

      expect(t.record().acpSessionId).toBe("compacted");
    } finally { await t.h.close(); }
  }, 40_000);

  it.each([
    ["a button", (t: Turn) => t.orch.compactThread(t.record()), "Run `/seam info sessions` to attach it."],
    ["Import", importSession, "Run Import again after the restart."],
  ])("leaves the turn to the next controller when Seam restarts during %s's wait", async (_who, run, next) => {
    const t = await duringTypedTurn();
    try {
      const saved = t.record().acpSessionId;
      const compaction = await startCompaction(t, () => run(t));

      (t.orch as any).restartCutoff = true;
      await t.h.releasePrompt();

      await expect(compaction.done).rejects.toThrow(`Seam restarted before \`compacted\` was attached. ${next}`);
      expect(t.record().acpSessionId).toBe(saved);
    } finally { await t.h.close(); }
  }, 40_000);

  it("keeps the compact tool's dispatch pending through a restart and says it runs again", async () => {
    const t = await duringTypedTurn();
    try {
      const spec = { id: "compact-1", target: t.h.record.channelRef, kind: "compact" as const,
        session: "live" as const, prompt: "compact", createdUtc: new Date().toISOString() };
      t.h.store.turnAttempts.admit(spec);
      const compaction = await startCompaction(t, () => t.orch.dispatchInjectTurn(spec));

      (t.orch as any).restartCutoff = true;
      await t.h.releasePrompt();

      await expect(compaction.done).rejects.toThrow(
        "Seam restarted before `compacted` was attached. The compaction runs again after the restart.");
      expect(t.h.store.turnAttempts.get(spec.id)!.state).toBe("pending");
    } finally { await t.h.close(); }
  }, 40_000);
});
