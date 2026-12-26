import { testSessionRouter, testSessionStore } from "./helpers/session-fixture.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import {
  CARD_RESULT_BODY_MAX_BYTES,
  CARD_RESULT_FILENAME_MAX_BYTES,
  CardResultVault,
  type CardResultVaultOptions,
} from "../packages/core/src/core/card-result-vault.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import type { SessionRecord, StructuredPanel } from "../packages/core/src/core/types.js";
import type { ChannelRef, MessageRef } from "../packages/core/src/platforms/chat-adapter.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";

const silent = pino({ level: "silent" }) as unknown as Logger;

const record = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "discord:thread-c",
  platform: "discord",
  channelRef: "thread-c",
  parentRef: null,
  agentId: "claude",
  acpSessionId: "acp-active",
  repoPath: "/repo",
  configJson: "{}",
  createdUtc: "2026-01-01T00:00:00Z",
  updatedUtc: "2026-01-01T00:00:00Z",
  ...over,
});

/** A stubbed premium-compaction result — the shape formatPremiumReport +
 *  compactThread read (assembledSeed / stats / pinnedFacts). */
const fakeResult = () => ({
  assembledSeed: "## Assembled seed\nverbatim + pinned facts",
  stats: { chunks: 4 },
  pinnedFacts: { corrections: [], constraints: [], decisions: [], openTodos: [], activePaths: [], rules: [] },
  analysisExecutor: { id: "agy", displayName: "AGY", model: "gemini-3.8-flash-high" },
});

/** Build an Orchestrator with just enough stubbed deps to exercise the compact
 *  primitive, plus recorders for the store writes it makes. The pipeline + seed
 *  are stubbed on the instance so the test never runs a real runtime. */
function makeOrch(over?: {
  profile?: unknown;
  cfg?: { model?: string; reasoningEffort?: string };
  /** The row the store hands back — `null` models a deleted thread. */
  stored?: SessionRecord | null;
  /** Runs between the CAS read and the CAS write, to inject a race. */
  onCasRead?: (bound: { value: string }) => void;
  /** Runs INSIDE the compaction pipeline, i.e. after `observedAtStart` is read. */
  duringPipeline?: (bound: { value: string }, record: SessionRecord) => void;
}) {
  const upserts: SessionRecord[] = [];
  const invalidated: Array<{ id: string; opts: unknown }> = [];
  const deletes: string[] = [];
  const casCalls: Array<{ id: string; expected: string; next: string; ok: boolean }> = [];
  const profile =
    over?.profile !== undefined
      ? over.profile
      : { id: "claude", displayName: "Claude", sessionManager: { name: "fake-manager" } };

  const router = testSessionRouter({
    listProfiles: () => [],
    describeConfig: (r: SessionRecord) => ({
      agent: { value: r.agentId, source: "session config" },
      model: { value: (over?.cfg ?? { model: "opus" }).model ?? "default", source: "session config" },
      effort: { value: (over?.cfg ?? { reasoningEffort: "high" }).reasoningEffort ?? null, source: "session config" },
      location: { value: "local", source: "default" },
      cwd: { value: r.repoPath, source: "session config" },
    }),
    getProfile: () => profile,
    invalidate: async (id: string, opts: unknown) => {
      invalidated.push({ id, opts });
    },
  });
  // A real-ish binding cell, so the compare-and-swap is genuinely exercised
  // rather than asserted against a recorder that always says yes.
  const stored = over?.stored === undefined ? record() : over.stored;
  const bound = { value: stored?.acpSessionId ?? "" };
  const store = testSessionStore({
    readConfig: () => over?.cfg ?? { model: "opus", reasoningEffort: "high" },
    get: (_id: string) => (stored ? { ...stored, acpSessionId: bound.value } : null),
    compareAndSwapAcpSession: (id: string, expected: string, next: string) => {
      over?.onCasRead?.(bound);
      const ok = bound.value === expected;
      if (ok) bound.value = next;
      casCalls.push({ id, expected, next, ok });
      return ok;
    },
    upsert: (r: SessionRecord) => {
      upserts.push(r);
    },
    // A destructive method the primitive must NEVER call (non-destructiveness).
    deleteSession: (id: string) => {
      deletes.push(id);
    },
    recordDelegation: () => {},
    updateDelegationStatus: () => {},
  });
  const config = {
    DATA_DIR: "/tmp/none",
    REPOS_ROOT: "/repo",
    TURN_TIMEOUT_SECONDS: 60,
    DEFAULT_MODEL: "default",
    CHANNEL_PRESETS_FILE: undefined,
    SEAM_CONFIG_MUTATION_TIER_C_ENABLED: false,
    channelPresets: new Map(),
    threadPresets: new Map(),
  };
  const orch = new Orchestrator({
    logger: silent,
    config: config as any,
    adapter: {} as any,
    router: router as any,
    store: store as any,
    renderer: {} as any,
  });

  // Stub the two heavy privates the primitive delegates to.
  const sessionCalls: any[] = [];
  const discordCalls: any[] = [];
  const seedCalls: any[] = [];
  (orch as any).runPremiumCompactionForSession = async (args: any) => {
    sessionCalls.push(args);
    over?.duringPipeline?.(bound, stored as SessionRecord);
    return fakeResult();
  };
  (orch as any).runPremiumCompactionForDiscord = async (args: any) => {
    discordCalls.push(args);
    over?.duringPipeline?.(bound, stored as SessionRecord);
    return fakeResult();
  };
  (orch as any).seedNewSession = async (args: any) => {
    seedCalls.push(args);
    return "sess-new";
  };

  return { orch, upserts, invalidated, deletes, sessionCalls, discordCalls, seedCalls, casCalls, bound };
}

