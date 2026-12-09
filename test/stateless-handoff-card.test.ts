import { testSessionRouter, testSessionStore } from "./helpers/session-fixture.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { completionRoute } from "../packages/core/src/core/dispatch/done-reconcile.js";
import {
  dispatchDirs,
  isStatelessHandoffWorker,
  shouldInlineCardReportBack,
  type DispatchSpec,
} from "../packages/core/src/core/dispatch/types.js";
import {
  DISPATCH_CARD_WINDOW_CHARS,
  rollingLineWindow,
} from "../packages/core/src/core/rolling-line-window.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import type { Preset, SessionRecord, StructuredPanel } from "../packages/core/src/core/types.js";
import type { ChannelRef, MessageRef } from "../packages/core/src/platforms/chat-adapter.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { resolveThreadLocation } from "../packages/core/src/config.js";
import { BridgeHub } from "../packages/core/src/core/bridge-hub.js";
import { attachLocalBridge } from "./local-bridge-fixture.js";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { createTtsAttachPlugin } from "../packages/core/src/plugins/tts-attach/index.js";
import * as voiceReplies from "../packages/core/src/core/audio/voice-replies.js";

const silent = pino({ level: "silent" }) as unknown as Logger;

const record = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "discord:thread-caller",
  platform: "discord",
  channelRef: "thread-caller",
  parentRef: null,
  agentId: "claude",
  acpSessionId: "acp-1",
  repoPath: "/repo",
  configJson: "{}",
  createdUtc: "2026-01-01T00:00:00Z",
  updatedUtc: "2026-01-01T00:00:00Z",
  ...over,
});

function fakePreset(name: string): Preset {
  return {
    id: `preset-${name}`,
    name,
    description: null,
    agentId: "claude",
    model: null,
    effort: null,
    repoPath: null,
    role: null,
    disableThreadPrefix: null,
    permission: null,
    toolsAllow: null,
    toolsExclude: null,
    instructions: null,
    statusCardStyle: null,
    createdBy: "test",
    createdUtc: "2026-01-01T00:00:00Z",
    updatedUtc: "2026-01-01T00:00:00Z",
  };
}

function spyAdapter() {
  const calls = {
    sendPanel: [] as Array<{ channel: ChannelRef; panel: StructuredPanel }>,
    editPanel: [] as Array<{ ref: MessageRef; panel: StructuredPanel }>,
    sendMessage: [] as Array<{ channel: ChannelRef; text: string }>,
    editMessage: [] as Array<{ ref: MessageRef; text: string }>,
    sendFile: [] as Array<{ channel: ChannelRef; filename: string; body: string }>,
  };
  const adapter = {
    async sendPanel(channel: ChannelRef, panel: StructuredPanel): Promise<MessageRef> {
      calls.sendPanel.push({ channel, panel });
      return { channel, id: `msg-${calls.sendPanel.length}` };
    },
    async editPanel(ref: MessageRef, panel: StructuredPanel): Promise<void> {
      calls.editPanel.push({ ref, panel });
    },
    async sendMessage(channel: ChannelRef, text: string): Promise<MessageRef> {
      calls.sendMessage.push({ channel, text });
      return { channel, id: `msg-txt-${calls.sendMessage.length}` };
    },
    async editMessage(ref: MessageRef, text: string): Promise<void> {
      calls.editMessage.push({ ref, text });
    },
    async sendFile(
      channel: ChannelRef,
      file: { data: Buffer; filename: string; mimeType: string }
    ): Promise<MessageRef> {
      calls.sendFile.push({ channel, filename: file.filename, body: file.data.toString("utf8") });
      return { channel, id: `msg-file-${calls.sendFile.length}` };
    },
  };
  return { adapter, calls };
}

