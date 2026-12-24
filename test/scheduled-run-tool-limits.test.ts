/** A scheduled isolated run's tool calls follow its schedule, not its thread's turns. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { scheduledOccurrenceKey } from "../packages/core/src/core/scheduled-prompts/occurrence-store.js";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { testSessionRouter } from "./helpers/session-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { localBridgeHub, localBridgeWiring } from "./local-bridge-fixture.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";

/** The disposable agent of an isolated run; the test says what it does when prompted. */
const isolated = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../packages/core/src/agents/agent-runtime.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../packages/core/src/agents/agent-runtime.js")>();
  return { ...actual, AgentRuntime: class {
    servers: any[];
    handler: (event: unknown) => unknown = () => {};
    constructor(options: { mcpServers: any[] }) { this.servers = options.mcpServers; }
    async start() {} supportsSessionLoad() { return true; }
    async newSession() { return { sessionId: "disposable" }; }
    async loadSession(session: { sessionId: string }) { return { sessionId: session.sessionId }; }
    onEvent(handler: (event: unknown) => unknown) { this.handler = handler; }
    async prompt() { return isolated.run(this); }
    async idle() {} async dispose() {}
    getSessionInfo() { return { sessionId: "disposable" }; }
    getProviderIdentity() { return "fixture"; } getProcessId() { return undefined; }
  } };
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.clearAllMocks(); vi.restoreAllMocks(); });

const CARD = { title: "Which one?", options: [{ label: "This", kind: "prompt", payload: "this" }] };
const BLOCKS = '```seam-wake\n{"delaySeconds":600,"prompt":"written"}\n```\n'
  + `\`\`\`seam-choice\n${JSON.stringify(CARD)}\n\`\`\`\n`;

