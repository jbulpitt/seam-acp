import { testSessionRouter } from "./helpers/session-fixture.js";
/**
 * #480: compaction analysis and seed must run on the thread's bridge.
 * A synthetic local provider that completes successfully is not evidence —
 * the assertion is which spawn ran. Same shape as #466.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, promises as fs, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { classifyAgyError, claudeSessionMetadata, type AgentAdapter } from "@seam/adapters";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import * as hostFiles from "../packages/bridge/src/host-files.js";

const REMOTE = "remote-synthetic";
const MODEL = "synthetic-exact-model";
const silent = pino({ level: "silent" }) as any;
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

function setup(location = REMOTE, options: { agentId?: string; failPrompt?: boolean;
  effort?: AgentAdapter["effort"]; newSessionMeta?: AgentAdapter["newSessionMeta"];
  inspectPrompt?: (text: string) => Promise<void>; logger?: any } = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), "seam-480-"));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  const remoteCwd = path.join(cwd, "execution-host");
  mkdirSync(remoteCwd);
  // Present on the controller. A local spawn would be able to read it; the
  // remote spawn must not be handed this server.
  writeFileSync(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: {
    controllerOnly: { command: "controller-only-sentinel", env: { PRIVATE: "controller-only" } },
  } }));
  const store = new SessionStore(path.join(cwd, "test.db"));
  cleanups.push(() => store.close());
  const calls = { modes: [] as string[], prompts: [] as any[], children: [] as any[], newSessions: [] as any[],
    configChanges: [] as any[], servedEfforts: [] as string[] };
  function spawn() {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, slot: calls.children.length,
      pid: undefined, detached: false, killed: false, exitCode: null, signalCode: null,
      kill() { if (!this.killed) { this.killed = true; this.emit("exit", null, "SIGTERM"); } return true; } });
    calls.children.push(child);
    const configOptions = [{ id: "model", name: "Model", type: "select" as const, currentValue: MODEL,
      options: [{ value: MODEL, name: MODEL }] }];
    let currentEffort = "high";
    if (options.effort?.mechanism === "configOption") configOptions.push({
      id: options.effort.configId!, name: "Effort", type: "select", currentValue: currentEffort,
      options: ["low", "high"].map(value => ({ value, name: value })),
    });
    agent({ name: "synthetic-480" })
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }))
      .onRequest(methods.agent.session.new, ({ params }) => {
        calls.newSessions.push(params);
        currentEffort = (params._meta?.claudeCode as any)?.options?.effort ?? currentEffort;
        return { sessionId: "compaction-acp", configOptions };
      })
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        calls.configChanges.push(params);
        const option = configOptions.find(option => option.id === params.configId);
        if (option && typeof params.value === "string") option.currentValue = params.value;
        if (params.configId === options.effort?.configId && typeof params.value === "string") currentEffort = params.value;
        return { configOptions };
      })
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        calls.prompts.push(params);
        calls.servedEfforts.push(currentEffort);
        await options.inspectPrompt?.(params.prompt.map(part => part.type === "text" ? part.text : "").join(""));
        if (options.failPrompt) throw RequestError.invalidParams({ errorKind: "invalid_request",
          agentId: options.agentId ?? "agy" }, "fixture compaction helper failed");
        await client.notify(methods.client.session.update, { sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "synthetic result" } } });
        return { stopReason: "end_turn" };
      })
      .onNotification(methods.agent.session.cancel, () => {})
      .onRequest(methods.agent.session.setMode, ({ params }) => { calls.modes.push(params.modeId); return {}; })
      .connect(ndJsonStream(Writable.toWeb(stdout) as WritableStream<Uint8Array>, Readable.toWeb(stdin) as ReadableStream<Uint8Array>));
    return child as any;
  }
  const localSpawn = vi.fn(spawn), remoteSpawn = vi.fn(spawn), localDelete = vi.fn(async () => {});
  const profile = { id: options.agentId ?? "agy", displayName: "Synthetic", defaultModel: MODEL,
    classifyError: classifyAgyError,
    effort: options.effort ?? { mechanism: "spawnArgs", levels: ["high"] }, spawn: localSpawn,
    ...(options.newSessionMeta ? { newSessionMeta: options.newSessionMeta } : {}),
    sessionManager: { deleteSession: localDelete, getTranscript: async () => "" } } as unknown as AgentAdapter;
  const now = new Date().toISOString();
  const record = { id: "discord:author", platform: "discord", channelRef: "author", parentRef: "parent",
    agentId: profile.id, acpSessionId: "live-session-untouched", repoPath: cwd, configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  const manager = {
    getTranscript: async () => "### User\nhello\n\n### Assistant\nworld\n",
    deleteSession: localDelete,
  };
  const remoteSeam = { type: "http", name: "seam-mcp", url: "https://seam.example/mcp", headers: [{ name: "X-Seam-Session", value: "author-token" }] };
  const router = testSessionRouter({ permissionOptions: () => ({}), ensureSessionRecord: () => ({ ...record }), getProfile: () => profile, listProfiles: () => [profile],
    resolveProfileForChannel: () => profile, assertAgentAllowedForChannel() {}, assertAgentAllowedForRecord() {},
    reuseMcpServers: vi.fn(() => []), isBusy: () => false,
    describeConfig: () => ({ agent: { value: profile.id }, model: { value: MODEL }, effort: { value: "high" },
      cwd: { value: cwd }, location: { value: location }, fastMode: { value: false } }) });
  const mux = { spawn: remoteSpawn, rpc: vi.fn(async () => ({ projectMcpInjection: true })), releaseStdin: vi.fn() };
  const hub = { markSessionBridge: vi.fn(), get: vi.fn(() => ({ mux })),
    isBridgeReady: vi.fn(() => true), onBridgeReady: vi.fn((_listener: (location: string) => void) => () => {}),
    mcpServersForBridgeSpawn: vi.fn(() => remoteSeam),
    rpc: vi.fn(async () => ({})),
    writeAttachment: vi.fn(async (_location: string, _cwd: string, filename: string, bytes: Uint8Array,
      writeOptions?: { temporary?: boolean }) => hostFiles.writeHostAttachment({
      requestedCwd: remoteCwd, fallbackCwd: remoteCwd, filename, base64: Buffer.from(bytes).toString("base64"),
      temporary: writeOptions?.temporary,
    })),
    removeTemporaryAttachment: vi.fn(async (_location: string, stagedPath: string) =>
      hostFiles.removeTemporaryHostAttachment(stagedPath)),
  };
  const catalogProfile = { ...profile, staticModels: [{ modelId: MODEL, name: MODEL }] };
  const modelCatalog = fixtureModelCatalog([catalogProfile]);
  const make = () => {
    const orch = new Orchestrator({ logger: options.logger ?? silent, store, router: router as any, adapter: {} as any,
      renderer: discordRenderer, modelCatalog,
      config: { DATA_DIR: cwd, REPOS_ROOT: cwd, TURN_TIMEOUT_SECONDS: 15,
        REPO_EMOJIS: new Map(), channelPresets: new Map(), threadPresets: new Map(),
        bridgePresets: new Map([[REMOTE, {}]]) } as any });
    orch.setBridgeHub(hub as any);
    return orch;
  };
  return { cwd, remoteCwd, store, calls, localSpawn, remoteSpawn, localDelete, profile, record, manager, router, mux, hub, make, remoteSeam, location };
}

describe("#480 compaction execution boundary", () => {
  it.each(["local", REMOTE])("uses the host catalog default for omitted-model seed effort on %s", async location => {
    const h = setup(location, { agentId: "codex",
      effort: { mechanism: "configOption", configId: "reasoning_effort", levels: ["low", "high"] } });
    Object.assign(h.profile, { defaultModel: "stale-profile-default" });
    expect(await (h.make() as any).seedNewSession({ profile: h.profile, restrictionChannelId: "parent", cwd: h.cwd,
      location, sessionId: h.record.id, effort: "low", summary: "catalog default seed", leadIn: null,
    })).toBe("compaction-acp");
    expect(h.calls.configChanges).toEqual([{ sessionId: "compaction-acp", configId: "reasoning_effort", value: "low" }]);
    expect(h.calls.servedEfforts).toEqual(["low"]);
    expect(h.calls.prompts).toHaveLength(1);
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("live-session-untouched");
  });

  it.each(["local", REMOTE])("applies pinned Codex seed effort before prompting on %s", async location => {
    const h = setup(location, { agentId: "codex",
      effort: { mechanism: "configOption", configId: "reasoning_effort", levels: ["low", "high"] } });
    const orch = h.make() as any;
    expect(await orch.seedNewSession({ profile: h.profile, restrictionChannelId: "parent", cwd: h.cwd,
      location, sessionId: h.record.id, model: MODEL, effort: "low", summary: "rebuild seed", leadIn: null,
    })).toBe("compaction-acp");
    expect(h.calls.configChanges).toEqual([{ sessionId: "compaction-acp", configId: "reasoning_effort", value: "low" }]);
    expect(h.calls.servedEfforts).toEqual(["low"]);
    expect(h.calls.prompts[0].prompt[0].text).toBe("rebuild seed");
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("live-session-untouched");
  });

  it.each(["codex", "claude"])("leaves unset %s seed effort at the provider default", async agentId => {
    const h = setup(REMOTE, { agentId,
      effort: { mechanism: agentId === "codex" ? "configOption" : "meta", configId: "reasoning_effort", levels: ["low", "high"] },
      ...(agentId === "claude" ? { newSessionMeta: (model, effort) => claudeSessionMetadata({ defaultModel: MODEL }, model, effort) } : {}),
    });
    await (h.make() as any).seedNewSession({ profile: h.profile, restrictionChannelId: "parent", cwd: h.cwd,
      location: REMOTE, sessionId: h.record.id, model: MODEL, summary: "compaction seed" });
    expect(h.calls.configChanges).toEqual([]);
    expect(h.calls.servedEfforts).toEqual(["high"]);
  });

  it("gives a Claude seed session the thread's picked mode", async () => {
    const h = setup(REMOTE, { agentId: "claude", effort: { mechanism: "meta", levels: ["low", "high"] } });
    Object.assign(h.profile, { harness: "claude" });
    Object.assign(h.router, { permissionOptions: () => ({ permissionMode: () => "always" }) });
    h.store.upsert({ ...h.record, configJson: JSON.stringify({ mode: "bypassPermissions" }) });
    await (h.make() as any).seedNewSession({ profile: h.profile, restrictionChannelId: "parent", cwd: h.cwd,
      location: REMOTE, sessionId: h.record.id, model: MODEL, summary: "rebuild seed", leadIn: null });
    expect(h.calls.modes).toEqual(["bypassPermissions"]);
  });

  it("preserves Claude's pinned effort metadata for the seed", async () => {
    const h = setup(REMOTE, { agentId: "claude", effort: { mechanism: "meta", levels: ["low", "high"] },
      newSessionMeta: (model, effort) => claudeSessionMetadata({ defaultModel: MODEL }, model, effort),
    });
    await (h.make() as any).seedNewSession({ profile: h.profile, restrictionChannelId: "parent", cwd: h.cwd,
      location: REMOTE, sessionId: h.record.id, model: MODEL, effort: "low", summary: "rebuild seed", leadIn: null });
    expect(h.calls.newSessions[0]._meta.claudeCode.options.effort).toBe("low");
    expect(h.calls.configChanges).toEqual([]);
    expect(h.calls.servedEfforts).toEqual(["low"]);
  });

  it.each(["local", REMOTE])("waits for %s to reconnect before staging a large input", async location => {
    let available = false;
    let reconnect: ((location: string) => void) | undefined;
    let observedText: string | undefined;
    const text = "x".repeat(120 * 1024) + "RECONNECT-TAIL";
    const h = setup(location, { inspectPrompt: async prompt => {
      const stagedPath = /saved to the file: ([^\n]+)/.exec(prompt)?.[1] ?? "";
      if (stagedPath.startsWith(h.remoteCwd + path.sep)) observedText = await fs.readFile(stagedPath, "utf8");
    } });
    h.hub.isBridgeReady.mockImplementation(() => available);
    h.hub.get.mockImplementation(() => available ? { mux: h.mux } : undefined as any);
    h.hub.onBridgeReady.mockImplementation(listener => {
      reconnect = listener;
      return () => { reconnect = undefined; };
    });
    const run = (h.make() as any).makeCompactionRunAgent(h.profile, h.manager, {
      model: MODEL, cwd: h.cwd, location, restrictionChannelId: "parent",
    });
    const work = run(text, "reconnecting-stage");
    try {
      await vi.waitFor(() => expect(h.hub.onBridgeReady).toHaveBeenCalledOnce());
      expect(h.hub.writeAttachment).not.toHaveBeenCalled();
      expect(h.remoteSpawn).not.toHaveBeenCalled();
      expect(h.calls.prompts).toHaveLength(0);
    } finally {
      available = true;
      reconnect?.(location);
      await work;
    }
    expect(observedText).toBe(text);
    expect(h.hub.writeAttachment).toHaveBeenCalledOnce();
    expect(h.hub.removeTemporaryAttachment).toHaveBeenCalledOnce();
    expect(h.calls.prompts).toHaveLength(1);
  });

  it.each(["agy", "claude", "codex"])("delivers an entire over-limit %s stage on the remote host and removes it", async agentId => {
    const tail = "FINAL-STAGE-TAIL-\u03bb";
    const text = "synthetic history\n".repeat(9_000) + tail;
    let stagedPath = "";
    let observedText: string | undefined;
    let observedMode: number | undefined;
    const h = setup(REMOTE, { agentId, inspectPrompt: async prompt => {
      stagedPath = /saved to the file: ([^\n]+)/.exec(prompt)?.[1] ?? "";
      if (stagedPath.startsWith(h.remoteCwd + path.sep)) {
        observedText = await fs.readFile(stagedPath, "utf8");
        observedMode = (await fs.stat(stagedPath)).mode & 0o777;
      }
    } });
    const run = (h.make() as any).makeCompactionRunAgent(h.profile, h.manager, {
      model: MODEL, cwd: h.cwd, location: REMOTE, restrictionChannelId: "parent",
    });
    expect(await run(text, "large-stage")).toBe("synthetic result");
    expect(stagedPath.startsWith(h.remoteCwd + path.sep)).toBe(true);
    expect(observedText).toBe(text);
    expect(observedText?.endsWith(tail)).toBe(true);
    expect(observedMode).toBe(0o600);
    expect(h.calls.prompts[0].prompt[0].text).not.toContain(tail);
    expect(h.hub.writeAttachment).toHaveBeenCalledExactlyOnceWith(REMOTE, h.cwd, expect.any(String),
      Buffer.from(text, "utf8"), { temporary: true });
    expect(h.hub.removeTemporaryAttachment).toHaveBeenCalledExactlyOnceWith(REMOTE, stagedPath);
    expect(existsSync(stagedPath)).toBe(false);
    expect(existsSync(path.dirname(stagedPath))).toBe(false);
    expect(h.calls.prompts).toHaveLength(1);
    expect(h.localSpawn).not.toHaveBeenCalled();
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("live-session-untouched");
  });

  it.each([false, true])("removes the remote stage after helper failure, preserving its cause; cleanup ACK failure=%s", async cleanupAckFailure => {
    let stagedPath = "";
    let observedText: string | undefined;
    const text = "x".repeat(120 * 1024) + "FAILURE-TAIL";
    const h = setup(REMOTE, { failPrompt: true, inspectPrompt: async prompt => {
      stagedPath = /saved to the file: ([^\n]+)/.exec(prompt)?.[1] ?? "";
      if (stagedPath.startsWith(h.remoteCwd + path.sep)) observedText = await fs.readFile(stagedPath, "utf8");
    } });
    const run = (h.make() as any).makeCompactionRunAgent(h.profile, h.manager, {
      model: MODEL, cwd: h.cwd, location: REMOTE, restrictionChannelId: "parent",
    });
    if (cleanupAckFailure) h.hub.removeTemporaryAttachment.mockImplementationOnce(async (_location, file) => {
      await hostFiles.removeTemporaryHostAttachment(file);
      throw new Error("fixture cleanup acknowledgement lost");
    });
    await expect(run(text, "failed-stage")).rejects.toThrow("fixture compaction helper failed");
    expect(observedText?.endsWith("FAILURE-TAIL")).toBe(true);
    expect(h.hub.removeTemporaryAttachment).toHaveBeenCalledExactlyOnceWith(REMOTE, stagedPath);
    expect(existsSync(stagedPath)).toBe(false);
    expect(existsSync(path.dirname(stagedPath))).toBe(false);
    expect(h.calls.prompts).toHaveLength(1);
  });

  it("keeps a small stage inline on the selected host", async () => {
    let observed = "";
    const h = setup(REMOTE, { inspectPrompt: async prompt => { observed = prompt; } });
    const run = (h.make() as any).makeCompactionRunAgent(h.profile, h.manager, {
      model: MODEL, cwd: h.cwd, location: REMOTE, restrictionChannelId: "parent",
    });
    expect(await run("SHORT-STAGE-TAIL", "small-stage")).toBe("synthetic result");
    expect(observed).toContain("SHORT-STAGE-TAIL");
    expect(h.hub.writeAttachment).not.toHaveBeenCalled();
    expect(h.hub.removeTemporaryAttachment).not.toHaveBeenCalled();
    expect(h.calls.prompts).toHaveLength(1);
  });

  it("keeps the completed summary and reports its owned path when cleanup fails", async () => {
    const logger = { child: () => logger, info: vi.fn(), debug: vi.fn(), warn: vi.fn(),
      error: vi.fn(), trace: vi.fn(), fatal: vi.fn() };
    let stagedPath = "";
    const text = "x".repeat(120 * 1024) + "PAID-SUMMARY-TAIL";
    const h = setup(REMOTE, { logger, inspectPrompt: async prompt => {
      stagedPath = /saved to the file: ([^\n]+)/.exec(prompt)?.[1] ?? "";
    } });
    const cleanupError = new Error("fixture cleanup unavailable");
    h.hub.removeTemporaryAttachment.mockRejectedValueOnce(cleanupError);
    const run = (h.make() as any).makeCompactionRunAgent(h.profile, h.manager, {
      model: MODEL, cwd: h.cwd, location: REMOTE, restrictionChannelId: "parent",
    });
    expect(await run(text, "paid-stage")).toBe("synthetic result");
    expect(h.calls.prompts).toHaveLength(1);
    expect(existsSync(stagedPath)).toBe(true);
    expect((await fs.stat(stagedPath)).mode & 0o777).toBe(0o600);
    expect(logger.warn).toHaveBeenCalledWith({ err: cleanupError, compaction: "paid-stage", location: REMOTE,
      stagedPath }, "compaction input cleanup failed");
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ analysisHost: REMOTE,
      promptChars: text.length }), "compaction analysis stage started");
  });

  it("runs analysis and the write-back seed on the remote bridge even though local spawn would succeed", async () => {
    const h = setup();
    const orch = h.make() as any;
    const built = await orch.buildDefaultCompactionSeed({
      profile: h.profile,
      manager: h.manager,
      agentId: h.profile.id,
      location: h.location,
      cwd: h.cwd,
      sessionId: "live-session-untouched",
      restrictionChannelId: "parent",
    });
    const seeded = await orch.seedNewSession({
      profile: h.profile,
      restrictionChannelId: "parent",
      cwd: h.cwd,
      location: h.location,
      sessionId: h.record.id,
      model: MODEL,
      effort: "high",
      summary: built.seed,
    });
    expect(seeded).toBe("compaction-acp");
    expect(h.localSpawn).not.toHaveBeenCalled();
    expect(h.remoteSpawn.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(h.mux.rpc).toHaveBeenCalledWith("spawn", expect.objectContaining({
      agentId: "agy", cwd: h.cwd, model: MODEL, mcpServers: [h.remoteSeam],
    }), { agentId: "agy" });
    const forwarded = h.mux.rpc.mock.calls.map((call: any[]) => call[1]?.mcpServers).flat();
    expect(forwarded).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: "controllerOnly" })]));
    expect(h.localDelete).not.toHaveBeenCalled();
    expect(h.hub.rpc).toHaveBeenCalledWith(REMOTE, "deleteSession", expect.objectContaining({ cwd: h.cwd }), "agy");
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("live-session-untouched");
  });

  it("waits for offline analysis before falling back, without using the local provider", async () => {
    const h = setup();
    h.hub.get.mockReturnValue(undefined as any);
    const orch = h.make() as any;
    await expect(orch.seedNewSession({
      profile: h.profile,
      restrictionChannelId: "parent",
      cwd: h.cwd,
      location: h.location,
      sessionId: h.record.id,
      summary: "summary produced elsewhere",
    })).rejects.toThrow(`bridge "${REMOTE}" is not connected`);
    h.hub.isBridgeReady.mockReturnValue(false);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const building = orch.buildDefaultCompactionSeed({
      profile: h.profile,
      manager: h.manager,
      agentId: h.profile.id,
      location: h.location,
      cwd: h.cwd,
      sessionId: "live-session-untouched",
      restrictionChannelId: "parent",
    });
    await vi.waitFor(() => expect(h.hub.onBridgeReady).toHaveBeenCalledOnce());
    expect(h.remoteSpawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    const built = await building;
    expect(built.seed).toContain("hello");
    expect(h.localSpawn).not.toHaveBeenCalled();
    expect(h.remoteSpawn).not.toHaveBeenCalled();
  });

  it("keeps a local-bound compaction on the local bridge", async () => {
    const h = setup("local");
    const orch = h.make() as any;
    await orch.buildDefaultCompactionSeed({
      profile: h.profile,
      manager: h.manager,
      agentId: h.profile.id,
      location: "local",
      cwd: h.cwd,
      sessionId: "live-session-untouched",
      restrictionChannelId: "parent",
    });
    await orch.seedNewSession({
      profile: h.profile,
      restrictionChannelId: "parent",
      cwd: h.cwd,
      location: "local",
      sessionId: h.record.id,
      summary: "local seed",
    });
    expect(h.localSpawn).not.toHaveBeenCalled();
    expect(h.remoteSpawn).toHaveBeenCalled();
    expect(h.hub.rpc).toHaveBeenCalled();
  });
});