function makeOrch(opts: {
  dataDir: string;
  adapter: ReturnType<typeof spyAdapter>["adapter"];
  chunks?: string[];
  error?: string;
}): Orchestrator {
  const catalogProfile = { id: "claude", defaultModel: "default" } as any;
  const chunks = opts.chunks ?? ["Hello ", "world"];
  const router = testSessionRouter({
    listProfiles: () => [],
    describeConfig: (r: SessionRecord, selection: any = {}) => ({
      agent: { value: selection.agent ?? r.agentId, source: "session config" },
      model: { value: selection.model ?? "default", source: "default" },
      effort: { value: selection.effort ?? null, source: "default" },
      location: { value: selection.location ?? resolveThreadLocation((orchestrator as any).config, r.channelRef), source: "default" },
      cwd: { value: r.repoPath, source: "session config" },
    }),
    ensureSessionRecord: ({ channelRef }: { channelRef: string }) =>
      record({ id: `discord:${channelRef}`, channelRef }),
    getProfile: () => ({ id: "claude" }),
    resolveProfileForChannel: (id: string, _channel: string, location?: string) =>
      router.getProfile(id, location),
    getOrStartRuntime: async () => {
      throw new Error("live runtime must not be used; injectTurn is stubbed");
    },
    reuseMcpServers: () => [],
  });
  const store = testSessionStore({
    getByChannel: () => null,
    getPresetByName: (name: string) => fakePreset(name),
    getPresetByNameScoped: (name: string): Preset | null => store.getPresetByName(name),
    recordDelegation: () => {},
    getDelegation: () => null,
    updateDelegationStatus: () => {},
    getReportBackByCorrelation: () => null,
    tryRecordReportBack: (e: unknown) => e,
    getParkedByChannel: () => null,
  });
  const orchestrator = new Orchestrator({
    logger: silent,
    config: {
      DATA_DIR: opts.dataDir,
      REPOS_ROOT: "/repo",
      TURN_TIMEOUT_SECONDS: 60,
      DEFAULT_MODEL: "default",
      CHANNEL_PRESETS_FILE: undefined,
      SEAM_CONFIG_MUTATION_TIER_C_ENABLED: false,
      SEAM_DISPATCH_OUTPUT_STYLE: "messages",
      SEAM_DISPATCH_STATUS_PANEL: false,
      channelPresets: new Map(),
      threadPresets: new Map(),
    } as any,
    adapter: opts.adapter as any,
    modelCatalog: fixtureModelCatalog([catalogProfile]),
    router: router as any,
    store: store as any,
    renderer: {} as any,
  });
  attachLocalBridge(orchestrator, [catalogProfile], opts.dataDir);
  (orchestrator as any).injectTurn = async (
    _record: unknown,
    _prompt: unknown,
    injectOpts: { onEvent?: (event: { kind: string; text: string }) => Promise<void> | void }
  ) => {
    let text = "";
    for (const chunk of chunks) {
      text += chunk;
      await injectOpts.onEvent?.({ kind: "agent-text", text: chunk });
    }
    return {
      text,
      stopReason: "end_turn",
      ...(opts.error ? { error: opts.error } : {}),
    };
  };
  return orchestrator;
}

function presetSpec(over: Partial<DispatchSpec> = {}): DispatchSpec {
  return {
    id: "disp-stateless",
    target: "thread-caller",
    prompt: "review the diff",
    session: "isolated",
    preset: "reviewer",
    returnTo: "thread-caller",
    kind: "handoff",
    correlationId: "corr-stateless",
    createdUtc: "2026-01-01T00:00:00Z",
    ...over,
  };
}

function fakeRemoteHub(opts: {
  defaultCwd?: string;
  rpc?: (method: string, params: unknown) => Promise<unknown>;
}) {
  const rpcCalls: Array<{ method: string; params: unknown }> = [];
  let slot = 0;
  const mux = {
    spawn: () => Object.assign(new EventEmitter(), {
      slot: ++slot,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    }),
    rpc: async (method: string, params: unknown) => {
      rpcCalls.push({ method, params });
      return opts.rpc ? opts.rpc(method, params) : { ok: true };
    },
    releaseStdin: vi.fn(),
  };
  const defaultCwdForLocation = vi.fn(() => opts.defaultCwd);
  return {
    rpcCalls,
    defaultCwdForLocation,
    hub: {
      isBridgeReady: () => true,
      defaultCwdForLocation,
      markSessionBridge: vi.fn(),
      get: () => ({ mux }),
      mcpServersForBridgeSpawn: () => undefined,
    },
  };
}

function threadSpec(over: Partial<DispatchSpec> = {}): DispatchSpec {
  return {
    id: "disp-thread",
    target: "thread-worker",
    prompt: "do the thing",
    session: "live",
    returnTo: "thread-caller",
    kind: "handoff",
    correlationId: "corr-thread",
    createdUtc: "2026-01-01T00:00:00Z",
    ...over,
  };
}

function pendingSpecs(dataDir: string): DispatchSpec[] {
  const { pending } = dispatchDirs(dataDir);
  if (!fs.existsSync(pending)) return [];
  return fs
    .readdirSync(pending)
    .filter((n) => n.endsWith(".json"))
    .map((n) => JSON.parse(fs.readFileSync(path.join(pending, n), "utf8")) as DispatchSpec);
}

function reportBacks(dataDir: string): DispatchSpec[] {
  return pendingSpecs(dataDir).filter((s) => s.kind === "report_back");
}

function assertNoLiveReportBack(dataDir: string): void {
  const rbs = reportBacks(dataDir);
  if (rbs.length > 0) {
    throw new Error(
      `live report_back turn must not be enqueued for same-thread card delivery; got ${rbs
        .map((s) => `${s.id} → ${s.target}`)
        .join(", ")}`
    );
  }
}

function overCapLines(count = 40): string {
  return Array.from(
    { length: count },
    (_, i) => `L${String(i).padStart(2, "0")}-${"x".repeat(20)}`
  ).join("\n");
}