async function setup(createdBy: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-run-limits-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(path.join(dir, "test.db"));
  cleanups.push(() => store.close());
  const now = new Date().toISOString();
  const record = { id: "discord:worker", platform: "discord", channelRef: "worker", parentRef: "parent",
    agentId: "codex", acpSessionId: "live-session", repoPath: dir, configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  store.upsert({ ...record, id: "discord:sibling", channelRef: "sibling", acpSessionId: "other" });
  const row: ScheduledPrompt = { id: "schedule", platform: "discord", channelRef: "worker", parentRef: "parent",
    name: "Nightly", promptText: "RUN", cron: "* * * * *", timezone: "UTC", model: null, cwd: null,
    targetChannel: null, outputType: "messages", sessionMode: "isolated", catchupSeconds: 0, enabled: true,
    legacyAttachmentCount: 0, createdBy, createdUtc: now, updatedUtc: now, lastRunUtc: null, lastStatus: null,
    nextRunUtc: null, pinnedSessionId: null };
  store.upsertScheduled(row);
  const profile = { id: "codex", defaultModel: "test", displayName: "codex",
    sessionManager: { deleteSession: async () => {} } } as any;
  /** The thread's own agent: records the turn's origin as the real runtime does. */
  const thread = { prompt: vi.fn(async (_text: string) => ({ stopReason: "end_turn" })) };
  const router = testSessionRouter({ permissionOptions: () => ({}), ensureSessionRecord: () => ({ ...record }),
    listProfiles: () => [profile], getProfile: () => profile, resolveProfileForChannel: () => profile,
    assertAgentAllowedForChannel: () => {}, assertAgentAllowedForRecord: () => {}, isBusy: () => false,
    getOrStartRuntime: async () => ({
      getSessionInfo: () => ({ sessionId: record.acpSessionId }), getProcessId: () => undefined,
      getProviderIdentity: () => "fixture", getFastModeOutcome: () => undefined,
      getPromptCapabilities: () => ({}), onEvent() {}, idle: async () => {},
      prompt: async (text: string, _attachments: unknown, options?: { origin?: DispatchSpec }) => {
        if (options?.origin) store.saveTurnOrigin(record.acpSessionId, options.origin);
        return thread.prompt(text);
      },
    }),
    revokeMcpSession: (id: string) => wiring.registry.revokeSession(id),
    reuseMcpServers: () => [], describeConfig: () => ({ agent: { value: "codex" }, model: { value: "test" },
      cwd: { value: dir }, effort: { value: null }, location: { value: "local" }, fastMode: { value: false } }) });
  const adapter = {
    sendPanel: vi.fn(async (channel: unknown) => ({ channel, id: "panel" })),
    sendMessage: vi.fn(async (channel: unknown) => ({ channel, id: "message" })),
    sendChoiceCard: vi.fn(async (channel: unknown) => ({ channel, id: "choice" })),
    findMessageByNonce: vi.fn(async () => ({ status: "absent" })),
    editPanel: vi.fn(async () => {}), editMessage: vi.fn(async () => {}),
  };
  const wiring = localBridgeWiring([profile]);
  /** A controller; the newest one answers tool calls. */
  const make = () => {
    const next = new Orchestrator({ logger: pino({ level: "silent" }) as any, store, router: router as any,
      adapter: adapter as any, renderer: discordRenderer as any, modelCatalog: fixtureModelCatalog([profile]),
      config: { DATA_DIR: dir, REPOS_ROOT: dir, REPO_EMOJIS: new Map(), TURN_TIMEOUT_SECONDS: 60,
        SEAM_TURN_RESUME_ENABLED: true, SEAM_PARTICIPANT_USER_IDS: new Set(["participant"]),
        channelPresets: new Map(), threadPresets: new Map() } as any });
    next.setBridgeHub(localBridgeHub([profile], dir, wiring));
    cleanups.push(() => next.suspendForRestart());
    current = next;
    return next;
  };
  let current: Orchestrator;
  const orch = make();
  const queued: DispatchSpec[] = [];
  // Resolved as index.ts resolves a caller, and reached over HTTP.
  const server = new SeamMcpServer({
    logger: pino({ level: "silent" }) as any,
    resolveSession: (token: string | undefined) => {
      const id = wiring.registry.resolve(token);
      return id ? store.get(id) ?? current.resolveIngestJob(id) : undefined;
    },
    resolveThread: (id: string) => store.getByChannelRef(id),
    getThreadLiveState: async () => ({ locked: false, archived: false }),
    enqueueDispatch: async (spec: DispatchSpec) => { queued.push(spec); },
    restrictsWork: (caller: any) => current.restrictsWork(caller),
    dispatchResponderUserId: (caller: any) => current.dispatchResponderUserId(caller),
    scheduleWake: (caller: any, request: any) => current.scheduleWake(caller, request),
    createChoice: (caller: any, spec: any) => current.createChoice(caller, spec),
  } as never);
  await server.start();
  cleanups.push(() => server.stop());
  const request = async (token: string, name: string, args: object): Promise<any> => {
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST",
      headers: { "content-type": "application/json", "X-Seam-Session": token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return await response.json();
  };
  const call = async (token: string, name: string, args: object): Promise<string> => {
    const body = await request(token, name, args);
    expect(body.error).toBeUndefined();
    return body.result.content.map((part: { text?: string }) => part.text ?? "").join("\n");
  };
  /** A handoff turn in the schedule's thread. */
  const turn = (extra: Partial<DispatchSpec>) => orch.dispatchInjectTurn({ id: "turn", target: "worker",
    prompt: "TASK", session: "live", kind: "handoff", reportBack: false, createdUtc: now, ...extra }) as Promise<unknown>;
  return { dir, store, orch, make, row, wiring, queued, call, request, turn, thread, adapter, record };
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** Fire the schedule; its agent calls the tools, then writes the same as blocks. */
async function fire(h: Harness) {
  let token = "";
  let responder: string | undefined;
  let identity: unknown;
  isolated.run.mockImplementation(async (agent: any) => {
    token = agent.servers.find((s: any) => s.name === "seam-mcp").headers
      .find((header: any) => header.name === "X-Seam-Session").value;
    await h.call(token, "schedule_wake", { delaySeconds: 600, prompt: "called" });
    await h.call(token, "create_choice", CARD);
    await h.call(token, "handoff", { worker: "sibling", prompt: "work" });
    responder = h.queued.at(-1)!.responderUserId;
    const sid = h.wiring.registry.resolve(token)!;
    identity = { sid, record: h.orch.resolveIngestJob(sid) };
    await agent.handler({ kind: "agent-text", text: BLOCKS });
    return { stopReason: "end_turn" };
  });
  await h.orch.runScheduledPrompt(h.row.id, scheduledOccurrenceKey(h.row.id, "2026-12-24T12:00:00.000Z"));
  expect(isolated.run).toHaveBeenCalledTimes(1);
  const outcome = {
    wakes: h.store.listWakesByChannel("discord", "worker").map(wake => `${wake.prompt}:${wake.restricted === true}`).sort(),
    cards: h.adapter.sendChoiceCard.mock.calls.length,
    handoff: h.queued.map(spec => spec.restricted === true),
    responder,
  };
  return { outcome, token, identity };
}

/** The run has its own identity, over the thread's session, gone when it ends. */
function expectOwnIdentity(h: Harness, run: Awaited<ReturnType<typeof fire>>) {
  expect(run.identity).toMatchObject({ sid: expect.stringMatching(/^scheduled-run:/),
    record: { id: h.record.id, acpSessionId: h.record.acpSessionId } });
  expect(h.wiring.registry.resolve(run.token)).toBeUndefined();
}

const OWNER = { wakes: ["called:false", "written:false"], cards: 2, handoff: [false], responder: "owner" };
const PARTICIPANT = { wakes: ["called:true", "written:true"], cards: 0, handoff: [true], responder: "participant" };
const RESTRICTED_TURN = { restricted: true, originThreadRef: "sibling" };

describe("a scheduled isolated run's tool calls", () => {
  it.each([
    ["owner", "a restricted", RESTRICTED_TURN, OWNER],
    ["participant", "an unrestricted", {}, PARTICIPANT],
  ])("follow the %s who made it, after %s thread turn", async (createdBy, _kind, extra, expected) => {
    const h = await setup(createdBy);
    await h.turn(extra);
    const run = await fire(h);
    expect(run.outcome).toEqual(expected);
    expectOwnIdentity(h, run);
  });

  it.each([
    ["owner", "a restricted", RESTRICTED_TURN, OWNER],
    ["participant", "an unrestricted", {}, PARTICIPANT],
  ])("follow the %s who made it, while %s thread turn runs", async (createdBy, _kind, extra, expected) => {
    const h = await setup(createdBy);
    let release!: () => void;
    let entered!: () => void;
    const running = new Promise<void>(resolve => { entered = resolve; });
    h.thread.prompt.mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => { release = () => resolve({ stopReason: "end_turn" }); });
    });
    const turn = h.turn(extra);
    await running;
    const run = await fire(h);
    expect(run.outcome).toEqual(expected);
    expectOwnIdentity(h, run);
    release();
    await turn;
  });
});

