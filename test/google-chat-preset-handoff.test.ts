import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import type { AgentAdapter } from "@seam/adapters";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { dispatchDirs, enqueueDispatchSpec, type DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import { multiplexChatAdapters } from "../packages/core/src/platforms/google-chat/multiplex.js";
import type { Preset } from "../packages/core/src/core/types.js";
import { localBridgeHub, localBridgeWiring } from "./local-bridge-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

const logger = pino({ level: "silent" });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

/** Real MCP, SQL, orchestration, AgentRuntime and Chat rendering; synthetic ACP/Google transports. */
async function fixture(parentRef: string | null = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-preset-"));
  const repo = path.join(root, "worker-repo"); fs.mkdirSync(repo);
  const store = new SessionStore(":memory:");
  const calls = { launches: [] as any[], news: [] as any[], loads: [] as any[], prompts: [] as any[], settings: [] as any[] };
  const children: any[] = [];
  const memories = new Map<string, string>();
  let serial = 0;
  let onCallerPrompt = async () => {};
  const profiles = ["caller", "specialist"].map(id => ({
    id, displayName: `Fixture ${id}`, defaultModel: "caller-model",
    effort: { mechanism: "configOption", configId: "effort", levels: ["low", "high"] },
    spawn: () => { throw new Error("must use bridge spawn"); },
  } as unknown as AgentAdapter));
  const wiring = localBridgeWiring(launch => {
    calls.launches.push(launch);
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, pid: undefined, killed: false, exitCode: null,
      kill() { if (!this.killed) { this.killed = true; this.emit("exit", null, "SIGTERM"); } return true; } });
    children.push(child);
    const configOptions = [
      { id: "model", name: "Model", type: "select" as const, currentValue: "caller-model",
        options: ["caller-model", "worker-model"].map(value => ({ value, name: value })) },
      { id: "effort", name: "Effort", type: "select" as const, currentValue: "low",
        options: ["low", "high"].map(value => ({ value, name: value })) },
    ];
    agent({ name: "synthetic-preset-specialist" })
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }))
      .onRequest(methods.agent.session.new, ({ params }) => {
        calls.news.push(params);
        if (!fs.existsSync(params.cwd)) throw new RequestError(-32602, `Fixture host cwd does not exist: ${params.cwd}`);
        return { sessionId: `fixture-acp-${++serial}`, configOptions };
      })
      .onRequest(methods.agent.session.load, ({ params }) => { calls.loads.push(params); return { sessionId: params.sessionId, configOptions }; })
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        calls.settings.push(params); configOptions.find(option => option.id === params.configId)!.currentValue = String(params.value);
        return { configOptions };
      })
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        calls.prompts.push(params);
        const text = params.prompt.map(part => part.type === "text" ? part.text : "").join("\n");
        if (launch.agentId === "caller" && text.includes("START_PRESET_HANDOFF")) await onCallerPrompt();
        if (text === "remember caller conversation") memories.set(params.sessionId, "CALLER_MEMORY");
        const output = text === "recall caller conversation" ? memories.get(params.sessionId) ?? "LOST_MEMORY" : "SPECIALIST_RESULT";
        await client.notify(methods.client.session.update, { sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: output } } });
        return { stopReason: "end_turn" };
      })
      .onNotification(methods.agent.session.cancel, () => {})
      .connect(ndJsonStream(Writable.toWeb(stdout), Readable.toWeb(stdin)));
    return child as any;
  });
  const modelCatalog = fixtureModelCatalog(profiles);
  const threadPresets = new Map([["google-chat:session-home", { location: "local" }]]);
  const router = new SessionRouter({ store, logger, profiles, modelCatalog, threadPresets,
    defaultAgentId: "caller", defaultModel: "caller-model", defaultCwd: root,
    executionBridge: wiring as any, seamMcp: wiring });
  const caller = router.ensureSessionRecord({ platform: "google-chat", channelRef: "session-home", cwd: root,
    ...(parentRef ? { parentRef } : {}) });
  let message = 0;
  const createdCards = new Map<string, any>();
  const request = vi.fn(async (_scope: string, req: any): Promise<any> => {
    if (req.method === "PATCH") return {};
    const space = req.url.split("/v1/")[1].split("/messages")[0];
    const name = `${space}/messages/app-${++message}`;
    if (req.data?.cardsV2) createdCards.set(name, req);
    return { name, thread: req.data?.thread ?? { name: `${space}/threads/card-${message}` },
      sender: { name: "users/seam", type: "BOT" } };
  });
  const chat = new GoogleChatAdapter({ api: { request }, logger, subscription: "projects/test/subscriptions/events",
    allowedUserIds: new Set(["users/42"]), defaultCwd: root, writeIntervalMs: 0 });
  const discord = { platform: "discord", sendPanel: vi.fn(async channel => ({ channel, id: "discord-card" })),
    editPanel: vi.fn(async () => {}), sendMessage: vi.fn(async channel => ({ channel, id: "discord-message" })) };
  const adapter = multiplexChatAdapters([discord as any, chat], id => store.getByChannelRef(id)?.platform ?? "discord");
  const orchDeps = { logger, store, router, modelCatalog, adapter, renderer: discordRenderer,
    config: { DATA_DIR: root, REPOS_ROOT: root, TURN_TIMEOUT_SECONDS: 60, DEFAULT_AGENT: "caller", DEFAULT_MODEL: "caller-model",
      SEAM_DISPATCH_STATUS_PANEL: true, SEAM_DISPATCH_OUTPUT_STYLE: "messages", REPO_EMOJIS: new Map(),
      channelPresets: new Map(), threadPresets, SEAM_PARTICIPANT_USER_IDS: new Set(), SEAM_CONFIG_ADMIN_USER_IDS: new Set() } as any };
  const orch = new Orchestrator(orchDeps);
  await orch.loadPlugins();
  const hub = localBridgeHub(profiles, root, wiring);
  const get = hub.get.bind(hub);
  hub.get = location => get(location === "fixture-host" ? "local" : location);
  hub.isBridgeReady = location => ["local", "fixture-host"].includes(location);
  orch.setBridgeHub(hub);
  chat.setCommandDeps({ store, router, mutation: orch.getConfigMutation(), runtimeTransition: orch.getRuntimeTransition(),
    cancelChannel: ch => orch.cancelChannel(ch), deliveryForChannel: (ch, id) => orch.deliveryForChannel(ch, id) } as any);
  const admitted: DispatchSpec[] = [];
  const mcp = new SeamMcpServer({ logger, resolveSession: token => token === "fixture-token" ? store.get(caller.id) ?? undefined : undefined,
    describeConfig: record => router.describeConfig(record),
    listConfigEntities: record => ({ schedules: [], presets: store.listPresetsForProject(record.parentRef).map(p => ({
      name: p.name, scope: p.projectRef ? "project" as const : "global" as const, agentId: p.agentId, model: p.model,
      effort: p.effort, cwd: p.repoPath, description: p.description, role: p.role, disableThreadPrefix: p.disableThreadPrefix,
    })) }),
    enqueueDispatch: async spec => { await enqueueDispatchSpec(root, spec, store.turnAttempts); admitted.push(spec); },
  });
  await mcp.start();
  cleanups.push(async () => { await mcp.stop(); await router.disposeAll();
    for (const child of children) { child.kill(); child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); }
    store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function preset(name = "research-review", projectRef: string | null = null, overrides: Partial<Preset> = {}) {
    const row: Preset = { id: `preset-${projectRef ?? "global"}-${name}`, name, projectRef, description: "Synthetic specialist",
      agentId: "specialist", model: "worker-model", effort: "high", repoPath: repo,
      instructions: "PRESET_INSTRUCTION_MARKER", role: null, disableThreadPrefix: null, permission: null,
      toolsAllow: null, toolsExclude: null, statusCardStyle: null, createdBy: "fixture-owner",
      createdUtc: "2026-12-01T00:00:00Z", updatedUtc: "2026-12-01T00:00:00Z", ...overrides };
    store.upsertPreset(row); return row;
  }
  async function call(name: string, args: object = {}) {
    const reply = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, { method: "POST",
      headers: { "content-type": "application/json", "X-Seam-Session": "fixture-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return (await reply.json() as any).result;
  }
  const handoff = async (worker = "research-review", extra = {}) => {
    const reply = await call("handoff", { worker, prompt: "Review the synthetic plan", ...extra });
    expect(reply.isError).not.toBe(true); expect(reply.content[0].text).toContain("dispatch");
    return admitted.at(-1)!;
  };
  const replaceController = async () => {
    orch.suspendForRestart();
    const next = new Orchestrator(orchDeps); await next.loadPlugins(); next.setBridgeHub(hub); return next;
  };
  return { root, repo, store, router, caller, orch, chat, discord, request, createdCards, calls, preset, call, handoff, admitted, replaceController,
    onCallerPrompt: (fn: () => Promise<void>) => { onCallerPrompt = fn; } };
}

const cardWrites = (f: Awaited<ReturnType<typeof fixture>>) => f.request.mock.calls.map(([, req]) => req)
  .filter(req => req.data?.cardsV2);
const cardText = (request: any) => JSON.stringify(request.data.cardsV2);

describe("Google Chat named preset handoffs", () => {
  it("discovers a global, runs two fresh specialists, settles origin cards and retains the caller conversation", async () => {
    const f = await fixture(); f.preset();
    const callerRuntime = await f.router.getOrStartRuntime(f.caller);
    await callerRuntime.prompt("remember caller conversation");
    const before = f.store.get(f.caller.id);
    expect((await f.call("config_describe")).content[0].text).toContain("research-review");
    for (let n = 0; n < 2; n++) {
      const spec = await f.handoff();
      expect(spec).toMatchObject({ target: f.caller.channelRef, returnTo: f.caller.channelRef, session: "isolated", preset: "research-review" });
      await f.orch.observeQueuedDispatch(spec);
      await expect(f.orch.dispatchInjectTurn(spec)).resolves.toMatchObject({ output: "SPECIALIST_RESULT" });
      expect(f.store.turnAttempts.get(spec.id)?.state).toBe("completed");
      expect(JSON.parse(f.store.turnAttempts.get(spec.id)!.identity)).toMatchObject({
        agent: "specialist", model: "worker-model", effort: "high", cwd: f.repo, location: "local", session: "isolated" });
    }
    const workers = f.calls.prompts.filter(p => p.sessionId !== before!.acpSessionId);
    expect(f.calls.launches.filter(p => p.agentId === "specialist")).toEqual([0, 1].map(() => expect.objectContaining({
      agentId: "specialist", model: "worker-model", effort: "high", cwd: f.repo })));
    expect(f.calls.news.filter(p => p.cwd === f.repo)).toHaveLength(2);
    expect(f.calls.settings.filter(p => p.configId === "effort" && p.value === "high")).toHaveLength(2);
    expect(new Set(workers.map(p => p.sessionId)).size).toBe(2);
    expect(workers.every(p => JSON.stringify(p.prompt).includes("PRESET_INSTRUCTION_MARKER"))).toBe(true);
    expect(f.store.get(f.caller.id)).toEqual(before);
    expect(f.router.getRuntime(f.caller.id)).toBe(callerRuntime);
    const posts = cardWrites(f).filter(req => req.method === "POST");
    const resultCards = cardWrites(f).filter(req => cardText(req).includes("SPECIALIST_RESULT") && cardText(req).includes("Result"));
    expect(resultCards).toHaveLength(2);
    expect(posts.every(req => req.url.endsWith("/spaces/session-home/messages") && !req.data.thread)).toBe(true);
    expect(f.discord.sendPanel).not.toHaveBeenCalled();
    expect(f.calls.prompts).toHaveLength(3); // One caller turn, two specialists.
    const pending = fs.readdirSync(dispatchDirs(f.root).pending).filter(name => name.endsWith(".json"))
      .map(name => JSON.parse(fs.readFileSync(path.join(dispatchDirs(f.root).pending, name), "utf8")));
    expect(pending.filter(spec => spec.kind === "report_back")).toEqual([]);
    expect(f.admitted).toHaveLength(2);
    const memory: string[] = []; callerRuntime.onEvent(event => { if (event.kind === "agent-text") memory.push(event.text); });
    await callerRuntime.prompt("recall caller conversation");
    expect(memory.join("")).toBe("CALLER_MEMORY");
  });

  it("keeps a native-topic invocation at its Space and resolves the stored project scope before globals", async () => {
    const f = await fixture("stored-project");
    f.preset(); f.preset("research-review", "stored-project", { instructions: "SCOPED_MARKER" });
    f.preset("research-review", "other-project", { instructions: "QUALIFIED_MARKER" });
    const turns: Promise<void>[] = [];
    const incoming: any[] = [];
    f.chat.onMessage(msg => { incoming.push(msg); const turn = f.orch.handleIncomingMessage(msg); turns.push(turn); return turn; });
    let worker = "research-review";
    f.onCallerPrompt(async () => {
      const spec = await f.handoff(worker, { reportBack: false });
      await f.orch.observeQueuedDispatch(spec);
      await f.orch.dispatchInjectTurn(spec);
    });
    for (const [name, marker] of [["research-review", "SCOPED_MARKER"], ["other-project/research-review", "QUALIFIED_MARKER"]]) {
      worker = name!;
      await f.chat.receiveEvent({ type: "MESSAGE", space: { name: "spaces/session-home", spaceType: "SPACE" },
        user: { name: "users/42", type: "HUMAN" }, message: { name: `spaces/session-home/messages/invocation-${turns.length}`,
          text: "START_PRESET_HANDOFF", threadReply: true, thread: { name: "spaces/session-home/threads/native-topic" } } });
      await Promise.all(turns);
      expect(incoming.at(-1).channel).toEqual({ platform: "google-chat", id: "session-home" });
      const workerPrompt = f.calls.prompts.findLast(p => JSON.stringify(p.prompt).includes(marker));
      expect(workerPrompt).toBeDefined();
      expect(f.store.get(f.caller.id)?.parentRef).toBe("stored-project");
    }
    const resultCards = cardWrites(f).filter(req => cardText(req).includes("Result") && cardText(req).includes("SPECIALIST_RESULT"));
    expect(resultCards.map(req => {
      const post = f.createdCards.get(req.url.split("/v1/")[1]); expect(post).toBeDefined(); return post.data.thread;
    })).toEqual([undefined, undefined]);
    expect(f.request.mock.calls.filter(([, req]) => req.method === "POST" && req.data?.text?.includes("SPECIALIST_RESULT")
      && req.data?.thread?.name === "spaces/session-home/threads/native-topic")).toHaveLength(2);
    expect(cardWrites(f).filter(req => cardText(req).includes("Result") && cardText(req).includes("SPECIALIST_RESULT"))).toHaveLength(2);
  });

  it("uses explicit agent@host and reuses a completed attempt after controller replacement without another prompt", async () => {
    const f = await fixture();
    const spec = await f.handoff("specialist@fixture-host");
    await f.orch.dispatchInjectTurn(spec);
    expect(JSON.parse(f.store.turnAttempts.get(spec.id)!.identity)).toMatchObject({ agent: "specialist", location: "fixture-host" });
    const before = f.calls.prompts.length;
    // The public durable replay path must not submit this already-completed task again.
    const restarted = await f.replaceController();
    await restarted.dispatchInjectTurn(spec);
    expect(f.calls.prompts).toHaveLength(before);
    expect(f.calls.loads).toEqual([]);
  });

  it("preserves the actual missing-preset and execution-host cwd failures on native Chat cards", async () => {
    const f = await fixture();
    const missing = await f.handoff("missing-preset");
    await f.orch.observeQueuedDispatch(missing);
    await expect(f.orch.dispatchInjectTurn(missing)).rejects.toThrow('unknown preset "missing-preset"');
    f.preset("missing-repo", null, { repoPath: path.join(f.root, "missing-repo") });
    const badRepo = await f.handoff("missing-repo");
    await f.orch.observeQueuedDispatch(badRepo);
    await expect(f.orch.dispatchInjectTurn(badRepo)).rejects.toThrow("Fixture host cwd does not exist");
    expect(cardWrites(f).some(req => cardText(req).includes("unknown preset"))).toBe(true);
    expect(cardWrites(f).map(cardText).join("\n")).toContain("Fixture host cwd");
    expect(f.calls.prompts).toEqual([]);
    expect(f.admitted).toHaveLength(2);
  });
});