let dataDir: string;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-stateless-card-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function speechCardFixture(opts: { freshFinal?: boolean; automatic?: boolean; explicit?: boolean; lostAck?: boolean } = {}) {
  const { adapter, calls } = spyAdapter();
  const messages = new Map<string, { attachments: Map<string, { id: string; name: string }>; edit: ReturnType<typeof vi.fn> }>();
  const edits: unknown[] = [];
  const post = adapter.sendPanel.bind(adapter);
  let first = true;
  vi.spyOn(adapter, "sendPanel").mockImplementation(async (channel, panel) => {
    if (first) { first = false; if (opts.freshFinal) throw new Error("injected start-card post failure"); }
    const ref = await post(channel, panel);
    const message = { attachments: new Map([["worksheet", { id: "worksheet", name: "worksheet.pdf" }]]), edit: vi.fn() };
    message.edit.mockImplementation(async payload => {
      edits.push(payload);
      for (const file of payload.files ?? []) message.attachments.set(file.name, { id: file.name, name: file.name });
      if (opts.lostAck && edits.length === 1) throw new Error("injected lost attachment acknowledgement");
    });
    messages.set(ref.id, message);
    return ref;
  });
  const discord = Object.create(DiscordAdapter.prototype) as DiscordAdapter;
  Object.assign(discord, { fetchSendableChannel: async () => ({ messages: { fetch: async (id: string) => messages.get(id) } }) });
  const appendFile = vi.fn(discord.appendFile.bind(discord));
  Object.assign(adapter, { appendFile });
  const orch = makeOrch({ dataDir, adapter });
  const internals = orch as any;
  internals.config.SEAM_GEMINI_SPEECH_PROVIDER = "vertex";
  internals.config.threadPresets.set("thread-caller", { tts: opts.automatic ?? false, ttsVoice: "Aoede" });
  const synthesize = vi.spyOn(voiceReplies, "speakReplyToOgg").mockResolvedValue({ ok: true,
    ogg: Buffer.from("OggS-fixture"), filename: "reply.ogg", mimeType: "audio/ogg",
    voiceMessage: { durationSeconds: 1, waveform: "AA==" } });
  await orch.plugins.loadBuiltins([{ id: "tts-attach", load: async () => createTtsAttachPlugin((caller, input) => orch.prepareReplyAudio(caller, input)) }]);
  let caller: SessionRecord | undefined;
  const server = new SeamMcpServer({ logger: silent, resolveSession: token => token === "speech-fixture" ? caller : undefined,
    pluginTools: orch.plugins.mcp } as any);
  await server.start();
  const receipts: any[] = [];
  const inject = vi.fn(async (record: SessionRecord, _prompt: string, options: any) => {
    expect(options.session).toBe("isolated");
    await options.onSession("speech-acp");
    options.lifecycle.beforePrompt();
    caller = { ...record, acpSessionId: "speech-acp" };
    if (opts.explicit !== false) {
      for (let i = 0; i < 2; i++) {
        const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST",
          headers: { "content-type": "application/json", "x-seam-session": "speech-fixture" },
          body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "tts_attach", arguments: { text: "Only the spoken excerpt" } } }) });
        const rpc = await response.json() as any;
        expect(rpc.error).toBeUndefined(); expect(rpc.result.isError).not.toBe(true);
        receipts.push(rpc.result.structuredContent);
      }
    }
    return { text: "Written result, distinct from the spoken excerpt", stopReason: "end_turn" };
  });
  internals.injectTurn = inject;
  return { orch, internals, calls, messages, appendFile, edits, synthesize, inject, receipts,
    close: async () => { await server.stop(); await orch.plugins.dispose(); orch.stopSentinelWatcher(); } };
}