describe("Orchestrator.compactThread", () => {
  it("seeds a new session and SWAPS the active binding when the compacted session was active", async () => {
    const t = makeOrch();
    const res = await t.orch.compactThread(record());

    // A brand-new session was seeded from the assembled summary...
    expect(t.seedCalls).toHaveLength(1);
    expect(t.seedCalls[0].summary).toContain("Assembled seed");
    // ...carrying the thread's own model/effort config.
    expect(t.seedCalls[0].model).toBe("opus");
    expect(t.seedCalls[0].effort).toBe("high");

    // Returned facts.
    expect(res.newSessionId).toBe("sess-new");
    expect(res.originalSessionId).toBe("acp-active");
    expect(res.wasActive).toBe(true);
    expect(res.stats.chunks).toBe(4);
    expect(res.analysisExecutor).toEqual({
      id: "agy",
      displayName: "AGY",
      model: "gemini-3.8-flash-high",
    });
    expect(res.reportMarkdown).toContain("Premium compaction report");
    expect(res.reportMarkdown).toContain("AGY · gemini-3.8-flash-high");

    // #179: rebound through a compare-and-swap on the ONE column, expecting the
    // session that was compacted — never a whole-record write-back of a
    // ten-minute-old snapshot.
    expect(res.attachment).toEqual({ attached: true, reason: "swapped" });
    expect(t.casCalls).toEqual([
      { id: "discord:thread-c", expected: "acp-active", next: "sess-new", ok: true },
    ]);
    expect(t.bound.value).toBe("sess-new");
    expect(t.upserts).toHaveLength(0);
    expect(t.invalidated).toHaveLength(1);
    expect(t.invalidated[0]).toEqual({ id: "discord:thread-c", opts: { clearAcpSession: false, outgoingSessionId: "acp-active" } });

    // Non-destructive: the original session was never deleted, and its id is
    // returned so it stays recoverable.
    expect(t.deletes).toHaveLength(0);
    expect(res.originalSessionId).not.toBe(res.newSessionId);

    // Default source ran the session-history pipeline, on the active session.
    expect(t.sessionCalls).toHaveLength(1);
    expect(t.sessionCalls[0].sessionId).toBe("acp-active");
    expect(t.discordCalls).toHaveLength(0);
  });

  it("does NOT swap the active binding when compacting a NON-active session", async () => {
    const t = makeOrch();
    const res = await t.orch.compactThread(record(), { sessionId: "acp-older" });

    expect(res.wasActive).toBe(false);
    expect(res.attachment).toEqual({ attached: false, reason: "source-inactive" });
    expect(res.originalSessionId).toBe("acp-older");
    expect(res.newSessionId).toBe("sess-new");
    // A new session was still seeded (compaction ran)...
    expect(t.seedCalls).toHaveLength(1);
    // ...but the thread's active binding is untouched — no write was even
    // attempted, so there is nothing for a race to lose.
    expect(t.casCalls).toHaveLength(0);
    expect(t.bound.value).toBe("acp-active");
    expect(t.upserts).toHaveLength(0);
    expect(t.invalidated).toHaveLength(0);
    // Pipeline ran against the explicitly-targeted session.
    expect(t.sessionCalls[0].sessionId).toBe("acp-older");
  });

  // ---------------------------------------------------------------------
  // #179 — the decision is taken at COMPLETION, from the store
  // ---------------------------------------------------------------------

  it("attaches an UNBOUND thread when the caller asked to (the post-agent-switch case)", async () => {
    // The reported flow: an agent switch cleared the binding, then the operator
    // compacted a session picked from the browser. The old start-of-job boolean
    // made this `wasActive: false` and left the seeded session pointed at by
    // nothing at all.
    const t = makeOrch({ stored: record({ acpSessionId: "" }) });
    const res = await t.orch.compactThread(record({ acpSessionId: "" }), {
      sessionId: "acp-older",
      attachIntent: "attach",
    });

    expect(res.attachment).toEqual({ attached: true, reason: "bound-unbound" });
    expect(t.casCalls).toEqual([
      { id: "discord:thread-c", expected: "", next: "sess-new", ok: true },
    ]);
    expect(t.bound.value).toBe("sess-new");
    expect(t.invalidated).toHaveLength(1);
  });

  it("leaves an UNBOUND thread alone for a programmatic compaction (default intent)", async () => {
    // Negative control for the case above: the same state, without the operator
    // authority, must keep today's conservative behaviour.
    const t = makeOrch({ stored: record({ acpSessionId: "" }) });
    const res = await t.orch.compactThread(record({ acpSessionId: "" }), { sessionId: "acp-older" });

    expect(res.attachment).toEqual({ attached: false, reason: "source-inactive" });
    expect(t.casCalls).toHaveLength(0);
    expect(t.bound.value).toBe("");
  });

  it("preserves a binding changed DURING the run instead of overwriting it", async () => {
    // The snapshot says the compacted session was active; the store says the
    // operator moved on. The newer deliberate choice wins.
    const t = makeOrch({ stored: record({ acpSessionId: "acp-someone-else" }) });
    const res = await t.orch.compactThread(record({ acpSessionId: "acp-active" }), {
      attachIntent: "attach",
    });

    expect(res.attachment).toEqual({ attached: false, reason: "rebound-elsewhere" });
    expect(res.wasActive).toBe(false);
    expect(t.casCalls).toHaveLength(0);
    expect(t.bound.value).toBe("acp-someone-else");
    expect(t.invalidated).toHaveLength(0);
  });

  it("loses the compare-and-swap to a write that lands after the read", async () => {
    // The last narrow race: the decision read "still on the source", then a
    // concurrent attach committed before our UPDATE. SQLite refuses the write
    // and we must report it unattached rather than claim a swap.
    const t = makeOrch({
      onCasRead: (bound) => {
        bound.value = "acp-raced-in";
      },
    });
    const res = await t.orch.compactThread(record(), { attachIntent: "attach" });

    expect(t.casCalls).toEqual([
      { id: "discord:thread-c", expected: "acp-active", next: "sess-new", ok: false },
    ]);
    expect(res.attachment).toEqual({ attached: false, reason: "rebound-elsewhere" });
    expect(res.wasActive).toBe(false);
    expect(t.bound.value).toBe("acp-raced-in");
    // Nothing was invalidated: the runtime still belongs to the winner.
    expect(t.invalidated).toHaveLength(0);
  });

  it("is idempotent when the thread is already on the seeded session", async () => {
    const t = makeOrch({ stored: record({ acpSessionId: "sess-new" }) });
    const res = await t.orch.compactThread(record({ acpSessionId: "acp-active" }), {
      attachIntent: "attach",
    });

    expect(res.attachment).toEqual({ attached: true, reason: "already-attached" });
    expect(t.casCalls).toHaveLength(0); // no write needed
    expect(t.invalidated).toHaveLength(0);
  });

  it("writes nothing when the session record disappeared mid-run", async () => {
    const t = makeOrch({ stored: null });
    const res = await t.orch.compactThread(record(), { attachIntent: "attach" });

    expect(res.attachment).toEqual({ attached: false, reason: "record-gone" });
    expect(t.casCalls).toHaveLength(0);
    expect(t.upserts).toHaveLength(0);
  });

  // ---------------------------------------------------------------------
  // #179 blocker 1 — the "before" is captured BEFORE the pipeline
  // ---------------------------------------------------------------------

  it("does not undo a DETACH that happened during the run (source → unbound)", async () => {
    // The operator detached the very session being compacted. Re-binding its
    // compaction would quietly undo that.
    //
    // This is also the test that pins WHERE `observedAtStart` is read: the
    // pipeline mutates the shared `record` too, so a completion-time read would
    // see ""=="" , call it "no change", and take the unbound→attach branch.
    // `snapshot` is the SAME object the store hands back and the same one the
    // browser would hold for ten minutes — which is the point: the pipeline
    // mutates it mid-run, exactly as another surface writing back would, so a
    // completion-time read of `record.acpSessionId` would see ""=="" and call
    // it "no change".
    const snapshot = record({ acpSessionId: "acp-active" });
    const t = makeOrch({
      stored: snapshot,
      duringPipeline: (bound, stored) => {
        bound.value = "";
        stored.acpSessionId = "";
      },
    });
    const res = await t.orch.compactThread(snapshot, { attachIntent: "attach" });

    expect(res.attachment).toEqual({ attached: false, reason: "rebound-elsewhere" });
    expect(t.casCalls).toHaveLength(0);
    expect(t.bound.value).toBe(""); // still detached, as they left it
  });

  it("does not swap on an ATTACH that happened during the run (unbound → source)", async () => {
    // Started unbound; the operator attached the session being compacted while
    // it ran. Swapping it onto the compaction is a guess about intent — they
    // asked for that session, not its successor.
    const snapshot = record({ acpSessionId: "" });
    const t = makeOrch({
      stored: snapshot,
      duringPipeline: (bound, stored) => {
        bound.value = "acp-older";
        stored.acpSessionId = "acp-older";
      },
    });
    const res = await t.orch.compactThread(snapshot, {
      sessionId: "acp-older",
      attachIntent: "attach",
    });

    expect(res.attachment).toEqual({ attached: false, reason: "rebound-elsewhere" });
    expect(t.casCalls).toHaveLength(0);
    expect(t.bound.value).toBe("acp-older");
  });

  it("still swaps when nothing moved (positive control for both above)", async () => {
    const t = makeOrch();
    const res = await t.orch.compactThread(record(), { attachIntent: "attach" });
    expect(res.attachment).toEqual({ attached: true, reason: "swapped" });
    expect(t.bound.value).toBe("sess-new");
  });

  it("re-syncs the caller's stale snapshot from the store", async () => {
    // The session browser holds `record` for its whole 10-minute life and
    // renders "🟢 Active" from it. If a completion does not write back, a
    // just-compacted session keeps rendering as inactive.
    const snapshot = record();
    const t = makeOrch({ stored: snapshot });
    await t.orch.compactThread(snapshot, { attachIntent: "attach" });
    expect(snapshot.acpSessionId).toBe("sess-new");
  });

  it("runs the Discord-history pipeline when source is 'discord'", async () => {
    const t = makeOrch();
    await t.orch.compactThread(record(), { source: "discord" });
    expect(t.discordCalls).toHaveLength(1);
    expect(t.sessionCalls).toHaveLength(0);
  });

  it("refuses when the thread has no active session and none is given", async () => {
    const t = makeOrch();
    await expect(t.orch.compactThread(record({ acpSessionId: "" }))).rejects.toThrow(/no active session/);
  });
});

