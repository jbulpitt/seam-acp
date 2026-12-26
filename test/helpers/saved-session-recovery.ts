// Real sessiond/adapter-child processes and SQLite; the provider is a fixture.
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pino } from "pino";
import { makeMux, type AgentAdapter } from "@seam/adapters";
import { classifyCodexError } from "../../packages/adapters/src/profiles/codex.js";
import { classifyClaudeError } from "../../packages/adapters/src/profiles/claude.js";
import { classifyCopilotError } from "../../packages/adapters/src/profiles/copilot.js";
import { SessiondServer } from "../../packages/bridge/src/sessiond-server.js";
import { SessiondClient, SessiondClientError } from "../../packages/bridge/src/sessiond-client.js";
import { SupervisedSlots, forwardInput } from "../../packages/bridge/src/supervised-slots.js";
import { SessionRouter } from "../../packages/core/src/core/session-router.js";
import { SessionStore } from "../../packages/core/src/core/session-store.js";
import { Orchestrator } from "../../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "../model-catalog-fixture.js";
import { visualConfig } from "../plugin-card-visuals-fixture.js";
import type { SessionExecutables } from "./saved-session-executables.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAgent = path.resolve(here, "../fixtures/fake-acp-agent.mjs");
export const SAVED_SESSION = "saved-conversation";
/** The `notFound` cases' saved id: Claude's classifier only reads UUIDs. */
export const NOT_FOUND_SESSION = "11111111-2222-4333-8444-555555555555";