describe("quiet stateless handoff speech through the normal dispatch caller", () => {
  it.each([
    { freshFinal: false, automatic: false }, { freshFinal: true, automatic: false },
    { freshFinal: false, automatic: true }, { freshFinal: true, automatic: true },
  ])("delivers one clip on the actual final card with %j", async options => {
    const h = await speechCardFixture(options); const spec = presetSpec({ stream: false });
    try {
      await h.orch.dispatchInjectTurn(spec);
      expect(h.receipts).toEqual([expect.objectContaining({ prepared: true, delivered: false, turnId: spec.id }),
        expect.objectContaining({ prepared: true, delivered: false, turnId: spec.id })]);
      const audio = h.internals.store.turnAttempts.get(spec.id).replyAudio;
      expect(audio).toMatchObject({ state: "delivered", messageId: "msg-1" });
      expect(h.messages.get(audio.messageId)!.attachments.size).toBe(2);
      expect([...h.messages.get(audio.messageId)!.attachments.values()].map(file => file.name)).toEqual(["worksheet.pdf", audio.file.filename]);
      expect(h.edits).toEqual([{ attachments: [{ id: "worksheet" }], files: [{ attachment: Buffer.from("OggS-fixture"), name: audio.file.filename }] }]);
      const final = options.freshFinal ? h.calls.sendPanel.at(-1)!.panel : h.calls.editPanel.at(-1)!.panel;
      expect(final.fields.find(field => field.name === "Result")?.value).toBe("Written result, distinct from the spoken excerpt");
      await h.orch.dispatchInjectTurn(spec);
      expect(h.inject).toHaveBeenCalledOnce(); expect(h.synthesize).toHaveBeenCalledOnce(); expect(h.appendFile).toHaveBeenCalledOnce();
      expect(h.messages.size).toBe(1);
    } finally { await h.close(); }
  });

  it("replays an attachment with a lost acknowledgement on the same card without another prompt, clip or post", async () => {
    const h = await speechCardFixture({ freshFinal: true, automatic: true, lostAck: true });
    const spec = presetSpec({ stream: false });
    try {
      await h.orch.dispatchInjectTurn(spec);
      const pending = h.internals.store.turnAttempts.get(spec.id).replyAudio;
      expect(pending).toMatchObject({ state: "prepared", messageId: "msg-1" });
      await h.orch.dispatchInjectTurn(spec);
      expect(h.internals.store.turnAttempts.get(spec.id).replyAudio).toMatchObject({ state: "delivered", messageId: "msg-1" });
      expect(h.inject).toHaveBeenCalledOnce(); expect(h.synthesize).toHaveBeenCalledOnce(); expect(h.edits).toHaveLength(1);
      expect(h.messages.size).toBe(1); expect(h.messages.get("msg-1")!.attachments.size).toBe(2);
    } finally { await h.close(); }
  });

  it("keeps an ordinary quiet handoff's automatic speech unchanged", async () => {
    const h = await speechCardFixture({ explicit: false, automatic: true });
    try {
      await h.orch.dispatchInjectTurn(presetSpec({ stream: false }));
      expect(h.synthesize).toHaveBeenCalledOnce(); expect(h.appendFile).not.toHaveBeenCalled();
      expect(h.calls.sendFile).toHaveLength(1);
      expect(h.internals.store.turnAttempts.get("disp-stateless").replyAudio).toBeUndefined();
    } finally { await h.close(); }
  });
});

describe("rollingLineWindow", () => {
  it("leaves text under the cap unchanged", () => {
    expect(rollingLineWindow("hello\nworld", 750)).toBe("hello\nworld");
    expect(rollingLineWindow("hello\nworld", 11)).toBe("hello\nworld");
  });

  it("drops oldest complete lines once over cap", () => {
    const text = "aaaa\nbbbb\ncccc";
    expect(rollingLineWindow(text, 9)).toBe("bbbb\ncccc");
    expect(rollingLineWindow(text, 4)).toBe("cccc");
  });

  it("keeps a newest line that itself exceeds the cap whole (no mid-line cut)", () => {
    const newest = "n".repeat(DISPATCH_CARD_WINDOW_CHARS + 80);
    const text = `old-line-one\n${newest}`;
    expect(rollingLineWindow(text, DISPATCH_CARD_WINDOW_CHARS)).toBe(newest);
    expect(rollingLineWindow(newest, DISPATCH_CARD_WINDOW_CHARS)).toBe(newest);
  });

  it("splits only on \\n so mixed endings keep \\r on the line", () => {
    const text = "aaaa\nbbbb\r\ncccc";
    expect(rollingLineWindow(text, text.length)).toBe(text);
    expect(rollingLineWindow(text, 10)).toBe("bbbb\r\ncccc");
    expect(rollingLineWindow(text, 10)).toContain("\r");
  });
});

describe("isStatelessHandoffWorker / shouldInlineCardReportBack", () => {
  it("treats preset and agentId@location isolated handoffs as the card path", () => {
    expect(isStatelessHandoffWorker(presetSpec())).toBe(true);
    expect(
      isStatelessHandoffWorker(
        presetSpec({ preset: "claude", location: "mac", agentId: undefined })
      )
    ).toBe(true);
    expect(
      isStatelessHandoffWorker({
        target: "thread-caller",
        prompt: "x",
        session: "isolated",
        agentId: "claude",
        kind: "handoff",
        createdUtc: "2026-01-01T00:00:00Z",
        id: "d",
      })
    ).toBe(true);
  });

  it("does not treat thread-id handoffs or chain hops as the card path", () => {
    expect(isStatelessHandoffWorker(threadSpec())).toBe(false);
    expect(isStatelessHandoffWorker(presetSpec({ chainId: "chain-1", kind: "forward" }))).toBe(
      false
    );
  });

  it("inlines report-back only when returnTo equals target", () => {
    expect(shouldInlineCardReportBack(presetSpec())).toBe(true);
    expect(shouldInlineCardReportBack(presetSpec({ returnTo: "thread-other" }))).toBe(false);
    expect(shouldInlineCardReportBack(threadSpec())).toBe(false);
  });
});