// -------------------------------------------------------------------------
// Dispatch-kind branch: kind:"compact" runs the primitive (not an inject-turn)
// -------------------------------------------------------------------------

/** A spy adapter recording panel/file posts. */
function spyAdapter() {
  const calls = {
    sendPanel: [] as StructuredPanel[],
    editPanel: [] as StructuredPanel[],
    sendMessage: [] as string[],
    editMessage: [] as string[],
    sendFile: [] as string[],
  };
  const adapter = {
    async sendPanel(_c: ChannelRef, panel: StructuredPanel): Promise<MessageRef> {
      calls.sendPanel.push(panel);
      return { channel: _c, id: `msg-${calls.sendPanel.length}` };
    },
    async editPanel(_ref: MessageRef, panel: StructuredPanel): Promise<void> {
      calls.editPanel.push(panel);
    },
    async sendMessage(_c: ChannelRef, text: string): Promise<MessageRef> {
      calls.sendMessage.push(text);
      return { channel: _c, id: `msg-txt-${calls.sendMessage.length}` };
    },
    async editMessage(_ref: MessageRef, text: string): Promise<void> {
      calls.editMessage.push(text);
    },
    async sendFile(_c: ChannelRef, file: { data: Buffer; filename: string }): Promise<MessageRef> {
      calls.sendFile.push(file.filename);
      return { channel: _c, id: "file-1" };
    },
  };
  return { adapter, calls };
}