export async function savedSessionHost(options: {
  agentFixture?: string;
  threadRef?: string;
  onInputUnavailable?: (slot: number, error: Error) => void;
  failLoad?: boolean;
  loadGate?: boolean;
  newGate?: boolean;
  promptGate?: boolean;
  /** What a gated prompt says once released. */
  finalText?: string;
  retry?: { warning: { title: string; details?: string };
    later?: { title: string; category: string }; fail?: string; signIn?: boolean; afterEnd?: boolean };
  flaky?: { cliLine?: string; fail?: string };
  sessionGone?: boolean;
  /** Each new session has its own id, and cannot be loaded until it has had a prompt;
   * the refusal is worded as this agent words it. */
  forgetsUnprompted?: "codex" | "claude" | "copilot";
  /** Refuse a load from any folder but the first one, as AGY does. */
  folderBound?: boolean;
  /** A "not found" load answer, with what `session/status` then says. Claude's
   * wording and classifier unless `codex`. */
  notFound?: { status: "saved" | "missing" | "unsupported"; oldWording?: boolean; codex?: boolean;
    /** Copilot's wording, naming the session asked for or another one. */
    copilot?: "this" | "another" };
  legacy?: boolean;
  oldAuthDisarm?: boolean;
  authFailure?: boolean;
  authExpired?: boolean;
  /** Emit one session/update before the auth rejection. */
  authOutputFirst?: boolean;
  /** Run one tool before the auth rejection. */
  authToolFirst?: boolean;
  connectionFailure?: boolean;
  writerLock?: boolean;
  recoverySleep?: (ms: number) => Promise<void>;
  runtimeIdleTtlMs?: number;
  /** Copilot-style effort: a config option on the running agent. */
  configEffort?: boolean;
  /** Effort echoed after a successful option write. */
  effortReply?: string;
  /** A file under `root` naming the config option the agent refuses, as `reject.config`. */
  rejectConfig?: boolean;
  /** Claude-style Fast: changing it needs a fresh session. */
  fastMode?: boolean;
  /** Claude-style effort: sent with the session, so changing it reloads. */
  metaEffort?: boolean;
  /** Levels the catalog lists for `metaEffort`; a test may change the array mid-run. */
  effortLevels?: string[];
  /** A second agent, `claude`, on the same fixture. */
  otherAgent?: boolean;
  strictModes?: boolean;
  /** The saved session's agent. The bridge picks its adapter by this id. */
  agentId?: "codex" | "copilot" | "claude";
  /** What every prompt streams back before ending. */
  promptChunks?: Array<{ text: string; messageId?: string }>;
  /** A bridge that does not own turn recovery, so the controller reads the raw reply. */
  olderBridge?: boolean;
  /** Models the agent offers besides `default`. */
  models?: string[];
} & Partial<SessionExecutables> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-797-"));
  const failure = path.join(root, "load.failure");
  if (options.failLoad) await fs.writeFile(failure, "fixture outage");
  const authFailure = path.join(root, "auth.failure");
  if (options.authFailure) await fs.writeFile(authFailure, "fixture authentication required");
  const connectionFailure = path.join(root, "connection.failure");
  if (options.connectionFailure) await fs.writeFile(connectionFailure, "fixture provider 503");
  const bin = path.join(root, "bin");
  await fs.mkdir(bin);
  await fs.symlink(options.agentFixture ?? fakeAgent, path.join(bin, "codex-acp"));
  // Claude is the Claude harness, reporting its modes as `claude-agent-acp` does.
  if (options.otherAgent || options.agentId === "claude") {
    await fs.symlink(options.agentFixture ?? fakeAgent, path.join(bin, "claude-agent-acp"));
  }
  const server = new SessiondServer({ socketPath: path.join(root, "control.sock"),
    statePath: path.join(root, "slots.json"), resumeDir: path.join(root, "resume"),
    holderPath: options.holderPath ?? process.env.SEAM_SLOT_HOLDER_PATH ?? path.join(here, "slot-holder-source.mjs") });
  await server.start();
  let client = await SessiondClient.connect(path.join(root, "control.sock"));
  const logger = pino({ level: "silent" });
  const commands: any[] = [];
  const inputFailures: Array<{ slot: number; reason: string }> = [];
  let slots!: SupervisedSlots;
  let dropAtPrompt: "lost" | "delivered" | undefined;
  class Socket extends EventEmitter {
    readyState = 1;
    deliver(frame: unknown) { if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(frame))); }
    send(raw: string) {
      const frame = JSON.parse(raw);
      commands.push(frame);
      void this.handle(frame).catch(error => this.deliver(frame.type === "rpc"
        ? { type: "rpc_reply", id: frame.id, ok: false, error: error.message }
        : frame.type === "data" ? { slot: frame.slot, type: "exit", code: 1, spawnError: error.message }
        : { type: "cmd_reply", cmdId: frame.cmdId, error: error.message,
          // As the real bridge does (bridge/src/index.ts); the controller's retries key on it.
          ...(error instanceof SessiondClientError ? { errorCode: error.code } : {}) }));
    }
    async handle(frame: any) {
      if (frame.type === "data") {
        const drop = dropAtPrompt && frame.data.includes('"session/prompt"') ? dropAtPrompt : undefined;
        if (drop) dropAtPrompt = undefined;
        // The controller has written the frame; the socket dies with it unread.
        if (drop === "lost") { this.close(); return; }
        await forwardInput(slots, frame.slot, frame.data,
          (slot, reason) => {
            inputFailures.push({ slot, reason });
            this.deliver({ slot, type: "exit", code: 1, spawnError: reason });
          },
          (slot, error) => { this.close(); options.onInputUnavailable?.(slot, error); });
        if (drop === "delivered") this.close();
        return;
      }
      if (frame.type === "kill") { await slots.kill(frame.slot); return; }
      if (frame.type === "ping") { this.deliver({ type: "pong" }); return; }
      if (frame.type === "rpc" && frame.method === "spawn") {
        slots.configure(frame.params.slot, options.strictModes ? { ...frame.params, env: {
          ...frame.params.env, FAKE_AGENT_STRICT_MODES: "1",
          FAKE_AGENT_CLAUDE_MODES: frame.params.agentId === "claude" ? "1" : "",
        } } : frame.params);
        this.deliver({ type: "rpc_reply", id: frame.id, ok: true,
          result: { projectMcpInjection: true, ...(options.olderBridge ? {} : { rung1RecoveryVersion: 1 }) } });
        return;
      }
      if (frame.type !== "cmd") return;
      const p = frame.payload;
      let result: unknown;
      let activate: (() => void) | undefined;
      switch (frame.action) {
        case "listSlots": result = await slots.listSlots(); break;
        case "replayOutput": {
          const replay = await slots.replay(p.slot, p.afterSeq);
          result = replay.result; activate = replay.activate; break;
        }
        case "ackOutput": await slots.ack(p.slot, p.throughSeq); result = {}; break;
        case "armRung1Recovery": result = await slots.armRecovery(p.slot, p); break;
        case "disarmRung1Recovery": result = await slots.disarmRecovery(p.slot, p.submissionId); break;
        case "reconcileRung1Recovery": result = await slots.reconcileRecovery(p.slot, p); break;
        case "permissionStatus": result = await slots.permissionControl(p.slot, "permission_status", p.permission); break;
        case "answerPermission": result = await slots.permissionControl(p.slot, "answer_permission", p.permission, p.response); break;
        default: throw new Error(`unexpected fixture command: ${frame.action}`);
      }
      this.deliver({ type: "cmd_reply", cmdId: frame.cmdId, payload: result });
      activate?.();
    }
    close() { this.readyState = 3; this.emit("close"); }
  }
  let socket = new Socket();
  const makeSlots = () => new SupervisedSlots({ client, copilotCmd: fakeAgent, localCwd: root,
    adapterChildPath: options.adapterChildPath ?? path.join(here, options.oldAuthDisarm ? "adapter-child-old-auth-disarm.mjs"
      : options.legacy ? "adapter-child-legacy.mjs" : "adapter-child-source.mjs"),
    environment: { HOME: root, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      FAKE_AGENT_PIDS: path.join(root, "agent.pids"), FAKE_AGENT_REQUESTS: path.join(root, "requests.jsonl"),
      FAKE_AGENT_LOAD_FAILURE: failure, FAKE_AGENT_NEW_SESSION_ID: "replacement-conversation",
      ...(options.loadGate ? { FAKE_AGENT_LOAD_GATE: path.join(root, "load.release") } : {}),
      ...(options.newGate ? { FAKE_AGENT_NEW_GATE: path.join(root, "new.release") } : {}),
      ...(options.promptGate ? { FAKE_AGENT_PROMPT_GATE: path.join(root, "prompt.release") } : {}),
      ...(options.finalText ? { FAKE_AGENT_FINAL_TEXT: options.finalText } : {}),
      ...(options.flaky ? { FAKE_AGENT_FLAKY: JSON.stringify({ ...options.flaky, gate: path.join(root, "retry.release") }) } : {}),
      ...(options.retry ? { FAKE_AGENT_RETRY: JSON.stringify({ ...options.retry, gate: path.join(root, "retry.release") }) } : {}),
      FAKE_AGENT_AUTH_FAILURE: authFailure,
      ...(options.agentId === "claude" ? { FAKE_AGENT_CLAUDE_MODES: "1" } : {}),
      ...(options.effortReply ? { FAKE_AGENT_EFFORT_REPLY: options.effortReply } : {}),
      ...(options.rejectConfig ? { FAKE_AGENT_REJECT_CONFIG: path.join(root, "reject.config") } : {}),
      ...(options.promptChunks ? { FAKE_AGENT_PROMPT_CHUNKS: JSON.stringify(options.promptChunks) } : {}),
      ...(options.authExpired ? { FAKE_AGENT_AUTH_ERROR: JSON.stringify({ code: -32000,
        message: "Failed to authenticate: OAuth session expired and could not be refreshed",
        data: classifyClaudeError(new Error("Failed to authenticate: OAuth session expired and could not be refreshed"), "codex") }) } : {}),
      ...(options.authOutputFirst ? { FAKE_AGENT_AUTH_OUTPUT_FIRST: "1" } : {}),
      ...(options.authToolFirst ? { FAKE_AGENT_AUTH_TOOL_FIRST: "1" } : {}),
      ...(options.connectionFailure ? { FAKE_AGENT_CONNECTION_FAILURE: connectionFailure } : {}),
      ...(options.writerLock ? { FAKE_AGENT_WRITER_LOCK: path.join(root, "session.writer") } : {}),
      ...(options.folderBound ? { FAKE_AGENT_SESSION_CWD: root } : {}),
      ...(options.sessionGone ? { FAKE_AGENT_MISSING_SESSION: SAVED_SESSION } : {}),
      ...(options.forgetsUnprompted ? { FAKE_AGENT_FORGETS_UNPROMPTED: options.forgetsUnprompted } : {}),
      ...(options.notFound ? { FAKE_AGENT_NOT_FOUND: NOT_FOUND_SESSION, FAKE_AGENT_STATUS: options.notFound.status,
        ...(options.notFound.oldWording ? { FAKE_AGENT_NOT_FOUND_OLD: "1" } : {}),
        ...(options.notFound.codex ? { FAKE_AGENT_NOT_FOUND_CODEX: "1" } : {}),
        ...(options.notFound.copilot ? { FAKE_AGENT_NOT_FOUND_COPILOT: options.notFound.copilot } : {}) } : {}) },
    onFrame: frame => socket.deliver(frame), onStderr: () => {} });
  slots = makeSlots();
  let mux = makeMux({ id: "fixture" });
  mux.attach(socket as never);
  socket.deliver({ type: "hello", instanceId: "fixture", capabilities: { durableSlots: true } });
  const db = path.join(root, "sessions.db");
  const store = new SessionStore(db);
  const now = new Date().toISOString();
  const agentId = options.agentId ?? "codex";
  const threadRef = options.threadRef ?? "fixture-thread";
  const record = { id: `discord:${threadRef}`, platform: "discord", channelRef: threadRef,
    parentRef: null, agentId, acpSessionId: options.notFound ? NOT_FOUND_SESSION : SAVED_SESSION, repoPath: root,
    configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  // These cases keep the fixture's "codex" id, so the classifier is told that id too.
  const classifyError = options.forgetsUnprompted === "copilot" || options.notFound?.copilot
    ? (error: unknown) => classifyCopilotError(error, "codex")
    : options.forgetsUnprompted === "claude" || options.notFound && !options.notFound.codex
    ? (error: unknown) => classifyClaudeError(error, "codex")
    : agentId === "claude" ? classifyClaudeError
    : agentId === "copilot" ? (error: unknown) => classifyCopilotError(error) : classifyCodexError;
  const profile = { id: agentId, defaultModel: "default", classifyError,
    ...(options.fastMode ? { fastMode: { configId: "fast", onValue: "on", offValue: "off" } } : {}),
    ...(options.models ? { staticModels: ["default", ...options.models].map(id => ({ modelId: id, name: id })) } : {}),
    ...(options.metaEffort ? { effort: { mechanism: "meta", levels: options.effortLevels ?? ["low", "high"] },
      newSessionMeta: (_model?: string, effort?: string) => ({ claudeCode: { options: { effort } } }) } : {}),
    ...(options.configEffort ? { effort: { mechanism: "configOption", configId: "reasoning_effort",
      levels: ["low", "high"] } } : {}),
    spawn() { throw new Error("must use bridge"); } } as unknown as AgentAdapter;
  const profiles = options.otherAgent ? [profile, { ...profile, id: agentId === "claude" ? "codex" : "claude" } as AgentAdapter] : [profile];
  const catalog = fixtureModelCatalog(profiles);
  const routers: SessionRouter[] = [];
  const notices: Array<{ channel: unknown; text: string }> = [];
  function makeRouter(additionalThreads: readonly string[] = []) {
    const router = new SessionRouter({ logger, store, profiles, modelCatalog: catalog,
      runtimeIdleTtlMs: options.runtimeIdleTtlMs,
      // The router only takes a harness from what the host reports.
      ...(agentId === "claude" || options.strictModes ? { profileMetadata: (id: string) => id === "claude" ? { harness: "claude" } as never : undefined } : {}),
      defaultAgentId: agentId, defaultModel: "default",
      threadPresets: new Map([record.channelRef, ...additionalThreads].map(thread => [thread, { location: "fixture" }])),
      seamMcp: { registry: {} as any, getPort: () => undefined, isBridgeSession: () => true,
        bindSessionLocation: () => {}, muxForLocation: () => mux } });
    routers.push(router);
    return router;
  }
  function makeOrchestrator(router: SessionRouter, adapterOverrides: Record<string, unknown> = {},
    configOverrides: Record<string, unknown> = {}) {
    const adapter = { sendMessage: async (channel: unknown, text: string) => {
      notices.push({ channel, text }); return { channel, id: "fixture-message" };
    },
      editPanel: async () => {}, deleteMessage: async () => {}, ...adapterOverrides };
    const orch = new Orchestrator({ logger, store, router, modelCatalog: catalog,
      adapter: adapter as any, renderer: discordRenderer as any,
      ...(options.recoverySleep ? { recoverySleep: options.recoverySleep } : {}),
      config: { ...visualConfig, DATA_DIR: root, REPOS_ROOT: root, TURN_TIMEOUT_SECONDS: 60, REPO_EMOJIS: new Map(),
        DISCORD_ALLOWED_USER_IDS: new Set(["fixture-user"]),
        channelPresets: new Map(), threadPresets: new Map(), ...configOverrides } as any });
    orch.setBridgeHub({ isBridgeReady: () => true, muxFor: () => mux, onBridgeReady: () => () => {} } as any);
    return orch;
  }
  const requests = async () => (await fs.readFile(path.join(root, "requests.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line));
  return { root, db, record, store, get mux() { return mux; }, server, get slots() { return slots; }, get client() { return client; },
    catalog, commands, inputFailures, notices, makeRouter, makeOrchestrator, requests,
    /** The socket drops as the next `session/prompt` crosses it, before or after the bridge passes it on. */
    dropAtNextPrompt(how: "lost" | "delivered") { dropAtPrompt = how; },
    promptStillToDrop: () => dropAtPrompt !== undefined,
    /** The bridge socket drops and stays down until `reconnectController`. */
    disconnectBridge: () => socket.close(),
    /** A partial update on the slot stream, without opening the agent's prompt gate. */
    deliverPromptText(slot: number, text: string) {
      socket.deliver({ slot, type: "data", data: JSON.stringify({ jsonrpc: "2.0", method: "session/update",
        params: { sessionId: SAVED_SESSION, update: { sessionUpdate: "agent_message_chunk",
          content: { type: "text", text } } } }) + "\n" });
    },
    reconnectController(cold = false) {
      socket.close();
      if (cold) mux = makeMux({ id: "fixture" });
      socket = new Socket();
      mux.attach(socket as never);
      socket.deliver({ type: "hello", instanceId: "fixture", capabilities: { durableSlots: true } });
    },
    async restartBridge() {
      socket.close();
      client.close();
      client = await SessiondClient.connect(path.join(root, "control.sock"));
      socket = new Socket();
      slots = makeSlots();
      await slots.rebind();
      mux.attach(socket as never);
      socket.deliver({ type: "hello", instanceId: "replacement-fixture", capabilities: { durableSlots: true } });
    },
    repairLoad: () => fs.rm(failure, { force: true }),
    releaseLoad: () => fs.writeFile(path.join(root, "load.release"), "released"),
    releaseNew: () => fs.writeFile(path.join(root, "new.release"), "released"),
    releasePrompt: () => fs.writeFile(path.join(root, "prompt.release"), "released"),
    releaseRetry: () => fs.writeFile(path.join(root, "retry.release"), "released"),
    async close() {
      for (const router of routers) await router.disposeAll();
      socket.close();
      client.close();
      await server.close({ terminateChildren: true });
      store.close();
      await fs.rm(root, { recursive: true, force: true });
    } };
}

export async function loadOutageProof(recoverySleep?: (ms: number) => Promise<void>, executables?: SessionExecutables) {
  const h = await savedSessionHost({ ...executables, failLoad: true, recoverySleep });
  try {
    const router = h.makeRouter();
    let loadError: any;
    const first = await router.getOrStartRuntime(h.record).catch(error => { loadError = error; });
    const afterFailure = h.store.get(h.record.id)!.acpSessionId;
    const beforeRepair = await h.requests();
    await h.repairLoad();
    const orch = h.makeOrchestrator(router);
    const runtime = first ?? await (orch as any).acquireRecordedRuntime(h.record, "fixture-turn", SAVED_SESSION);
    await runtime.prompt("continue");
    const reopened = new SessionStore(h.db);
    const finalId = reopened.get(h.record.id)!.acpSessionId;
    reopened.close();
    const requests = await h.requests();
    return { afterFailure, finalId, loadError: loadError && { message: loadError.message,
      code: loadError.code, data: loadError.data },
      loadsBeforeRepair: beforeRepair.filter(r => r.method === "session/load").length,
      newSessions: requests.filter(r => r.method === "session/new").length,
      promptSession: requests.findLast(r => r.method === "session/prompt")?.params.sessionId };
  } finally { await h.close(); }
}

export async function sessionGoneProof(h: Awaited<ReturnType<typeof savedSessionHost>>, router: SessionRouter, recordedResume = false) {
  const orch = h.makeOrchestrator(router);
  const first = await orch.injectTurn(h.record, "continue first turn", { session: "live",
    ...(recordedResume ? { resumeSessionId: SAVED_SESSION } : {}) });
  if (first.error) throw first.cause ?? new Error(first.error);
  const afterRecovery = h.store.get(h.record.id)!.acpSessionId;
  await router.invalidate(h.record.id);
  const later = await orch.injectTurn(h.store.get(h.record.id)!, "continue later turn", { session: "live" });
  if (later.error) throw later.cause ?? new Error(later.error);
  const reopened = new SessionStore(h.db);
  const finalId = reopened.get(h.record.id)!.acpSessionId;
  reopened.close();
  const requests = await h.requests();
  return { afterRecovery, finalId, notices: h.notices,
    missingLoads: requests.filter(r => r.method === "session/load" && r.params.sessionId === SAVED_SESSION).length,
    laterLoads: requests.filter(r => r.method === "session/load" && r.params.sessionId === afterRecovery).length,
    newSessions: requests.filter(r => r.method === "session/new").length,
    promptSessions: requests.filter(r => r.method === "session/prompt").map(r => r.params.sessionId) };
}

export async function handoverProof(legacy = false, executables?: SessionExecutables) {
  const h = await savedSessionHost({ ...executables, legacy });
  try {
    const previous = h.makeRouter();
    const runtime = await previous.getOrStartRuntime(h.record);
    const child = (runtime as any).child;
    const slot = child.slot;
    const before = (await h.client.listSlots()).health.find(row => row.slot === slot)!;
    h.store.turnAttempts.registerOwner("old-controller");
    const attempt = h.store.turnAttempts.claim({ id: "stranded", target: h.record.channelRef, prompt: "missing prompt",
      session: "live", kind: "parked", createdUtc: new Date().toISOString() }, "fixture-identity", "old-controller", "dispatch");
    h.store.turnAttempts.bind(attempt, SAVED_SESSION);
    h.store.turnAttempts.startPrompt(attempt);
    const snapshot = await h.slots.armRecovery(slot, { submissionId: "stranded-submission", acpSessionId: SAVED_SESSION,
      continuation: "continue" });
    h.store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "fixture", slot,
      submissionId: snapshot.submissionId, acpSessionId: SAVED_SESSION, delegatedUtc: snapshot.updatedUtc });
    h.store.turnAttempts.suspendBoot("old-controller");
    runtime.releaseRecovery();
    child.detach();
    const router = h.makeRouter();
    const orch = h.makeOrchestrator(router);
    await orch.loadPlugins();
    await (orch as any).adoptRemoteRecoveryOwned(h.store.turnAttempts.get(attempt.id));
    const boundAfterSettlement = h.mux.isBound(slot);
    const next = await router.getOrStartRuntime(h.store.get(h.record.id)!);
    const newSlot = next.getSlot();
    let delegated = false;
    const response = await next.prompt("continue next turn", undefined, {
      onRemoteRecovery: binding => { delegated = binding.slot === slot && binding.acpSessionId === SAVED_SESSION; },
      onRemoteRecoveryReleased: () => {},
    });
    const after = (await h.client.listSlots()).health.find(row => row.slot === newSlot)!;
    const requests = await h.requests();
    return { legacy, beforePid: before.pid, afterPid: after.pid, slot, newSlot, boundAfterSettlement,
      state: h.store.turnAttempts.get(attempt.id)?.state, response: response.stopReason, delegated,
      processes: new Set(requests.map(r => r.pid)).size,
      loads: requests.filter(r => r.method === "session/load").length,
      prompts: requests.filter(r => r.method === "session/prompt").map(r => ({ pid: r.pid, session: r.params.sessionId })) };
  } finally { await h.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let result;
  if (process.argv[2] === "gone") {
    const h = await savedSessionHost({ sessionGone: true });
    try { result = await sessionGoneProof(h, h.makeRouter()); }
    finally { await h.close(); }
  } else {
    result = process.argv[2] === "load" ? await loadOutageProof() : await handoverProof(process.argv[2] === "legacy");
  }
  console.log(JSON.stringify(result, null, 2));
}