describe("stateless/preset handoff embed card", () => {
  it.each([
    ["handoff", presetSpec({ kind: "handoff" })],
    ["forward", presetSpec({ kind: "forward", returnTo: undefined })],
    ["MCP steer", presetSpec({ kind: "handoff", prompt: "<seam-steer>pivot</seam-steer>" })],
    ["wake", presetSpec({ kind: "wake" })],
    ["parked prompt", presetSpec({ kind: "parked" })],
    ["chain hop", presetSpec({ kind: "handoff", chainId: "chain-308" })],
  ])("refuses the %s dispatch before its injection path can run (#308)", async (_label, spec) => {
    const { adapter } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    const refusal =
      'Refused: agent "claude" cannot run in channel "thread-caller". Rule: "claude" is allowed only in channel(s): allowed.';
    (orch as any).router.resolveProfileForChannel = () => { throw new Error(refusal); };
    const inject = (orch as any).injectTurn = vi.fn();

    await expect(orch.dispatchInjectTurn(spec)).rejects.toThrow(refusal);
    // This is intentionally before injectTurn: deleting the dispatch resolver
    // lets this exact durable source reach the provider-facing path.
    expect(inject).not.toHaveBeenCalled();
  });

  it("resolves a preset worker on the target host and plans a remote spawn", async () => {
    const { adapter } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    (orch as any).config.threadPresets.set("thread-caller", { location: "studio" });
    const lookups: Array<{ id: string; location?: string }> = [];
    (orch as any).router.getProfile = (id: string, location?: string) => {
      lookups.push({ id, location });
      return location === "studio" ? { id, displayName: id } : undefined;
    };
    const marked: Array<{ sessionId: string; location: string }> = [];
    orch.setBridgeHub({
      isBridgeReady: () => true,
      defaultCwdForLocation: () => "/Users/fixture/Projects",
      markSessionBridge: (sessionId: string, location: string) => {
        marked.push({ sessionId, location });
      },
      get: () => ({ mux: {} }),
      mcpServersForBridgeSpawn: () => undefined,
    } as any);
    let injected: any;
    (orch as any).injectTurn = async (_record: unknown, _prompt: string, opts: unknown) => {
      injected = opts;
      return { text: "remote result", stopReason: "end_turn" };
    };

    await orch.dispatchInjectTurn(presetSpec());

    expect(lookups).toContainEqual({ id: "claude", location: "studio" });
    expect(marked).toEqual([
      { sessionId: "dispatch:disp-stateless", location: "studio" },
    ]);
    expect(injected.location).toBe("studio");
    expect(typeof injected.spawnFn).toBe("function");
  });

  it("uses the executing bridge workspace for an implicit agentId@location cwd (#367)", async () => {
    const { adapter } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    // `claude@studio` is an agent address, not a stored DB preset.
    (orch as any).store.getPresetByName = () => null;
    const remote = fakeRemoteHub({ defaultCwd: "/Users/fixture/Projects" });
    orch.setBridgeHub(remote.hub as any);
    let injected: any;
    (orch as any).injectTurn = async (_record: unknown, _prompt: string, opts: unknown) => {
      injected = opts;
      return { text: "remote result", stopReason: "end_turn" };
    };

    await orch.dispatchInjectTurn(presetSpec({ preset: "claude", location: "studio" }));
    await injected.spawnFn();

    // The fixture intentionally uses mutually impossible Linux/Mac layouts.
    // Restoring the old inherited-cwd expression changes both assertions to
    // `/repo`, so this test fails on the production call site rather than a
    // helper that dispatch never invokes.
    expect(injected.cwd).toBe("/Users/fixture/Projects");
    expect(injected.cwd).not.toBe("/repo");
    expect(remote.rpcCalls).toEqual([
      expect.objectContaining({
        method: "spawn",
        params: expect.objectContaining({ cwd: "/Users/fixture/Projects" }),
      }),
    ]);
  });

  it("still sends an explicit nonexistent cwd to the host and preserves its refusal (#367)", async () => {
    const explicit = "/Users/fixture/does-not-exist";
    const refusal = `Invalid params: \`cwd\` does not exist on the machine running the agent: ${explicit}`;
    const { adapter } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    (orch as any).store.getPresetByName = () => null;
    const remote = fakeRemoteHub({
      defaultCwd: "/Users/fixture/Projects",
      rpc: async (_method, params) => {
        const cwd = (params as { cwd?: string }).cwd;
        if (cwd === explicit) throw new Error(refusal);
        return { ok: true };
      },
    });
    orch.setBridgeHub(remote.hub as any);
    (orch as any).injectTurn = async (_record: unknown, _prompt: string, opts: any) => {
      try {
        await opts.spawnFn();
        return { text: "wrong cwd accepted", stopReason: "end_turn" };
      } catch (cause) {
        return { text: "", error: (cause as Error).message, cause };
      }
    };

    await expect(orch.dispatchInjectTurn(presetSpec({
      preset: "claude",
      location: "studio",
      cwd: explicit,
    }))).rejects.toThrow(refusal);
    expect(remote.defaultCwdForLocation).not.toHaveBeenCalled();
    expect(remote.rpcCalls).toEqual([
      expect.objectContaining({
        method: "spawn",
        params: expect.objectContaining({ cwd: explicit }),
      }),
    ]);
  });

  it("uses the local bridge workspace for an implicit worker cwd", async () => {
    const { adapter } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    (orch as any).store.getPresetByName = () => null;
    let injected: any;
    (orch as any).injectTurn = async (_record: unknown, _prompt: string, opts: unknown) => {
      injected = opts;
      return { text: "local result", stopReason: "end_turn" };
    };

    await orch.dispatchInjectTurn(presetSpec({ preset: "claude", location: "local" }));

    expect(injected.cwd).toBe(dataDir);
    expect(injected.location).toBe("local");
    expect(injected.spawnFn).toEqual(expect.any(Function));
  });

  it("refuses only an implicit remote dispatch when the host reports no safe default (#367)", async () => {
    const { adapter } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    (orch as any).store.getPresetByName = () => null;
    const remote = fakeRemoteHub({});
    orch.setBridgeHub(remote.hub as any);
    const inject = (orch as any).injectTurn = vi.fn(async () => ({
      text: "",
      stopReason: "end_turn",
    }));

    await expect(orch.dispatchInjectTurn(
      presetSpec({ preset: "claude", location: "legacy-mac" })
    )).rejects.toThrow(
      'remote location "legacy-mac" has no default cwd: reported workspace root, configured workspace root, and reported HOME are all empty; specify cwd explicitly or configure the bridge workspace root'
    );
    expect(inject).not.toHaveBeenCalled();
    // An explicit cwd remains a recovery route even for an older bridge.
    await expect(orch.dispatchInjectTurn(
      presetSpec({ preset: "claude", location: "legacy-mac", cwd: "/Users/legacy" })
    )).resolves.toMatchObject({ output: "" });
    expect(inject).toHaveBeenCalledTimes(1);
  });

  it("dispatches through a configured workspace when a legacy hello reports neither root nor HOME (#403)", async () => {
    const { adapter } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    (orch as any).store.getPresetByName = () => null;
    const remote = fakeRemoteHub({});
    const hub = Object.create(BridgeHub.prototype) as any;
    hub.readyEvents = new EventEmitter();
    hub.connections = new Map([["legacy-mac", {
      host: { os: "darwin", arch: "arm64" },
      agents: new Map([["claude", { installed: true, ready: true }]]),
      mux: remote.hub.get().mux,
    }]]);
    hub.config = {
      bridgePresets: new Map([["legacy-mac", {
        id: "legacy-mac",
        tokenHash: "a".repeat(64),
        workspaceRoot: "/Users/legacy/Projects",
      }]]),
    };
    hub.markSessionBridge = vi.fn();
    hub.mcpServersForBridgeSpawn = () => undefined;
    orch.setBridgeHub(hub);
    let injected: any;
    (orch as any).injectTurn = async (_record: unknown, _prompt: string, opts: any) => {
      injected = opts;
      await opts.spawnFn();
      return { text: "remote result", stopReason: "end_turn" };
    };

    await orch.dispatchInjectTurn(presetSpec({ preset: "claude", location: "legacy-mac" }));

    expect(injected.cwd).toBe("/Users/legacy/Projects");
    expect(remote.rpcCalls).toEqual([
      expect.objectContaining({
        method: "spawn",
        params: expect.objectContaining({ cwd: "/Users/legacy/Projects" }),
      }),
    ]);
  });

  it("reads the actual workspace, configured workspace, then HOME from BridgeHub (#367)", () => {
    const subject = (host: Record<string, string>, configuredWorkspaceRoot?: string) => {
      const hub = Object.create(BridgeHub.prototype) as any;
      hub.connections = new Map([["studio", { host }]]);
      hub.config = {
        bridgePresets: new Map([["studio", {
          id: "studio",
          tokenHash: "a".repeat(64),
          ...(configuredWorkspaceRoot ? { workspaceRoot: configuredWorkspaceRoot } : {}),
        }]]),
      };
      return hub as BridgeHub;
    };

    expect(subject({
      os: "darwin",
      arch: "arm64",
      workspaceRoot: "/Users/live/Projects",
      home: "/Users/live",
    }, "/Users/stale/Projects").defaultCwdForLocation("studio"))
      .toBe("/Users/live/Projects");
    expect(subject({ os: "darwin", arch: "arm64", home: "/Users/live" },
      "/Users/configured/Projects").defaultCwdForLocation("studio"))
      .toBe("/Users/configured/Projects");
    expect(subject({ os: "darwin", arch: "arm64", home: "/Users/live" })
      .defaultCwdForLocation("studio"))
      .toBe("/Users/live");
  });

  it("posts a card (not messages) for a preset handoff", async () => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chunks: ["Hello ", "world"] });
    await orch.dispatchInjectTurn(presetSpec());
    expect(calls.sendPanel.length).toBe(1);
    expect(calls.sendPanel[0]!.channel.id).toBe("thread-caller");
    expect(calls.sendPanel[0]!.panel.title).toMatch(/^▶ handoff/);
    expect(calls.sendMessage.filter((m) => !m.text.startsWith("_▶"))).toHaveLength(0);
  });

  it("keeps a thread-id handoff on the messages path and still report-backs", async () => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chunks: ["Hello ", "world"] });
    await orch.dispatchInjectTurn(threadSpec());
    expect(calls.sendPanel.length).toBe(0);
    expect(calls.sendMessage.some((m) => m.channel.id === "thread-worker")).toBe(true);
    const rbs = reportBacks(dataDir);
    expect(rbs).toHaveLength(1);
    expect(rbs[0]!.target).toBe("thread-caller");
    expect(rbs[0]!.kind).toBe("report_back");
    expect(rbs[0]!.prompt).toContain("Hello world");
  });

  it.each(["handoff", "forward"] as const)("%s keeps worker output without delivering an opted-out or self-target report-back", async kind => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chunks: ["worker result"] });
    for (const [index, routing] of [{ reportBack: false }, { returnTo: "thread-worker" }].entries()) {
      await orch.dispatchInjectTurn(threadSpec({ id: `dispatch-${index}`, kind, ...routing }));
    }
    expect(calls.sendMessage.some(m => m.channel.id === "thread-worker" && m.text.includes("worker result"))).toBe(true);
    assertNoLiveReportBack(dataDir);
  });

  it("reportBack:false leaves the real failure in a stateful worker thread", async () => {
    const { adapter, calls } = spyAdapter();
    const cause = "provider refused the requested model";
    const orch = makeOrch({ dataDir, adapter, chunks: ["partial answer"], error: cause });
    await expect(orch.dispatchInjectTurn(threadSpec({ reportBack: false }))).rejects.toThrow(cause);
    expect(calls.sendMessage.some(m => m.channel.id === "thread-worker" && m.text.includes(cause))).toBe(true);
    assertNoLiveReportBack(dataDir);
  });

  it("streams the rolling window, not the full dump", async () => {
    const blob = overCapLines();
    expect(blob.length).toBeGreaterThan(DISPATCH_CARD_WINDOW_CHARS);
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chunks: [blob] });
    const res = await orch.dispatchInjectTurn(presetSpec());
    expect(res.output).toBe(blob);

    const live = calls.editPanel.filter((e) => !e.panel.fields.some((f) => f.name === "Result"));
    expect(live.length).toBeGreaterThan(0);
    for (const edit of live) {
      expect(edit.panel.description).toBe(
        rollingLineWindow(blob, DISPATCH_CARD_WINDOW_CHARS)
      );
      expect(edit.panel.description).not.toBe(blob);
      expect(edit.panel.description!.length).toBeLessThan(blob.length);
      expect(edit.panel.description!.endsWith("L39-xxxxxxxxxxxxxxxxxxxx")).toBe(true);
    }
  });

  it("on Done, the same message gains a Result section and does not enqueue report_back", async () => {
    const blob = overCapLines();
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chunks: [blob] });
    await orch.dispatchInjectTurn(presetSpec());

    expect(calls.sendPanel.length).toBe(1);
    const last = calls.editPanel[calls.editPanel.length - 1]!.panel;
    expect(last.title).toMatch(/^✅ handoff/);
    const resultField = last.fields.find((f) => f.name === "Result");
    expect(resultField).toBeDefined();
    expect(resultField!.value).toBe(rollingLineWindow(blob, DISPATCH_CARD_WINDOW_CHARS));
    expect(resultField!.value).not.toBe(blob);
    expect(last.fields.some((f) => f.name === "Error")).toBe(false);
    assertNoLiveReportBack(dataDir);
  });

  it("stream:false still posts one card that flips to Done with Result", async () => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chunks: ["Hello ", "world"] });
    await orch.dispatchInjectTurn(presetSpec({ stream: false }));
    expect(calls.sendPanel.length).toBe(1);
    expect(calls.sendPanel[0]!.panel.title).toMatch(/^▶ handoff/);
    expect(calls.editPanel.length).toBe(1);
    const done = calls.editPanel[0]!.panel;
    expect(done.title).toMatch(/^✅ handoff/);
    expect(done.fields.find((f) => f.name === "Result")?.value).toBe("Hello world");
    assertNoLiveReportBack(dataDir);
  });

  it("empty output: Done card says no output, still no live report-back", async () => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chunks: [] });
    await orch.dispatchInjectTurn(presetSpec());
    const last = calls.editPanel[calls.editPanel.length - 1]!.panel;
    expect(last.fields.find((f) => f.name === "Result")?.value).toBe("_(no output)_");
    assertNoLiveReportBack(dataDir);
  });

  it("errors land on the Done card (error color / Error section), not a live report-back", async () => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chunks: ["partial answer"], error: "boom" });
    await expect(orch.dispatchInjectTurn(presetSpec())).rejects.toThrow("boom");
    const last = calls.editPanel[calls.editPanel.length - 1]!.panel;
    expect(last.title).toMatch(/^❌ handoff/);
    expect(last.color).toBe(0xe74c3c);
    expect(last.fields.find((f) => f.name === "Error")?.value).toBe("boom");
    expect(last.fields.find((f) => f.name === "Result")?.value).toBe("partial answer");
    assertNoLiveReportBack(dataDir);
  });

  it("still enqueues a live report-back when returnTo is a different thread", async () => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chunks: ["Full ", "answer"] });
    await orch.dispatchInjectTurn(presetSpec({ returnTo: "thread-other" }));
    expect(calls.sendPanel[0]!.channel.id).toBe("thread-caller");
    const last = calls.editPanel[calls.editPanel.length - 1]!.panel;
    expect(last.fields.find((f) => f.name === "Result")?.value).toBe("Full answer");
    const rbs = reportBacks(dataDir);
    expect(rbs).toHaveLength(1);
    expect(rbs[0]!.target).toBe("thread-other");
    expect(rbs[0]!.kind).toBe("report_back");
    expect(rbs[0]!.prompt).toContain("Full answer");
    expect(rbs[0]!.prompt).toContain("<seam-report-back");
  });

  it("reportBack:false leaves the real failure on the worker's own card", async () => {
    const { adapter, calls } = spyAdapter();
    const cause = "provider refused the requested model";
    const orch = makeOrch({ dataDir, adapter, chunks: ["partial answer"], error: cause });
    await expect(orch.dispatchInjectTurn(presetSpec({ reportBack: false, returnTo: "thread-other" }))).rejects.toThrow(cause);
    const last = calls.editPanel.at(-1)!;
    expect(last.ref.channel.id).toBe("thread-caller");
    expect(last.panel.title).toMatch(/^❌ handoff/);
    expect(last.panel.fields.find(f => f.name === "Error")?.value).toBe(cause);
    expect(last.panel.fields.find(f => f.name === "Result")?.value).toBe("partial answer");
    assertNoLiveReportBack(dataDir);
  });
});