describe("Orchestrator.dispatchInjectTurn — compact branch", () => {
  const compactSpec = (over: Partial<DispatchSpec> = {}): DispatchSpec => ({
    id: "disp-1",
    target: "thread-target",
    prompt: "[seam-compact] compact thread thread-target (session history)",
    session: "live",
    kind: "compact",
    returnTo: "thread-actor",
    correlationId: "disp-1",
    createdUtc: "2026-01-01T00:00:00Z",
    ...over,
  });

  function makeDispatchOrch(style: "messages" | "card" = "messages") {
    const { adapter, calls } = spyAdapter();
    const ledger: any[] = [];
    const statuses: string[] = [];
    const router = testSessionRouter({
      listProfiles: () => [],
      describeConfig: () => ({}),
      ensureSessionRecord: ({ channelRef }: { channelRef: string }) =>
        record({ id: `discord:${channelRef}`, channelRef }),
    });
    const store = testSessionStore({
      getByChannel: () => null,
      recordDelegation: (e: any) => ledger.push(e),
      updateDelegationStatus: (_id: string, s: string) => statuses.push(s),
    });
    const config = {
      DATA_DIR: "/tmp/none",
      REPOS_ROOT: "/repo",
      DEFAULT_MODEL: "default",
      CHANNEL_PRESETS_FILE: undefined,
      SEAM_CONFIG_MUTATION_TIER_C_ENABLED: false,
      SEAM_DISPATCH_OUTPUT_STYLE: style,
      // Isolate the compact branch's plain/card rendering — the additive status
      // panel is covered separately in dispatch-status-panel.test.ts.
      SEAM_DISPATCH_STATUS_PANEL: false,
      channelPresets: new Map(),
      threadPresets: new Map(),
    };
    const orch = new Orchestrator({
      logger: silent,
      config: config as any,
      adapter: adapter as any,
      router: router as any,
      store: store as any,
      renderer: {} as any,
    });
    const compactArgs: any[] = [];
    let injectCalled = false;
    (orch as any).compactThread = async (rec: SessionRecord, opts: any) => {
      compactArgs.push({ rec, opts });
      return {
        newSessionId: "sess-new",
        originalSessionId: "acp-active",
        wasActive: true,
        attachment: { attached: true, reason: "swapped" },
        reportMarkdown: "# Premium compaction report — acp-active",
        stats: { chunks: 4 },
        analysisExecutor: { id: "agy", displayName: "AGY", model: "gemini-3.8-flash-high" },
      };
    };
    (orch as any).injectTurn = async () => {
      injectCalled = true;
      return { text: "", stopReason: "end_turn" };
    };
    return { orch, calls, ledger, statuses, compactArgs, injectCalled: () => injectCalled };
  }

  it('routes kind:compact to compactThread (never injectTurn) and posts a result card ("card" style)', async () => {
    const t = makeDispatchOrch("card");
    const out = await t.orch.dispatchInjectTurn(compactSpec());

    // The primitive ran with the target thread's record and the target channel.
    expect(t.compactArgs).toHaveLength(1);
    expect(t.compactArgs[0].rec.channelRef).toBe("thread-target");
    // No turn was injected — this is the compact branch, not the inject path.
    expect(t.injectCalled()).toBe(false);

    // Start indicator posted, then finalized into a done card, plus the report file.
    expect(t.calls.sendPanel.length).toBeGreaterThanOrEqual(1);
    expect(t.calls.editPanel.length).toBeGreaterThanOrEqual(1);
    expect(t.calls.sendFile.length).toBe(1);
    expect(out.output).toContain("sess-new");
  });

  it('default "messages" style: plain indicator finalized in place, no card', async () => {
    const t = makeDispatchOrch(); // default "messages"
    const out = await t.orch.dispatchInjectTurn(compactSpec());

    expect(t.injectCalled()).toBe(false);
    // No embeds at all — the indicator and done state are plain messages.
    expect(t.calls.sendPanel.length).toBe(0);
    expect(t.calls.editPanel.length).toBe(0);
    // Plain italic start indicator, edited in place into a ✅ done line.
    expect(t.calls.sendMessage.length).toBe(1);
    expect(t.calls.sendMessage[0]).toMatch(/^_▶ compact/);
    expect(t.calls.editMessage.length).toBe(1);
    expect(t.calls.editMessage[0]).toMatch(/^_✅ compact/);
    expect(t.calls.editMessage[0]).toContain("sess-new");
    // The premium report is still attached as a file.
    expect(t.calls.sendFile.length).toBe(1);
    expect(out.output).toContain("sess-new");
  });

  it("reports a failed report upload without repeating or failing successful compaction", async () => {
    const t = makeDispatchOrch();
    const cause = new Error("synthetic report upload failed: connection reset by peer");
    vi.spyOn(t.orch as any, "sendResultFile").mockRejectedValue(cause);
    const out = await t.orch.dispatchInjectTurn(compactSpec());
    expect(out.stopReason).toBe("compacted");
    expect(out.output).toContain("Compaction succeeded, but its report was not delivered");
    expect(out.output).toContain(cause.message);
    expect(t.calls.sendMessage.some(text => text.includes(cause.message))).toBe(true);
    expect(t.compactArgs).toHaveLength(1);
    expect(t.injectCalled()).toBe(false);
    expect(t.statuses.at(-1)).toBe("completed");
    expect(t.statuses).not.toContain("failed");
  });

  it("forwards compactSource discord into compactThread so MCP and the button share the primitive", async () => {
    const t = makeDispatchOrch();
    await t.orch.dispatchInjectTurn(compactSpec({ compactSource: "discord" }));
    expect(t.compactArgs[0].opts.source).toBe("discord");
    expect(t.injectCalled()).toBe(false);
  });

  it("ledgers the compaction actor→target explicitly", async () => {
    const t = makeDispatchOrch();
    await t.orch.dispatchInjectTurn(compactSpec({ returnTo: "thread-actor", target: "thread-target" }));
    expect(t.ledger).toHaveLength(1);
    expect(t.ledger[0]).toMatchObject({ kind: "compact", sourceRef: "thread-actor", targetRef: "thread-target" });
    // Lifecycle recorded through to completion.
    expect(t.statuses).toContain("running");
    expect(t.statuses).toContain("completed");
  });

  // #426: without terminal-ledger settlement this non-provider branch leaks when the watcher completes its pending row.
  it("settles compact's real callback with a real attempt store, without transport proof", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-426-compact-"));
    const store = new SessionStore(path.join(dir, "test.db"));
    try {
      const t = makeDispatchOrch();
      Object.assign(t.orch, { store });
      const spec = compactSpec();
      store.turnAttempts.admit(spec);
      const result = await t.orch.dispatchInjectTurn(spec);
      store.turnAttempts.completePending(spec.id, { id: spec.id, target: spec.target,
        status: "completed", output: result.output, finishedUtc: new Date().toISOString() });
      expect(store.getDelegation(spec.id)?.status).toBe("completed");
      expect(store.turnAttempts.isDeliveryDispositionTerminal(spec.id)).toBe(true);
      expect(store.turnAttempts.isDeliveryProven(spec.id)).toBe(false);
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// -------------------------------------------------------------------------
// #179 blocker 2 — the CAS touches ONE column, against a real database
// -------------------------------------------------------------------------

describe("SessionStore.compareAndSwapAcpSession", () => {
  const dirs: string[] = [];
  const openStore = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-179-cas-"));
    dirs.push(dir);
    return new SessionStore(path.join(dir, "test.db"));
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /** Every column of the row, straight from SQLite — not through the mapper. */
  const rawRow = (store: SessionStore, id: string) =>
    (store as unknown as { db: { prepare(q: string): { get(v: string): unknown } } }).db
      .prepare("SELECT * FROM sessions WHERE id = ?")
      .get(id) as Record<string, unknown>;

  const seed = (store: SessionStore): SessionRecord => {
    const r: SessionRecord = {
      id: "discord:cas",
      platform: "discord",
      channelRef: "chan-cas",
      parentRef: "parent-cas",
      agentId: "claude",
      acpSessionId: "acp-source",
      repoPath: "/repo/cas",
      configJson: JSON.stringify({ model: "opus", reasoningEffort: "high" }),
      namePrefix: "🅰️",
      createdUtc: "2026-01-01T00:00:00.000Z",
      updatedUtc: "2026-01-02T03:04:05.678Z",
    };
    store.upsert(r);
    return r;
  };

  it("changes acp_session_id and leaves every other column byte-identical", () => {
    const store = openStore();
    try {
      seed(store);
      const before = rawRow(store, "discord:cas");

      expect(store.compareAndSwapAcpSession("discord:cas", "acp-source", "acp-new", { source: "fixture", cause: "intentional test binding change" })).toBe(true);

      const after = rawRow(store, "discord:cas");
      expect(after.acp_session_id).toBe("acp-new");
      // `updated_utc` in particular: a compaction moving a binding is not the
      // thread being edited, and bumping the stamp would make an automated swap
      // indistinguishable from the operator's own change.
      expect(after.updated_utc).toBe("2026-01-02T03:04:05.678Z");
      for (const key of Object.keys(before)) {
        if (key === "acp_session_id") continue;
        expect(after[key], `column ${key} changed`).toBe(before[key]);
      }
      // And byte-identical as a whole, once the one intended column is excluded.
      const strip = (row: Record<string, unknown>) => {
        const { acp_session_id: _drop, ...rest } = row;
        return JSON.stringify(rest);
      };
      expect(strip(after)).toBe(strip(before));

      // The mapped record agrees: only the binding moved.
      const mapped = store.get("discord:cas")!;
      expect(mapped.acpSessionId).toBe("acp-new");
      expect(mapped.updatedUtc).toBe("2026-01-02T03:04:05.678Z");
      expect(mapped.repoPath).toBe("/repo/cas");
      expect(mapped.namePrefix).toBe("🅰️");
    } finally {
      store.close();
    }
  });

  it("refuses the write and changes NOTHING when the expectation is stale", () => {
    const store = openStore();
    try {
      seed(store);
      const before = rawRow(store, "discord:cas");

      expect(store.compareAndSwapAcpSession("discord:cas", "acp-someone-else", "acp-new", { source: "fixture", cause: "intentional test binding change" })).toBe(
        false
      );

      expect(JSON.stringify(rawRow(store, "discord:cas"))).toBe(JSON.stringify(before));
    } finally {
      store.close();
    }
  });

  it("binds an unbound row, and leaves the rest of it alone too", () => {
    const store = openStore();
    try {
      const r = seed(store);
      store.upsert({ ...r, acpSessionId: "", updatedUtc: "2026-02-02T00:00:00.000Z" }, {
        source: "fixture", cause: "prepare unbound attachment target",
      });
      const before = rawRow(store, "discord:cas");

      expect(store.compareAndSwapAcpSession("discord:cas", "", "acp-new", { source: "fixture", cause: "intentional test binding change" })).toBe(true);

      const after = rawRow(store, "discord:cas");
      expect(after.acp_session_id).toBe("acp-new");
      expect(after.updated_utc).toBe("2026-02-02T00:00:00.000Z");
      for (const key of Object.keys(before)) {
        if (key === "acp_session_id") continue;
        expect(after[key], `column ${key} changed`).toBe(before[key]);
      }
    } finally {
      store.close();
    }
  });

  it("is a no-op on an unknown id", () => {
    const store = openStore();
    try {
      expect(store.compareAndSwapAcpSession("discord:missing", "", "acp-new", { source: "fixture", cause: "intentional test binding change" })).toBe(false);
      expect(store.get("discord:missing")).toBeNull();
    } finally {
      store.close();
    }
  });
});

// -------------------------------------------------------------------------
// #179 — the private result vault
// -------------------------------------------------------------------------

describe("CardResultVault", () => {
  const dirs: string[] = [];
  const openVault = (options?: CardResultVaultOptions) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-179-vault-"));
    dirs.push(dir);
    return { dir, vault: new CardResultVault(dir, silent, options) };
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const entry = (over: Partial<Parameters<CardResultVault["put"]>[0]> = {}) => ({
    recordId: "discord:thread-1",
    userId: "op",
    label: "summary",
    filename: "session-summary.md",
    body: "PRIVATE SUMMARY BODY",
    ...over,
  });

  it("keeps a claimed result durable until its owner acknowledges delivery", async () => {
    const { vault } = openVault();
    await vault.put(entry());

    const first = await vault.claim("discord:thread-1", "op");
    expect(first).toHaveLength(1);
    expect(first[0]!.entry.body).toBe("PRIVATE SUMMARY BODY");
    expect(await vault.claim("discord:thread-1", "op")).toHaveLength(0);
    expect(await vault.acknowledge(first[0]!)).toBe(true);
    expect(await vault.claim("discord:thread-1", "op")).toHaveLength(0);
  });

  it("refuses a different operator, and a different thread", async () => {
    const { vault } = openVault();
    await vault.put(entry());

    // The card this replaces was visible to ONE operator; matching on the
    // record alone would hand it to whoever next opened the browser.
    expect(await vault.claim("discord:thread-1", "someone-else")).toHaveLength(0);
    expect(await vault.claim("discord:other", "op")).toHaveLength(0);
    // Still there for the person it belongs to.
    expect(await vault.claim("discord:thread-1", "op")).toHaveLength(1);
  });

  it("survives a restart — the vault is on disk, not in memory", async () => {
    const { dir, vault } = openVault();
    await vault.put(entry());

    const reopened = new CardResultVault(dir, silent);
    const got = await reopened.claim("discord:thread-1", "op");
    expect(got.map((g) => g.entry.body)).toEqual(["PRIVATE SUMMARY BODY"]);
  });

  it("drops results past their TTL instead of hoarding them", async () => {
    const { vault } = openVault({ ttlMs: -1 }); // everything is already expired
    await vault.put(entry());
    expect(await vault.claim("discord:thread-1", "op")).toHaveLength(0);
    // …and the expired file was swept, not left to accumulate.
    expect(await vault.claim("discord:thread-1", "op")).toHaveLength(0);
  });

  it("returns nothing, and does not throw, before anything is parked", async () => {
    const { vault } = openVault();
    await expect(vault.claim("discord:thread-1", "op")).resolves.toEqual([]);
  });

  it("releases a failed delivery for an immediate, single retry", async () => {
    const { vault } = openVault();
    await vault.put(entry());

    const [failed] = await vault.claim("discord:thread-1", "op");
    expect(failed).toBeDefined();
    expect(await vault.release(failed!)).toBe(true);

    const retry = await vault.claim("discord:thread-1", "op");
    expect(retry).toHaveLength(1);
    expect(retry[0]!.entry.body).toBe("PRIVATE SUMMARY BODY");
    await vault.acknowledge(retry[0]!);
    expect(await vault.claim("discord:thread-1", "op")).toHaveLength(0);
  });

  it("has one atomic winner when two vault instances race after the same read", async () => {
    const { dir, vault } = openVault();
    await vault.put(entry());

    let arrivals = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const beforeClaimRename = async () => {
      arrivals++;
      if (arrivals === 2) release();
      await bothRead;
    };
    const a = new CardResultVault(dir, silent, { hooks: { beforeClaimRename } });
    const b = new CardResultVault(dir, silent, { hooks: { beforeClaimRename } });
    const [aClaims, bClaims] = await Promise.all([
      a.claim("discord:thread-1", "op"),
      b.claim("discord:thread-1", "op"),
    ]);

    expect(aClaims.length + bClaims.length).toBe(1);
    const winner = aClaims[0] ?? bClaims[0]!;
    await (aClaims.length ? a : b).acknowledge(winner);
    expect(await vault.claim("discord:thread-1", "op")).toHaveLength(0);
  });

  it("revalidates owner and thread after the claim rename commit point", async () => {
    const { dir, vault } = openVault();
    const id = await vault.put(entry());
    expect(id).toBeTruthy();

    let swapped = false;
    const racing = new CardResultVault(dir, silent, {
      hooks: {
        beforeClaimRename: async (candidate) => {
          if (swapped) return;
          swapped = true;
          fs.writeFileSync(
            path.join(dir, "card-results", `${candidate.id}.json`),
            JSON.stringify({
              ...candidate,
              recordId: "discord:other-thread",
              userId: "other-user",
              body: "OTHER USER PRIVATE BODY",
            })
          );
        },
      },
    });

    expect(await racing.claim("discord:thread-1", "op")).toEqual([]);
    const rightful = await racing.claim("discord:other-thread", "other-user");
    expect(rightful).toHaveLength(1);
    expect(rightful[0]!.entry.body).toBe("OTHER USER PRIVATE BODY");
    await racing.acknowledge(rightful[0]!);
  });

  it("recovers an expired lease and sweeps malformed and abandoned files", async () => {
    let now = Date.parse("2026-09-03T12:00:00.000Z");
    const { dir, vault } = openVault({ now: () => now, leaseMs: 10, tempTtlMs: 10 });
    const id = await vault.put(entry());
    expect(id).toBeTruthy();
    expect(await vault.claim("discord:thread-1", "op")).toHaveLength(1);

    const vaultDir = path.join(dir, "card-results");
    const malformedId = "11111111-1111-4111-8111-111111111111";
    fs.writeFileSync(
      path.join(vaultDir, `${malformedId}.json`),
      JSON.stringify({ ...entry(), id: malformedId, createdUtc: "not-a-time" })
    );
    fs.writeFileSync(path.join(vaultDir, "malformed.json"), "PRIVATE MALFORMED BODY");
    const abandoned = path.join(vaultDir, `${malformedId}.json.tmp`);
    fs.writeFileSync(abandoned, "PRIVATE TEMP BODY");
    fs.utimesSync(abandoned, new Date(now - 100), new Date(now - 100));

    now += 11;
    const recovered = await vault.claim("discord:thread-1", "op");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.entry.id).toBe(id);
    await vault.acknowledge(recovered[0]!);
    expect(fs.readdirSync(vaultDir)).toEqual([]);
  });

  it("rejects bodies and filenames that cannot use the Discord attachment path", async () => {
    const { dir, vault } = openVault();
    expect(CARD_RESULT_BODY_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(CARD_RESULT_FILENAME_MAX_BYTES).toBe(255);
    expect(await vault.put(entry({ body: "x".repeat(CARD_RESULT_BODY_MAX_BYTES + 1) }))).toBeNull();
    expect(await vault.put(entry({ filename: "../private.md" }))).toBeNull();
    expect(await vault.put(entry({ filename: `${"é".repeat(128)}.md` }))).toBeNull();
    expect(fs.existsSync(path.join(dir, "card-results"))).toBe(false);
  });
});
