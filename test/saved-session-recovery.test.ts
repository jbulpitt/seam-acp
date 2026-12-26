import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handoverProof, loadOutageProof, savedSessionHost, sessionGoneProof,
  NOT_FOUND_SESSION, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";
import { RuntimeTransition } from "../packages/core/src/core/runtime-transition.js";

const executables = await prepareSessionExecutables();
afterAll(() => executables.close());
afterEach(() => vi.useRealTimers());

describe("saved conversations survive load failures and settlement", () => {
  it("keeps the SQL binding through a load outage and resumes through the existing recovery owner", async () => {
    // Only the existing recovery backoff/cooldown advances; ACP and OS process
    // activity use real timers and real streams.
    vi.useFakeTimers({ toFake: ["Date"] });
    const sleep = vi.fn(async (ms: number) => { vi.setSystemTime(Date.now() + ms); });
    const result = await loadOutageProof(sleep, executables);
    expect(result).toMatchObject({ afterFailure: SAVED_SESSION, finalId: SAVED_SESSION,
      loadsBeforeRepair: 1, newSessions: 0, promptSession: SAVED_SESSION,
      loadError: { code: -32603, data: { trace: "fixture-resume" } } });
    expect(result.loadError.message).toContain("native thread/resume failed: fixture load outage");
    expect(sleep.mock.calls).toEqual([[30_000]]);
  }, 20_000);

  it.each([false, true])("the next turn reuses the settled attempt's living child; legacy=%s", async legacy => {
    const result = await handoverProof(legacy, { holderPath: executables.holderPath,
      adapterChildPath: legacy ? executables.legacyAdapterChildPath : executables.adapterChildPath });
    expect(result).toMatchObject({ boundAfterSettlement: true, state: "completed", response: "end_turn",
      processes: 1, loads: 1, delegated: true, prompts: [{ session: SAVED_SESSION }] });
    expect(result.afterPid).toBe(result.beforePid);
    expect(result.newSlot).toBe(result.slot);
  }, 20_000);

  describe("Claude's \"Resource not found\" (#1308)", () => {
    const acquire = (h: Awaited<ReturnType<typeof savedSessionHost>>) =>
      (h.makeOrchestrator(h.makeRouter()) as any).acquireRecordedRuntime(h.record, "fixture-turn");

    it.each([false, true])("starts fresh when session/status also says missing; oldWording=%s", async oldWording => {
      const h = await savedSessionHost({ ...executables, notFound: { status: "missing", oldWording } });
      try {
        await acquire(h);
        expect(h.store.get(h.record.id)!.acpSessionId).toBe("replacement-conversation");
        expect(h.notices.map(notice => notice.text)).toEqual([
          "The saved conversation was missing, so a fresh conversation is starting without the earlier context."]);
        expect((await h.requests()).filter(r => r.method === "session/status").map(r => r.params.sessionId))
          .toEqual([NOT_FOUND_SESSION]);
      } finally { await h.close(); }
    }, 20_000);

    // Claude exiting while it starts looks the same to the caller.
    it.each([false, true])("keeps a stored conversation and retries the load; oldWording=%s", async oldWording => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const sleep = vi.fn(async (ms: number) => { vi.setSystemTime(Date.now() + ms); });
      const h = await savedSessionHost({ ...executables, notFound: { status: "saved", oldWording }, recoverySleep: sleep });
      try {
        await expect(acquire(h)).rejects.toThrow(
          /^Claude couldn't open this thread's saved conversation\..*Resource not found/s);
        expect(h.store.get(h.record.id)!.acpSessionId).toBe(NOT_FOUND_SESSION);
        const requests = await h.requests();
        expect(requests.filter(r => r.method === "session/status").length).toBeGreaterThan(1);
        expect(requests.filter(r => r.method === "session/load").length).toBeGreaterThan(1);
        expect(requests.filter(r => r.method === "session/new")).toEqual([]);
        expect(h.notices.filter(notice => notice.text.includes("fresh conversation"))).toEqual([]);
      } finally { await h.close(); }
    }, 30_000);

    it.each([
      ["codex-acp 2.17.0", { codex: true }, "Session not found"],
      ["a Claude wrapper from before session/status", { oldWording: true }, "Resource not found"],
    ])("lets the agent's classifier start fresh on %s", async (_name, wording, cause) => {
      const h = await savedSessionHost({ ...executables, notFound: { status: "unsupported", ...wording } });
      try {
        await acquire(h);
        expect(h.store.get(h.record.id)!.acpSessionId).toBe("replacement-conversation");
        expect(h.notices.map(notice => notice.text)).toEqual([expect.stringContaining(cause)]);
        expect((await h.requests()).filter(r => r.method === "session/status")).toHaveLength(1);
      } finally { await h.close(); }
    }, 20_000);
  });

  describe("Copilot's \"Session <id> not found\"", () => {
    const acquire = (h: Awaited<ReturnType<typeof savedSessionHost>>) =>
      (h.makeOrchestrator(h.makeRouter()) as any).acquireRecordedRuntime(h.record, "fixture-turn");

    it("starts fresh and says so when it names the session being loaded", async () => {
      const h = await savedSessionHost({ ...executables, notFound: { status: "unsupported", copilot: "this" } });
      try {
        await acquire(h);
        expect(h.store.get(h.record.id)!.acpSessionId).toBe("replacement-conversation");
        expect(h.notices.map(notice => notice.text)).toEqual([
          expect.stringMatching(/no longer exists\. Starting a fresh conversation without the earlier context/)]);
      } finally { await h.close(); }
    }, 20_000);

    it("keeps the conversation when it names another session", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const sleep = vi.fn(async (ms: number) => { vi.setSystemTime(Date.now() + ms); });
      const h = await savedSessionHost({ ...executables, notFound: { status: "unsupported", copilot: "another" },
        recoverySleep: sleep });
      try {
        await expect(acquire(h)).rejects.toThrow(/Resource not found/);
        expect(h.store.get(h.record.id)!.acpSessionId).toBe(NOT_FOUND_SESSION);
        expect((await h.requests()).filter(r => r.method === "session/new")).toEqual([]);
        expect(h.notices.filter(notice => notice.text.includes("fresh conversation"))).toEqual([]);
      } finally { await h.close(); }
    }, 30_000);
  });

  describe("a configuration change that reloads the session (#1364)", () => {
    const setup = async (status: "saved" | "missing") => {
      const h = await savedSessionHost({ ...executables, notFound: { status }, metaEffort: true });
      // Claude reloads for a model change; the fixture's "codex" id would start fresh instead.
      const modelCatalog = { ...h.catalog, model: (...args: Parameters<typeof h.catalog.model>) => {
        const row = h.catalog.model(...args);
        return row && { ...row, applicationMode: "reload" as const };
      } };
      const transition = new RuntimeTransition({ store: h.store, router: h.makeRouter(), modelCatalog,
        mutation: { applyThreadOverlay: () => ({ ok: true, message: "", auditId: "fixture" }),
          readThreadPresetEntry: () => undefined, restoreThreadPresetEntry: () => ({ ok: true }) } as never });
      const row = () => h.store.get(h.record.id)!;
      return { h, configure: (input: { model?: string; effort: string }) => transition.configure(row(), row(), input) };
    };

    it.each([
      { change: "effort", input: { effort: "high" }, model: "default" },
      { change: "model", input: { model: "other", effort: "high" }, model: "other" },
    ])("replaces a conversation that session/status also says is missing; $change change", async ({ input, model }) => {
      const { h, configure } = await setup("missing");
      try {
        expect(await configure(input)).toMatchObject({ ok: true, sessionReset: true,
          newSessionId: "replacement-conversation", applied: { model, effort: "high" },
          warnings: [expect.stringContaining("fresh conversation")] });
        expect(h.store.get(h.record.id)!.acpSessionId).toBe("replacement-conversation");
        const requests = await h.requests();
        expect(requests.find(r => r.method === "session/new").params._meta)
          .toMatchObject({ claudeCode: { options: { effort: "high" } } });
        expect(requests.filter(r => r.method === "session/set_config_option"
          && r.params.sessionId === "replacement-conversation").map(r => r.params.value)).toContain(model);
        // The next change loads the replacement, with no start-failure cooldown.
        expect(await configure({ effort: "low" })).toMatchObject({ ok: true, sessionReset: false, runtimeReloaded: true });
        expect((await h.requests()).filter(r => r.method === "session/new")).toHaveLength(1);
      } finally { await h.close(); }
    }, 30_000);

    it("keeps a stored conversation when the load fails", async () => {
      const { h, configure } = await setup("saved");
      try {
        await expect(configure({ model: "other", effort: "high" })).rejects.toThrow("Resource not found");
        expect(h.store.get(h.record.id)!.acpSessionId).toBe(NOT_FOUND_SESSION);
        expect((await h.requests()).filter(r => r.method === "session/new")).toEqual([]);
      } finally { await h.close(); }
    }, 30_000);
  });

  describe("missing sessions", () => {
    let host: Awaited<ReturnType<typeof savedSessionHost>>;
    let router: ReturnType<typeof host.makeRouter>;
    const sleep = vi.fn(async (ms: number) => { vi.setSystemTime(Date.now() + ms); });

    beforeEach(async () => {
      sleep.mockClear();
      host = await savedSessionHost({ ...executables, sessionGone: true, recoverySleep: sleep });
      router = host.makeRouter();
      const plan = router.planRuntimeSpawn(host.record);
      const runtime = (router as any).makeRuntime(host.record, plan, plan.model, plan.effort);
      // Await native ACP initialization only; session/load still runs in the test.
      await runtime.start();
      vi.spyOn(router as any, "makeRuntime").mockReturnValueOnce(runtime);
    });

    afterEach(async () => {
      await host.close();
      vi.restoreAllMocks();
    });

    it.each([false, true])("a missing session recovers visibly without load retries and later turns keep working; recorded=%s", async recorded => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const result = await sessionGoneProof(host, router, recorded);
      expect(result).toMatchObject({ afterRecovery: "replacement-conversation", finalId: "replacement-conversation",
        missingLoads: 1, laterLoads: 1, newSessions: 1,
        promptSessions: ["replacement-conversation", "replacement-conversation"],
        notices: [{ channel: { platform: "discord", id: "fixture-thread" },
          text: expect.stringContaining(SAVED_SESSION) }] });
      expect(result.notices[0].text).toContain("no rollout found");
      expect(result.notices[0].text).toContain("fresh conversation");
      expect(sleep).not.toHaveBeenCalled();
    }, 20_000);
  });
});