describe("completion replay does not invent a live report-back for the card path", () => {
  it.each([
    { reportBack: false, returnTo: "thread-caller" },
    { returnTo: "thread-worker" },
  ])("keeps no-report-back routing through admission, settlement and boot replay: %j", async routing => {
    const queueStore = new SessionStore(path.join(dataDir, "queue.db"));
    const watcher = new DispatchWatcher({ attempts: queueStore.turnAttempts, dataDir, logger: silent,
      onDispatch: async () => ({ output: "worker result", stopReason: "end_turn" }) });
    try {
      const spec = threadSpec({ ...routing });
      const dirs = dispatchDirs(dataDir);
      await mkdir(dirs.pending, { recursive: true });
      await writeFile(path.join(dirs.pending, `${spec.id}.json`), JSON.stringify(spec));
      await watcher.start();
      watcher.stop();
      const done = JSON.parse(await readFile(path.join(dirs.done, `${spec.id}.json`), "utf8"));
      expect(done).toMatchObject({ ...routing, status: "completed", output: "worker result" });
      expect(queueStore.turnAttempts.get(spec.id)?.outcome).toMatchObject(routing);
      expect(completionRoute(done, { status: "running", kind: "handoff" })).toEqual({ action: "terminalize" });
      expect(await readdir(dirs.pending)).toEqual([]);
    } finally { watcher.stop(); queueStore.close(); }
  });

  it("report-back opt-out does not suppress chain advancement", () => {
    expect(completionRoute({ reportBack: false, chainId: "chain-1", kind: "forward" }, { status: "running" }))
      .toEqual({ action: "chain", chainId: "chain-1" });
  });

  it("completionRoute terminalizes when inlinedReportBack is set, even with returnTo", () => {
    const route = completionRoute(
      {
        returnTo: "thread-caller",
        kind: "handoff",
        inlinedReportBack: true,
      },
      { status: "running", kind: "handoff" }
    );
    expect(route).toEqual({ action: "terminalize" });
  });

  it("stamps inlinedReportBack on the done-file for a same-thread preset handoff", async () => {
    const queueStore = new SessionStore(path.join(dataDir, "queue.db"));
    const watcher = new DispatchWatcher({
      attempts: queueStore.turnAttempts,
      dataDir,
      logger: silent,
      onDispatch: async () => ({ output: "card result", stopReason: "end_turn" }),
    });
    const spec = presetSpec({ id: "disp-inline" });
    const dirs = dispatchDirs(dataDir);
    await mkdir(dirs.pending, { recursive: true });
    await writeFile(path.join(dirs.pending, `${spec.id}.json`), `${JSON.stringify(spec, null, 2)}\n`);
    await watcher.start();
    watcher.stop();
    queueStore.close();
    const done = JSON.parse(await readFile(path.join(dirs.done, `${spec.id}.json`), "utf8"));
    expect(done.inlinedReportBack).toBe(true);
    expect(done.returnTo).toBe("thread-caller");
    expect(completionRoute(done, { status: "running", kind: "handoff" })).toEqual({
      action: "terminalize",
    });
    expect(await readdir(dirs.pending)).toEqual([]);
  });
});