const tokenOf = (agent: any): string => agent.servers.find((s: any) => s.name === "seam-mcp").headers
  .find((header: any) => header.name === "X-Seam-Session").value;

describe("a scheduled isolated run's token", () => {
  const wake = (prompt: string) => ({ delaySeconds: 600, prompt });
  const wakes = (h: Harness) => h.store.listWakesByChannel("discord", "worker").map(row => row.prompt).sort();

  // The two ways a person ends a run that is still going.
  it.each([
    ["this run", (h: Harness, id: string) => h.orch.cancelTurnManually(id)],
    ["everything", (h: Harness) => (h.orch as any).clearAllTurnMarkers("cancelled")],
  ])("stops working when a person cancels %s", async (_what, cancel) => {
    const h = await setup("owner");
    let after: any;
    isolated.run.mockImplementation(async (agent: any) => {
      const token = tokenOf(agent);
      await h.call(token, "schedule_wake", wake("before"));
      const id = h.wiring.registry.resolve(token)!.slice("scheduled-run:".length);
      await cancel(h, id);
      expect(h.store.turnAttempts.get(id)?.state).toBe("cancelled");
      after = await h.request(token, "schedule_wake", wake("after"));
      return { stopReason: "end_turn" };
    });
    await h.orch.runScheduledPrompt(h.row.id, scheduledOccurrenceKey(h.row.id, "2026-12-24T12:00:00.000Z"));
    expect(after?.error?.message).toContain("unauthorized");
    expect(wakes(h)).toEqual(["before"]);
  });

  it("is kept while the run is suspended and works when it resumes", async () => {
    const h = await setup("owner");
    simulateRetiredOwnerProcess();
    const key = scheduledOccurrenceKey(h.row.id, "2026-12-24T12:00:00.000Z");
    const tokens: string[] = [];
    isolated.run.mockImplementationOnce(async (agent: any) => {
      tokens.push(tokenOf(agent));
      h.orch.suspendForRestart();
      throw new Error("cut off");
    });
    await h.orch.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)?.state).toBe("suspended");
    // A call that arrives while it waits is still answered.
    await h.call(tokens[0]!, "schedule_wake", wake("suspended"));

    const next = h.make();
    isolated.run.mockImplementationOnce(async (agent: any) => {
      tokens.push(tokenOf(agent));
      await h.call(tokens[1]!, "schedule_wake", wake("resumed"));
      return { stopReason: "end_turn" };
    });
    await next.runScheduledPrompt(h.row.id, key);
    expect(h.store.turnAttempts.get(key.id)?.state).toBe("completed");
    expect(tokens[1]).toBe(tokens[0]);
    expect(wakes(h)).toEqual(["resumed", "suspended"]);
    expect((await h.request(tokens[0]!, "schedule_wake", wake("late"))).error?.message).toContain("unauthorized");
  });
});
