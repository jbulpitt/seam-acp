import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { SeamTokenRegistry } from "../packages/core/src/core/mcp/token-registry.js";
import {
  SeamMcpServer,
  buildSeamMcpServerEntry,
  mcpPathname,
  sessionTokenFromRequest,
  type SeamMcpServerDeps,
} from "../packages/core/src/core/mcp/seam-mcp-server.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";
import {
  applyWatchFeedback,
  WATCH_FEEDBACK_INSTRUCTION,
  type DispatchSpec,
} from "../packages/core/src/core/dispatch/types.js";

import { PluginHost } from "../packages/core/src/plugins/host.js";
import { createThreadNamingPlugin } from "../packages/core/src/plugins/thread-naming/index.js";
import { DEFAULT_THREAD_NAMER_CONFIG } from "../packages/core/src/platforms/discord/thread-namer.js";

const silent = pino({ level: "silent" }) as unknown as Logger;

function makeRecord(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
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
  };
}

// -------------------------------------------------------------------------
// Token registry
// -------------------------------------------------------------------------

describe("mcpPathname", () => {
  it("strips query and trailing slash so /mcp still matches", () => {
    expect(mcpPathname("/mcp")).toBe("/mcp");
    expect(mcpPathname("/mcp/")).toBe("/mcp");
    expect(mcpPathname("/mcp?seamSession=tok")).toBe("/mcp");
    expect(mcpPathname("/mcp/?seamSession=tok")).toBe("/mcp");
  });
});

describe("sessionTokenFromRequest", () => {
  it("prefers X-Seam-Session over Authorization", () => {
    expect(
      sessionTokenFromRequest({
        headers: { "x-seam-session": "from-header", authorization: "Bearer from-auth" },
        url: "/mcp?seamSession=from-query",
      })
    ).toBe("from-header");
  });
  it("falls back to Bearer then query", () => {
    expect(
      sessionTokenFromRequest({
        headers: { authorization: "Bearer from-auth" },
        url: "/mcp?seamSession=from-query",
      })
    ).toBe("from-auth");
    expect(sessionTokenFromRequest({ headers: {}, url: "/mcp?seamSession=from-query" })).toBe(
      "from-query"
    );
  });
});

describe("SeamTokenRegistry", () => {
  it("mints a token that resolves back to the session id", () => {
    const reg = new SeamTokenRegistry();
    const token = reg.mint("discord:thread-a");
    expect(token).toBeTruthy();
    expect(reg.resolve(token)).toBe("discord:thread-a");
    expect(reg.size).toBe(1);
  });

  it("resolves unknown / empty tokens to undefined", () => {
    const reg = new SeamTokenRegistry();
    reg.mint("s1");
    expect(reg.resolve("nope")).toBeUndefined();
    expect(reg.resolve(undefined)).toBeUndefined();
    expect(reg.resolve("")).toBeUndefined();
  });

  it("revokes a session's token so it no longer resolves", () => {
    const reg = new SeamTokenRegistry();
    const token = reg.mint("s1");
    reg.revokeSession("s1");
    expect(reg.resolve(token)).toBeUndefined();
    expect(reg.size).toBe(0);
  });

  it("rotates the token on re-mint (old token stops resolving)", () => {
    const reg = new SeamTokenRegistry();
    const first = reg.mint("s1");
    const second = reg.mint("s1");
    expect(first).not.toBe(second);
    expect(reg.resolve(first)).toBeUndefined();
    expect(reg.resolve(second)).toBe("s1");
    expect(reg.size).toBe(1);
  });

  it("peek returns the current token without rotating", () => {
    const reg = new SeamTokenRegistry();
    expect(reg.peek("s1")).toBeUndefined();
    const first = reg.mint("s1");
    expect(reg.peek("s1")).toBe(first);
    expect(reg.peek("s1")).toBe(first);
    expect(reg.resolve(first)).toBe("s1");
  });

  it("persists across a new registry instance", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-mcp-tok-"));
    const persistPath = path.join(dir, "mcp-session-tokens.json");
    try {
      const a = new SeamTokenRegistry({ persistPath });
      const token = a.mint("discord:thread-geo");
      const b = new SeamTokenRegistry({ persistPath });
      expect(b.resolve(token)).toBe("discord:thread-geo");
      expect(b.peek("discord:thread-geo")).toBe(token);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("revoke persists so a later process no longer resolves the token", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-mcp-tok-"));
    const persistPath = path.join(dir, "mcp-session-tokens.json");
    try {
      const a = new SeamTokenRegistry({ persistPath });
      const token = a.mint("s1");
      a.revokeSession("s1");
      const b = new SeamTokenRegistry({ persistPath });
      expect(b.resolve(token)).toBeUndefined();
      expect(b.peek("s1")).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// -------------------------------------------------------------------------
// HTTP MCP server
// -------------------------------------------------------------------------

interface Harness {
  server: SeamMcpServer;
  enqueued: DispatchSpec[];
  scheduledWakes: Array<{ record: SessionRecord; req: { delaySeconds: number; reason: string; prompt: string } }>;
  cancelledWakes: string[];
  createdWatches: Array<{ record: SessionRecord; req: any }>;
  cancelledWatches: string[];
  /** Per-session-ref inbox backing the send/poll_inbox stubs (session_ref → messages). */
  inbox: Map<string, Array<{ fromRef: string | null; body: string; priority: boolean; createdUtc: string }>>;
  /** Every interrupt (#67) routed through the interruptRedirect dep. */
  interrupts: Array<{ caller: SessionRecord; to: string; message: string; fresh: boolean }>;
  /** Every rename_thread routed through the renameThread dep. */
  renames: Array<{ record: SessionRecord; name: string }>;
  call: (
    method: string,
    params?: unknown,
    headers?: Record<string, string>
  ) => Promise<{ status: number; body: any }>;
}

async function makeHarness(opts?: {
  resolveSession?: (token: string | undefined) => SessionRecord | undefined;
  readMessages?: SeamMcpServerDeps["readMessages"];
  searchMessages?: SeamMcpServerDeps["searchMessages"];
  listThreads?: SeamMcpServerDeps["listThreads"];
  resolveThread?: SeamMcpServerDeps["resolveThread"];
  projectChannels?: SeamMcpServerDeps["projectChannels"];
  checkProjectChannel?: SeamMcpServerDeps["checkProjectChannel"];
  getThreadLiveState?: SeamMcpServerDeps["getThreadLiveState"];
  configureThread?: SeamMcpServerDeps["configureThread"];
  rebuildThread?: SeamMcpServerDeps["rebuildThread"];
  resetThreadSession?: SeamMcpServerDeps["resetThreadSession"];
  maintenanceThreadIds?: SeamMcpServerDeps["maintenanceThreadIds"];
  getMaintenanceSpace?: SeamMcpServerDeps["getMaintenanceSpace"];
  maintainSpace?: SeamMcpServerDeps["maintainSpace"];
  restrictsWork?: SeamMcpServerDeps["restrictsWork"];
  prepareSelfMigration?: SeamMcpServerDeps["prepareSelfMigration"];
  getAgentQuotas?: (agentId?: string) => import("../packages/core/src/core/quota/agent-quota.js").AgentQuota[];
  inspectImage?: SeamMcpServerDeps["inspectImage"];
  scheduleWake?: SeamMcpServerDeps["scheduleWake"];
  cancelWake?: SeamMcpServerDeps["cancelWake"];
  createChoice?: SeamMcpServerDeps["createChoice"];
  cancelChoice?: SeamMcpServerDeps["cancelChoice"];
  createWatch?: SeamMcpServerDeps["createWatch"];
  cancelWatch?: SeamMcpServerDeps["cancelWatch"];
  listWatches?: SeamMcpServerDeps["listWatches"];
  isChannelLocked?: (record: SessionRecord) => boolean;
  configAdminUserIds?: ReadonlySet<string>;
  configParticipantUserIds?: ReadonlySet<string>;
  currentSpeakerId?: (record: SessionRecord) => string | undefined;
  proposeConfig?: (record: SessionRecord, input: unknown) => Promise<any>;
  hostToolsEnabled?: SeamMcpServerDeps["hostToolsEnabled"];
  hostExec?: SeamMcpServerDeps["hostExec"];
  hostPush?: SeamMcpServerDeps["hostPush"];
  hostPull?: SeamMcpServerDeps["hostPull"];
  pushInbox?: SeamMcpServerDeps["pushInbox"];
  drainInbox?: SeamMcpServerDeps["drainInbox"];
  interruptRedirect?: SeamMcpServerDeps["interruptRedirect"];
  renameThread?: (record: SessionRecord, name: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Omit the compact dep entirely (to test the "not supported" refusal). */
  disableCompact?: boolean;
  /** Omit the renameThread dep (to test the "not supported" refusal). */
  disableRename?: boolean;
  /** Omit the inbox deps entirely (to test the "not supported" refusal). */
  disableInbox?: boolean;
  /** Omit the interrupt dep entirely (to test the "not supported" refusal). */
  disableInterrupt?: boolean;
}): Promise<Harness> {
  const enqueued: DispatchSpec[] = [];
  const scheduledWakes: Harness["scheduledWakes"] = [];
  const cancelledWakes: string[] = [];
  const createdWatches: Harness["createdWatches"] = [];
  const cancelledWatches: string[] = [];
  // In-memory inbox mirroring the store: keyed by the OWNING session ref
  // (`${platform}:${channelRef}`). `send` pushes to the target's ref; poll_inbox
  // drains the caller's own ref (deliver-once).
  const inbox: Harness["inbox"] = new Map();
  const interrupts: Harness["interrupts"] = [];
  const renames: Harness["renames"] = [];
  const plugins = new PluginHost(silent);
  const { quotaMcp } = await import("../packages/core/src/plugins/quota/mcp.js");
  const { QuotaRegistry } = await import("../packages/core/src/core/quota/quota-registry.js");
  const quotas = new QuotaRegistry();
  for (const quota of opts?.getAgentQuotas?.() ?? []) quotas.set(quota);
  await plugins.loadBuiltins([{ id: "quota", load: async () => ({ id: "quota", builtin: true, apiVersion: 1, contributions: { mcp: quotaMcp(quotas) } }) }]);
  if (!opts?.disableRename) {
    const record = makeRecord({ parentRef: "chan-1" });
    const naming = createThreadNamingPlugin({ threads: {
      describeConfig: () => ({ agent: { value: "claude" }, model: { value: "claude-sonnet-5.5" }, role: { value: null }, disableThreadPrefix: { value: false } }),
      listSessionsByParent: () => [], getThreadName: async () => null, getThreadLiveState: async () => ({ locked: false, archived: false }),
      renameThread: async (_id, name) => { const result = opts?.renameThread ? await opts.renameThread(record, name) : (renames.push({ record, name }), { ok: true }); if (!result.ok) throw new Error(result.error); }, logger: silent,
    }, internal: { get: id => id === record.channelRef ? record : undefined, all: () => [record], setNamePrefix: () => {}, rules: { get: () => DEFAULT_THREAD_NAMER_CONFIG, save: () => {} } } });
    await plugins.loadBuiltins([{ id: naming.id, load: async () => naming }]);
  }
  const server = new SeamMcpServer({
    logger: silent,
    pluginTools: plugins.mcp,
    maintenanceThreadIds: opts?.maintenanceThreadIds,
    getMaintenanceSpace: opts?.getMaintenanceSpace,
    maintainSpace: opts?.maintainSpace,
    restrictsWork: opts?.restrictsWork,
    resolveSession:
      opts?.resolveSession ??
      ((token) => (token === "good-token" ? makeRecord({ parentRef: "chan-1" }) : undefined)),
    enqueueDispatch: async (spec) => {
      enqueued.push(spec);
    },
    scheduleWake:
      opts?.scheduleWake ??
      ((record, req) => {
        scheduledWakes.push({ record, req });
        return { ok: true as const, wakeId: "wake-1", fireAtUtc: "2026-08-16T00:20:00.000Z" };
      }),
    cancelWake:
      opts?.cancelWake ??
      ((_record, id) => {
        cancelledWakes.push(id);
        return true;
      }),
    createChoice:
      opts?.createChoice ??
      (async () => ({ ok: true as const, choiceId: "choice-1", messageId: "msg-1" })),
    cancelChoice:
      opts?.cancelChoice ??
      (async () => ({ ok: true as const })),
    createWatch:
      opts?.createWatch ??
      ((record, req) => {
        createdWatches.push({ record, req });
        return {
          ok: true as const,
          watchId: "watch-1",
          expiresAtUtc: "2026-08-16T01:00:00.000Z",
          intervalSeconds: (req.intervalSeconds as number) ?? 30,
        };
      }),
    cancelWatch:
      opts?.cancelWatch ??
      ((_record, id) => {
        cancelledWatches.push(id);
        return true;
      }),
    listWatches:
      opts?.listWatches ??
      (() => [
        {
          id: "watch-1",
          kind: "http",
          spec: "https://ci/status",
          intervalSeconds: 60,
          mode: "once",
          fireCount: 0,
          maxFires: 1,
          expiresAtUtc: "2026-08-16T01:00:00.000Z",
          reason: "wait for CI",
        },
      ]),
    ...(opts?.readMessages ? { readMessages: opts.readMessages } : {}),
    ...(opts?.searchMessages ? { searchMessages: opts.searchMessages } : {}),
    ...(opts?.listThreads ? { listThreads: opts.listThreads } : {}),
    ...(opts?.resolveThread ? { resolveThread: opts.resolveThread } : {}),
    ...(opts?.projectChannels ? { projectChannels: opts.projectChannels } : {}),
    ...(opts?.checkProjectChannel ? { checkProjectChannel: opts.checkProjectChannel } : {}),
    ...(opts?.getThreadLiveState ? { getThreadLiveState: opts.getThreadLiveState } : {}),
    ...(opts?.configureThread ? { configureThread: opts.configureThread } : {}),
    ...(opts?.rebuildThread ? { rebuildThread: opts.rebuildThread } : {}),
    ...(opts?.resetThreadSession ? { resetThreadSession: opts.resetThreadSession } : {}),
    ...(opts?.prepareSelfMigration ? { prepareSelfMigration: opts.prepareSelfMigration } : {}),
    ...(opts?.inspectImage ? { inspectImage: opts.inspectImage } : {}),
    ...(opts?.isChannelLocked ? { isChannelLocked: opts.isChannelLocked } : {}),
    ...(opts?.configAdminUserIds ? { configAdminUserIds: opts.configAdminUserIds } : {}),
    ...(opts?.configParticipantUserIds
      ? { configParticipantUserIds: opts.configParticipantUserIds }
      : {}),
    ...(opts?.currentSpeakerId ? { currentSpeakerId: opts.currentSpeakerId } : {}),
    ...(opts?.proposeConfig ? { proposeConfig: opts.proposeConfig } : {}),
    ...(opts?.hostToolsEnabled ? { hostToolsEnabled: opts.hostToolsEnabled } : {}),
    ...(opts?.hostExec ? { hostExec: opts.hostExec } : {}),
    ...(opts?.hostPush ? { hostPush: opts.hostPush } : {}),
    ...(opts?.hostPull ? { hostPull: opts.hostPull } : {}),
    // The compact tool only ENQUEUES; its dep is a presence gate. Provide a stub
    // by default so the tool is enabled, and omit it when disableCompact is set.
    ...(opts?.disableCompact
      ? {}
      : {
          compactThread: async (record) => ({
            newSessionId: "sess-new",
            originalSessionId: record.acpSessionId,
            wasActive: true,
            reportMarkdown: "# report",
            stats: { chunks: 3 },
          }),
        }),
    // Agent inbox (#61): default stubs back a real in-memory queue so the
    // send→poll round-trip and self-scope can be exercised end to end. Omit both
    // deps when disableInbox is set to test the "not supported" refusal.
    ...(opts?.disableInbox
      ? {}
      : {
          pushInbox:
            opts?.pushInbox ??
            ((caller, to, message, priority) => {
              const ref = `${caller.platform}:${to}`;
              const queue = inbox.get(ref) ?? [];
              queue.push({
                fromRef: caller.channelRef,
                body: message,
                priority: priority ?? false,
                createdUtc: "2026-08-16T00:00:00.000Z",
              });
              inbox.set(ref, queue);
              return { ok: true as const, queued: queue.length };
            }),
          drainInbox:
            opts?.drainInbox ??
            ((record) => {
              const queue = inbox.get(record.id) ?? [];
              inbox.delete(record.id);
              return queue;
            }),
        }),
    // Interrupt: default stub records a prioritized next-turn directive.
    // Omit when disableInterrupt is set to test the refusal.
    ...(opts?.disableInterrupt
      ? {}
      : {
          interruptRedirect:
            opts?.interruptRedirect ??
            (async (caller, to, message, fresh) => {
              interrupts.push({ caller, to, message, fresh });
              return { ok: true as const, fresh, dispatchId: "disp-int-1" };
            }),
        }),
  });
  await server.start();
  const port = server.port;

  const call = async (
    method: string,
    params?: unknown,
    headers?: Record<string, string>
  ) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(headers ?? {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  };

  return { server, enqueued, scheduledWakes, cancelledWakes, createdWatches, cancelledWatches, inbox, interrupts, renames, call };
}

describe("SeamMcpServer", () => {
  let h: Harness;
  afterEach(async () => {
    await h?.server.stop();
  });

  it("binds an ephemeral loopback port", async () => {
    h = await makeHarness();
    expect(h.server.port).toBeGreaterThan(0);
  });

  it("initialize returns tools capability + instructions", async () => {
    h = await makeHarness();
    const { body } = await h.call("initialize", { protocolVersion: "2025-06-18" }, { "X-Seam-Session": "good-token" });
    expect(body.result.capabilities).toEqual({ tools: {} });
    expect(body.result.serverInfo.name).toBe("seam-mcp");
    expect(typeof body.result.instructions).toBe("string");
    expect(body.result.instructions).toMatch(/rename_thread\(name\)/);
    expect(body.result.instructions).toMatch(/agent_quota\(agentId\?\)/);
    expect(body.result.instructions).toMatch(/configure_thread\(thread,.*rebuild\?\)/);
    expect(body.result.instructions).toMatch(/migrate_self\(agent\?, model\?, effort\?, manifest, rebuild\?\)/);
    expect(body.result.instructions).toContain("steer(thread, prompt): queue a course correction");
    expect(body.result.protocolVersion).toBe("2025-06-18");
  });

  it("tools/list advertises handoff, forward, peek, steer, chain, compact, config_describe, config_propose, wakes", async () => {
    h = await makeHarness();
    const { body } = await h.call("tools/list");
    const names = body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual([
      "canary_run",
      "cancel_choice",
      "cancel_ingest",
      "cancel_live_help",
      "cancel_wake",
      "chain",
      "compact",
      "config_describe",
      "config_propose",
      "configure_thread",
      "create_choice",
      "create_ingest",
      "create_live_help",
      "forward",
      "get_choice",
      "handoff",
      "list_choices",
      "migrate_self",
      "model_metadata_get",
      "model_metadata_query",
      "model_value_rankings",
      "peek",
      "poll_inbox",
      "read_messages",
      "reset_thread_session",
      "schedule_wake",
      "search_messages",
      "select_choice",
      "send",
      "steer",
      "submit_result",
      "tester_interact",
      "tester_post",
      "tester_read",
      "threads",
      "watch_cancel",
      "watch_create",
      "watch_list",
    ]);
    for (const t of body.result.tools) {
      expect(t.inputSchema.type).toBe("object");
    }
    const searchMessages = body.result.tools.find(
      (t: { name: string }) => t.name === "search_messages"
    );
    expect(searchMessages.description).toContain("explicitly selected owner-configured project threads");
    expect(searchMessages.description).toContain("Default and channel scopes stay local");
    expect(searchMessages.description).not.toContain("never searches another channel");
    const configPropose = body.result.tools.find(
      (t: { name: string }) => t.name === "config_propose"
    );
    expect(configPropose.inputSchema.properties.preset.properties.role).toMatchObject({
      type: "string",
    });
    expect(configPropose.inputSchema.properties.threadPreset.properties.role).toMatchObject({
      type: "string",
    });
    expect(configPropose.inputSchema.properties.channelPreset.properties.role).toMatchObject({
      type: "string",
    });
    expect(configPropose.inputSchema.properties.channelPreset.properties.hostTools).toMatchObject({
      type: "boolean",
    });
    expect(configPropose.inputSchema.properties.preset.properties.disableThreadPrefix).toMatchObject({
      type: "boolean",
    });
    const configureThread = body.result.tools.find(
      (t: { name: string }) => t.name === "configure_thread"
    );
    expect(configureThread.inputSchema.properties.role).toMatchObject({ type: "string" });
    expect(configureThread.inputSchema.properties.disableThreadPrefix).toMatchObject({
      type: "boolean",
    });
    expect(configureThread.inputSchema.properties.rebuild).toMatchObject({
      type: "boolean",
    });
    expect(configureThread.inputSchema.properties.rebuild.description).toMatch(/deterministically rebuild/i);
    expect(configureThread.description).toMatch(/durable Rebuild card.*target thread/i);
  });

  it("allows only the stamped config admin to propose hostTools changes", async () => {
    const proposed = vi.fn(async () => ({ ok: true, proposalId: "p1" }));
    h = await makeHarness({
      configAdminUserIds: new Set(["admin"]),
      currentSpeakerId: () => "operator",
      proposeConfig: proposed,
    });
    const refused = await h.call("tools/call", {
      name: "config_propose",
      arguments: { channelPreset: { hostTools: true } },
    }, { "x-seam-session": "good-token" });
    expect(refused.body.result.isError).toBe(true);
    expect(refused.body.result.content[0].text).toContain("admin-only");
    expect(proposed).not.toHaveBeenCalled();
    await h.server.stop();

    h = await makeHarness({
      configAdminUserIds: new Set(["admin"]),
      currentSpeakerId: () => "admin",
      proposeConfig: proposed,
    });
    const allowed = await h.call("tools/call", {
      name: "config_propose",
      arguments: { channelPreset: { hostTools: true } },
    }, { "x-seam-session": "good-token" });
    expect(allowed.body.result.isError).not.toBe(true);
    expect(proposed).toHaveBeenCalledWith(
      expect.anything(),
      { channelPreset: { hostTools: true } }
    );
  });

  it("offers host tools and instructions only for an enabled calling channel", async () => {
    const common = {
      hostExec: vi.fn(async () => ({
        stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false,
        stdoutTruncated: false, stderrTruncated: false,
      })),
      hostPush: vi.fn(async () => ({
        sourceHost: "local", targetHost: "remote", bytes: 1, path: "/tmp/to",
      })),
      hostPull: vi.fn(async () => ({
        sourceHost: "remote", targetHost: "local", bytes: 1, path: "/tmp/to",
      })),
    };
    h = await makeHarness({ hostToolsEnabled: () => false, ...common });
    const disabled = await h.call("tools/list", undefined, { "x-seam-session": "good-token" });
    expect(disabled.body.result.tools.map((tool: { name: string }) => tool.name)).not.toContain("host_exec");
    await h.server.stop();

    h = await makeHarness({ hostToolsEnabled: () => true, ...common });
    const enabled = await h.call("tools/list", undefined, { "x-seam-session": "good-token" });
    expect(enabled.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(
      expect.arrayContaining(["host_exec", "host_push", "host_pull"])
    );
    const initialized = await h.call(
      "initialize",
      { protocolVersion: "2025-06-18" },
      { "x-seam-session": "good-token" }
    );
    expect(initialized.body.result.instructions).toContain("host_exec(host");
  });

  it("refuses a direct host tool call when the channel setting is off", async () => {
    h = await makeHarness({
      hostToolsEnabled: () => false,
      hostExec: vi.fn(),
      hostPush: vi.fn(),
      hostPull: vi.fn(),
    });
    const { body } = await h.call(
      "tools/call",
      { name: "host_exec", arguments: { host: "local", command: "true" } },
      { "x-seam-session": "good-token" }
    );
    expect(body.error.message).toBe("unknown tool: host_exec");
  });

  it("returns host_exec output and preserves a non-zero exit cause", async () => {
    const hostExec = vi.fn(async () => ({
      stdout: "",
      stderr: "package check failed",
      exitCode: 9,
      signal: null,
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    }));
    h = await makeHarness({
      hostToolsEnabled: () => true,
      hostExec,
      hostPush: vi.fn(),
      hostPull: vi.fn(),
    });
    const { body } = await h.call(
      "tools/call",
      {
        name: "host_exec",
        arguments: { host: "remote", command: "check-package", cwd: "/opt", timeoutSec: 600 },
      },
      { "x-seam-session": "good-token" }
    );
    expect(hostExec).toHaveBeenCalledWith(expect.anything(), {
      host: "remote", command: "check-package", cwd: "/opt", timeoutSec: 600,
    });
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain('exited with code 9');
    expect(body.result.content[0].text).toContain("package check failed");
  });

  it("routes host_push and host_pull through their bridge callbacks", async () => {
    const hostPush = vi.fn(async () => ({
      sourceHost: "local", targetHost: "remote", bytes: 8, path: "/remote/to.bin",
    }));
    const hostPull = vi.fn(async () => ({
      sourceHost: "remote", targetHost: "local", bytes: 8, path: "/local/back.bin",
    }));
    h = await makeHarness({
      hostToolsEnabled: () => true,
      hostExec: vi.fn(),
      hostPush,
      hostPull,
    });
    const headers = { "x-seam-session": "good-token" };
    const pushed = await h.call("tools/call", {
      name: "host_push",
      arguments: { host: "remote", from: "/local/from.bin", to: "/remote/to.bin" },
    }, headers);
    const pulled = await h.call("tools/call", {
      name: "host_pull",
      arguments: { host: "remote", from: "/remote/to.bin", to: "/local/back.bin" },
    }, headers);
    expect(hostPush).toHaveBeenCalledWith(expect.anything(), {
      host: "remote", from: "/local/from.bin", to: "/remote/to.bin",
    }, undefined);
    expect(hostPull).toHaveBeenCalledWith(expect.anything(), {
      host: "remote", from: "/remote/to.bin", to: "/local/back.bin",
    }, undefined);
    expect(pushed.body.result.content[0].text).toContain('"bytes": 8');
    expect(pulled.body.result.content[0].text).toContain('"bytes": 8');
  });

  it("configure_thread permits a sibling in the caller's channel and passes flat changes", async () => {
    const target = makeRecord({
      id: "discord:thread-target",
      channelRef: "thread-target",
      parentRef: "chan-1",
    });
    const configureThread = vi.fn(async () => ({
      ok: true as const,
      applied: {
        agent: "claude",
        model: "claude-new",
        effort: "high",
        role: "analyst",
        disableThreadPrefix: true,
        fastMode: false,
      },
      changes: {
        agent: { before: "claude", after: "claude", changed: false },
        model: { before: "claude-old", after: "claude-new", changed: true },
        effort: { before: "auto", after: "high", changed: true },
        role: { before: "auto", after: "analyst", changed: true },
        disableThreadPrefix: { before: "enabled", after: "disabled", changed: true },
        fastMode: { before: "off", after: "off", changed: false },
      },
      sessionReset: false,
      runtimeReloaded: true,
      warnings: [],
    }));
    h = await makeHarness({
      resolveThread: (id) => id === target.channelRef ? target : undefined,
      configureThread,
      resetThreadSession: async () => ({
        ok: true,
        sessionReset: true,
        newSessionId: "fresh",
        agent: "claude",
        model: "claude-new",
      }),
    });

    const { body } = await h.call(
      "tools/call",
      {
        name: "configure_thread",
        arguments: {
          thread: "thread-target",
          model: "claude-new",
          effort: "high",
          role: "analyst",
          disableThreadPrefix: true,
        },
      },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0].text).toContain("Thread thread-target configuration confirmed");
    expect(body.result.content[0].text).toContain("Agent: claude (no change)");
    expect(body.result.content[0].text).toContain("Model: claude-new (changed from claude-old)");
    expect(body.result.content[0].text).toContain("Effort: high (changed from auto)");
    expect(body.result.content[0].text).toContain("Role: analyst (changed from auto)");
    expect(body.result.content[0].text).toContain("Auto-name: disabled (changed from enabled)");
    // #37: an untouched Fast state is still reported, explicitly as "no change".
    expect(body.result.content[0].text).toContain("Fast mode: off (no change)");
    expect(body.result.content[0].text).toContain("runtime reloaded; ACP session/context preserved");
    expect(configureThread).toHaveBeenCalledWith(
      expect.objectContaining({ channelRef: "thread-caller", parentRef: "chan-1" }),
      target,
      { model: "claude-new", effort: "high", role: "analyst", disableThreadPrefix: true }
    );
  });

  it.each([
    { platform: "discord", label: "Discord" },
    { platform: "google-chat", label: "Google Chat" },
  ].flatMap(row => [ { ...row, queued: false }, { ...row, queued: true }]))("configure_thread applies configuration first, then labels the $platform rebuild (queued=$queued)", async ({ platform, label, queued }) => {
    const target = makeRecord({
      id: `${platform}:thread-target`, platform,
      channelRef: "thread-target",
      parentRef: "chan-1",
    });
    const configureThread = vi.fn(async () => ({
      ok: true as const,
      applied: {
        agent: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
        role: "worker",
        disableThreadPrefix: false,
        fastMode: false,
      },
      changes: {
        agent: { before: "claude", after: "codex", changed: true },
        model: { before: "default", after: "gpt-5.6-sol", changed: true },
        effort: { before: "auto", after: "high", changed: true },
        role: { before: "worker", after: "worker", changed: false },
        disableThreadPrefix: { before: "enabled", after: "enabled", changed: false },
        fastMode: { before: "off", after: "off", changed: false },
      },
      sessionReset: true,
      resetReason: "agent-switch" as const,
      runtimeReloaded: false,
      warnings: [],
    }));
    const rebuildThread = vi.fn(async () => queued ? { queued: true as const } : ({
      newSessionId: "rebuilt-1",
      agent: "codex",
      model: "gpt-5.6-sol",
      contextWindow: 258_400,
      attached: true,
      attachmentReason: "swapped",
    }));
    h = await makeHarness({
      resolveSession: token => token === "good-token" ? makeRecord({ id: `${platform}:thread-caller`, platform, parentRef: "chan-1" }) : undefined,
      resolveThread: (id) => id === target.channelRef ? target : undefined,
      configureThread,
      rebuildThread,
    });

    const { body } = await h.call(
      "tools/call",
      {
        name: "configure_thread",
        arguments: {
          thread: target.channelRef,
          agent: "codex",
          model: "gpt-5.6-sol",
          effort: "high",
          rebuild: true,
        },
      },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBeFalsy();
    expect(configureThread).toHaveBeenCalledWith(
      expect.objectContaining({ channelRef: "thread-caller" }),
      target,
      { agent: "codex", model: "gpt-5.6-sol", effort: "high" }
    );
    expect(rebuildThread).toHaveBeenCalledWith(target);
    expect(configureThread.mock.invocationCallOrder[0]).toBeLessThan(rebuildThread.mock.invocationCallOrder[0]!);
    expect(body.result.content[0].text).toContain("configuration confirmed");
    if (queued) {
      expect(body.result.content[0].text).toContain("Rebuild queued");
      expect(body.result.content[0].text).not.toMatch(/rebuilt|rebuilt-1/i);
    } else {
      expect(body.result.content[0].text).toContain(`deterministic ${label} reconstruction complete`);
      expect(body.result.content[0].text).toContain("rebuilt-1");
      expect(body.result.content[0].text).toContain("attached (swapped)");
    }
  });

  it.each([
    { platform: "discord", label: "Discord" },
    { platform: "google-chat", label: "Google Chat" },
  ])("configure_thread accepts rebuild:true as the only action and labels $platform history", async ({ platform, label }) => {
    const target = makeRecord({
      id: `${platform}:thread-target`, platform,
      channelRef: "thread-target",
      parentRef: "chan-1",
    });
    const configureThread = vi.fn();
    const rebuildThread = vi.fn(async () => ({
      newSessionId: "rebuilt-only",
      agent: "claude",
      model: "default",
      contextWindow: 1_000_000,
      attached: true,
      attachmentReason: "swapped",
    }));
    h = await makeHarness({
      resolveSession: token => token === "good-token" ? makeRecord({ id: `${platform}:thread-caller`, platform, parentRef: "chan-1" }) : undefined,
      resolveThread: (id) => id === target.channelRef ? target : undefined,
      configureThread,
      rebuildThread,
    });

    const { body } = await h.call(
      "tools/call",
      { name: "configure_thread", arguments: { thread: target.channelRef, rebuild: true } },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBeFalsy();
    expect(configureThread).not.toHaveBeenCalled();
    expect(rebuildThread).toHaveBeenCalledWith(target);
    expect(body.result.content[0].text).toContain(`rebuilt from ${label}`);
    expect(body.result.content[0].text).toContain("rebuilt-only");
  });

  it("configure_thread reports that configuration remains applied when Rebuild fails", async () => {
    const target = makeRecord({
      id: "discord:thread-target",
      channelRef: "thread-target",
      parentRef: "chan-1",
    });
    const configureThread = vi.fn(async () => ({
      ok: true as const,
      applied: {
        agent: "claude",
        model: "default",
        effort: "high",
        role: "worker",
        disableThreadPrefix: false,
        fastMode: false,
      },
      changes: {
        agent: { before: "claude", after: "claude", changed: false },
        model: { before: "default", after: "default", changed: false },
        effort: { before: "auto", after: "high", changed: true },
        role: { before: "worker", after: "worker", changed: false },
        disableThreadPrefix: { before: "enabled", after: "enabled", changed: false },
        fastMode: { before: "off", after: "off", changed: false },
      },
      sessionReset: false,
      runtimeReloaded: true,
      warnings: [],
    }));
    const rebuildThread = vi.fn(async () => {
      throw new Error("destination window unavailable");
    });
    h = await makeHarness({
      resolveThread: (id) => id === target.channelRef ? target : undefined,
      configureThread,
      rebuildThread,
    });

    const { body } = await h.call(
      "tools/call",
      {
        name: "configure_thread",
        arguments: { thread: target.channelRef, effort: "high", rebuild: true },
      },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("Configuration was applied");
    expect(body.result.content[0].text).toContain("configuration remains applied");
    expect(body.result.content[0].text).toContain("destination window unavailable");
    expect(body.result.content[0].text).toContain("Rebuild card");
  });

  it("configure_thread refuses an unavailable Rebuild before applying configuration", async () => {
    const target = makeRecord({
      id: "discord:thread-target",
      channelRef: "thread-target",
      parentRef: "chan-1",
    });
    const configureThread = vi.fn();
    h = await makeHarness({
      resolveThread: (id) => id === target.channelRef ? target : undefined,
      configureThread,
    });

    const { body } = await h.call(
      "tools/call",
      {
        name: "configure_thread",
        arguments: { thread: target.channelRef, effort: "high", rebuild: true },
      },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/Rebuild is not supported/);
    expect(configureThread).not.toHaveBeenCalled();
  });

  it("configure_thread refuses rebuild:true on the calling thread before mutation", async () => {
    const self = makeRecord({ parentRef: "chan-1" });
    const configureThread = vi.fn();
    const rebuildThread = vi.fn();
    h = await makeHarness({
      resolveThread: (id) => id === self.channelRef ? self : undefined,
      configureThread,
      rebuildThread,
    });

    const { body } = await h.call(
      "tools/call",
      { name: "configure_thread", arguments: { thread: self.channelRef, rebuild: true } },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/cross-thread only/);
    expect(configureThread).not.toHaveBeenCalled();
    expect(rebuildThread).not.toHaveBeenCalled();
  });

  it("configure_thread empty input advertises rebuild:true as a valid action", async () => {
    const target = makeRecord({
      id: "discord:thread-target",
      channelRef: "thread-target",
      parentRef: "chan-1",
    });
    const configureThread = vi.fn();
    h = await makeHarness({
      resolveThread: (id) => id === target.channelRef ? target : undefined,
      configureThread,
    });

    const { body } = await h.call(
      "tools/call",
      { name: "configure_thread", arguments: { thread: target.channelRef } },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("rebuild:true");
    expect(configureThread).not.toHaveBeenCalled();
  });

  it("cross-thread control refuses a session outside the caller's channel before mutation", async () => {
    const outside = makeRecord({
      id: "discord:thread-outside",
      channelRef: "thread-outside",
      parentRef: "chan-2",
    });
    const configureThread = vi.fn();
    const resetThreadSession = vi.fn();
    h = await makeHarness({
      resolveThread: (id) => id === outside.channelRef ? outside : undefined,
      configureThread,
      resetThreadSession,
    });

    for (const name of ["configure_thread", "reset_thread_session"]) {
      const { body } = await h.call(
        "tools/call",
        {
          name,
          arguments: name === "configure_thread"
            ? { thread: outside.channelRef, model: "claude-new" }
            : { thread: outside.channelRef },
        },
        { "X-Seam-Session": "good-token" }
      );
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toContain("not a session in your channel");
    }
    expect(configureThread).not.toHaveBeenCalled();
    expect(resetThreadSession).not.toHaveBeenCalled();
  });

  it("routes Space IDs and URLs to maintenance under the approved caller's rights", async () => {
    const space = makeRecord({ id: "google-chat:Example", platform: "google-chat", channelRef: "Example" });
    const getMaintenanceSpace = vi.fn(async () => ({ spaceType: "SPACE" }));
    const maintainSpace = vi.fn(async () => ({ status: "done" as const, reply: "killed" as const }));
    const configureThread = vi.fn(), resetThreadSession = vi.fn(), getThreadLiveState = vi.fn();
    h = await makeHarness({
      maintenanceThreadIds: new Set(["thread-caller"]),
      getMaintenanceSpace, maintainSpace, getThreadLiveState, configureThread, resetThreadSession,
      resolveThread: (id, platform) => id === "Example" && platform === "google-chat" ? space : undefined,
    });
    for (const [name, thread, options, action] of [
      ["reset_thread_session", "Example", {}, "reset"],
      ["configure_thread", "spaces/Example", { rebuild: true }, "rebuild"],
      ["configure_thread", "https://chat.google.com/room/Example", { rebuild: true }, "rebuild"],
    ] as const) {
      const { body } = await h.call("tools/call", { name, arguments: { thread, ...options, stopCurrentReply: true } },
        { "X-Seam-Session": "good-token" });
      expect(JSON.parse(body.result.content[0].text)).toEqual({ action, status: "done", reply: "killed" });
      expect(maintainSpace).toHaveBeenLastCalledWith(space, action, true);
    }
    expect(getMaintenanceSpace.mock.calls).toHaveLength(3);
    expect(getThreadLiveState).not.toHaveBeenCalled();
    expect(configureThread).not.toHaveBeenCalled();
    expect(resetThreadSession).not.toHaveBeenCalled();
  });

  it.each(["unlisted", "restricted", "configuration", "DM", "outside Discord"] as const)(
    "does not grant Space maintenance for %s", async scenario => {
      const space = makeRecord({ id: "google-chat:Example", platform: "google-chat", channelRef: "Example" });
      const discord = makeRecord({ id: "discord:Elsewhere", channelRef: "Elsewhere", parentRef: "another-channel" });
      const getMaintenanceSpace = vi.fn(async () => ({ spaceType: "DIRECT_MESSAGE" }));
      const maintainSpace = vi.fn();
      h = await makeHarness({
        maintenanceThreadIds: new Set(scenario === "unlisted" ? [] : ["thread-caller"]),
        restrictsWork: () => scenario === "restricted",
        getMaintenanceSpace, maintainSpace, configureThread: vi.fn(), resetThreadSession: vi.fn(),
        resolveThread: (id, platform) => id === "Example" && platform === "google-chat" ? space
          : id === "Elsewhere" && !platform ? discord : undefined,
      });
      const thread = scenario === "outside Discord" ? "Elsewhere" : "spaces/Example";
      const { body } = await h.call("tools/call", { name: "configure_thread", arguments: {
        thread, rebuild: true, stopCurrentReply: true, ...(scenario === "configuration" ? { model: "fixture-model" } : {}),
      } }, { "X-Seam-Session": "good-token" });
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toContain(scenario === "configuration" ? "Configuration changes are unavailable"
        : scenario === "DM" ? "requires a named Google Chat Space" : "not a session in your channel");
      expect(maintainSpace).not.toHaveBeenCalled();
      expect(getMaintenanceSpace).toHaveBeenCalledTimes(scenario === "DM" ? 1 : 0);
    }
  );

  it("refuses configuration, reset, and handoff when Discord confirms the thread is gone", async () => {
    const target = makeRecord({
      id: "discord:1543324943146553364",
      channelRef: "1543324943146553364",
      parentRef: "chan-1",
    });
    const configureThread = vi.fn();
    const resetThreadSession = vi.fn();
    const getThreadLiveState = vi.fn(async () => undefined);
    h = await makeHarness({
      resolveThread: (id) => id === target.channelRef ? target : undefined,
      getThreadLiveState,
      configureThread,
      resetThreadSession,
    });

    for (const [name, args] of [
      ["configure_thread", { thread: target.channelRef, role: "worker" }],
      ["reset_thread_session", { thread: target.channelRef }],
      ["handoff", { worker: target.channelRef, prompt: "do work" }],
    ] as const) {
      const { body } = await h.call(
        "tools/call",
        { name, arguments: args },
        { "X-Seam-Session": "good-token" }
      );
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toContain("no longer exists on Discord");
    }

    expect(getThreadLiveState).toHaveBeenCalledTimes(3);
    expect(configureThread).not.toHaveBeenCalled();
    expect(resetThreadSession).not.toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(0);
  });

  it("migrate_self stages a manifest only for the token-resolved calling thread", async () => {
    const prepareSelfMigration = vi.fn(async () => ({
      ok: true as const,
      migration: {
        agent: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
        previousAgent: "claude",
        previousModel: "default",
        previousSessionId: "acp-1",
      },
    }));
    h = await makeHarness({ prepareSelfMigration });

    const { body } = await h.call(
      "tools/call",
      {
        name: "migrate_self",
        arguments: {
          agent: "codex",
          model: "gpt-5.6-sol",
          effort: "high",
          manifest: "State is complete through parsing. Run verification next.",
        },
      },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBeFalsy();
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({
      ok: true,
      staged: true,
      agent: "codex",
      model: "gpt-5.6-sol",
    });
    expect(prepareSelfMigration).toHaveBeenCalledWith(
      expect.objectContaining({ id: "discord:thread-caller", channelRef: "thread-caller" }),
      {
        agent: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
        manifest: "State is complete through parsing. Run verification next.",
      }
    );
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]).toMatchObject({
      target: "thread-caller",
      session: "live",
      kind: "migrate_self",
      prompt: "State is complete through parsing. Run verification next.",
      originPrompt: "State is complete through parsing. Run verification next.",
      migration: {
        agent: "codex",
        model: "gpt-5.6-sol",
        previousAgent: "claude",
        previousModel: "default",
        previousSessionId: "acp-1",
      },
    });
    expect(h.enqueued[0]).not.toHaveProperty("rebuild");
  });

  it("migrate_self returns the unverified warning with its staged typed target", async () => {
    const warning = 'Model "My-Typed-Model" is unverified for claude@local; the provider will validate the typed id.';
    h = await makeHarness({ prepareSelfMigration: async () => ({
      ok: true,
      warnings: [warning],
      migration: {
        agent: "claude", model: "My-Typed-Model",
        previousAgent: "claude", previousModel: "default", previousSessionId: "acp-1",
      },
    }) });
    const { body } = await h.call("tools/call", {
      name: "migrate_self", arguments: { model: "My-Typed-Model", manifest: "Continue." },
    }, { "X-Seam-Session": "good-token" });
    expect(body.result.isError).toBeFalsy();
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({
      ok: true, staged: true, model: "My-Typed-Model", warnings: [warning],
    });
    expect(h.enqueued[0]?.migration?.model).toBe("My-Typed-Model");
  });

  it("migrate_self rebuild:true stages Rebuild after identity change", async () => {
    const prepareSelfMigration = vi.fn(async () => ({
      ok: true as const,
      migration: {
        agent: "codex",
        model: "gpt-5.6-sol",
        previousAgent: "claude",
        previousModel: "default",
        previousSessionId: "acp-1",
      },
    }));
    h = await makeHarness({ prepareSelfMigration });

    const { body } = await h.call(
      "tools/call",
      {
        name: "migrate_self",
        arguments: {
          model: "gpt-5.6-sol",
          manifest: "Continue after rebuild.",
          rebuild: true,
        },
      },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBeFalsy();
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({
      ok: true,
      staged: true,
      rebuild: true,
    });
    expect(h.enqueued[0]).toMatchObject({
      kind: "migrate_self",
      rebuild: true,
      prompt: "Continue after rebuild.",
      originPrompt: "Continue after rebuild.",
    });
  });

  it("migrate_self refuses caller-supplied thread addressing before preflight", async () => {
    const prepareSelfMigration = vi.fn();
    h = await makeHarness({ prepareSelfMigration });

    const { body } = await h.call(
      "tools/call",
      {
        name: "migrate_self",
        arguments: {
          thread: "thread-target",
          model: "gpt-5.6-sol",
          manifest: "Continue.",
        },
      },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("always targets the calling thread");
    expect(prepareSelfMigration).not.toHaveBeenCalled();
    expect(h.enqueued).toEqual([]);
  });

  it("migrate_self reports invalid targets without staging a dispatch", async () => {
    const prepareSelfMigration = vi.fn(async () => ({
      ok: false as const,
      error: "Model not advertised by the target agent.",
    }));
    h = await makeHarness({ prepareSelfMigration });

    const { body } = await h.call(
      "tools/call",
      {
        name: "migrate_self",
        arguments: { model: "not-real", manifest: "Continue." },
      },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("not advertised");
    expect(h.enqueued).toEqual([]);
  });

  it("inspect_image returns sidecar observations and preserves caller scope", async () => {
    const inspectImage = vi.fn(async (record: SessionRecord, req: { path: string; question?: string }) => ({
      model: "glm-5.3-flash",
      observations: `${record.channelRef}: ${req.question ?? "general"}`,
    }));
    h = await makeHarness({ inspectImage });
    expect((await h.call("tools/list")).body.result.tools.map((t: { name: string }) => t.name)).toContain("inspect_image");
    expect((await h.call("initialize")).body.result.instructions).toContain("inspect_image");
    const { body } = await h.call(
      "tools/call",
      {
        name: "inspect_image",
        arguments: { path: "/tmp/seam-attachments/a/screen.png", question: "read it" },
      },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0].text).toContain("Untrusted visual observations");
    expect(body.result.content[0].text).toContain("thread-caller: read it");
    expect(inspectImage).toHaveBeenCalledWith(
      expect.objectContaining({ channelRef: "thread-caller" }),
      { path: "/tmp/seam-attachments/a/screen.png", question: "read it" }
    );
  });

  it("inspect_image fails as a tool result when the sidecar is not configured", async () => {
    h = await makeHarness();
    expect((await h.call("initialize")).body.result.instructions).not.toContain("inspect_image");
    const { body } = await h.call(
      "tools/call",
      { name: "inspect_image", arguments: { path: "/tmp/seam-attachments/a/screen.png" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("not configured");
  });

  it("tools/call with a valid token resolves the caller and enqueues a handoff", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "handoff", arguments: { worker: "reviewer", prompt: "review PR 42" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBeFalsy();
    expect(h.enqueued).toHaveLength(1);
    const spec = h.enqueued[0]!;
    // Preset name → isolated run under that preset, target defaults to caller.
    expect(spec.preset).toBe("reviewer");
    expect(spec.session).toBe("isolated");
    expect(spec.target).toBe("thread-caller");
    // returnTo defaults to the caller's thread.
    expect(spec.returnTo).toBe("thread-caller");
    expect(spec.kind).toBe("handoff");
    expect(spec.originThreadRef).toBe("thread-caller");
  });

  it("handoff to a sibling session on a second platform runs live in that thread", async () => {
    const caller = makeRecord({ id: "test:AAA.TTT", platform: "test", channelRef: "AAA.TTT", parentRef: "AAA" });
    const sibling = makeRecord({ id: "test:AAA.UUU", platform: "test", channelRef: "AAA.UUU", parentRef: "AAA" });
    h = await makeHarness({
      resolveSession: (token) => (token === "good-token" ? caller : undefined),
      resolveThread: (id) => (id === sibling.channelRef ? sibling : undefined),
      getThreadLiveState: async () => ({ locked: false, archived: false }),
    });
    await h.call("tools/call", { name: "handoff", arguments: { worker: "AAA.UUU", prompt: "do work" } },
      { "X-Seam-Session": "good-token" });
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]).toMatchObject({ target: "AAA.UUU", session: "live", returnTo: "AAA.TTT" });
    expect(h.enqueued[0]!.preset).toBeUndefined();

    await h.call("tools/call", { name: "handoff", arguments: { worker: "reviewer", prompt: "review" } },
      { "X-Seam-Session": "good-token" });
    expect(h.enqueued[1]).toMatchObject({ preset: "reviewer", session: "isolated", target: "AAA.TTT" });
  });

  it("handoff records the caller even when result delivery goes to a different thread", async () => {
    h = await makeHarness();
    await h.call("tools/call", { name: "handoff", arguments: {
      worker: "reviewer", prompt: "review PR 42", returnTo: "other-thread",
    } }, { "X-Seam-Session": "good-token" });
    expect(h.enqueued[0]).toMatchObject({ originThreadRef: "thread-caller", returnTo: "other-thread" });
  });

  it("agent_quota returns normalized JSON for all agents or one agent", async () => {
    const quotas = [
      {
        agentId: "claude",
        displayName: "Claude",
        ok: true,
        plan: "max",
        rolling: { usedPercent: 25, resetsAt: 2_000_000_000, label: "rolling" },
        weekly: { usedPercent: 50, resetsAt: 2_000_100_000, label: "weekly" },
        credits: null,
        fetchedAt: 1_999_999_000,
      },
      {
        agentId: "codex",
        displayName: "Codex",
        ok: true,
        plan: "plus",
        rolling: { usedPercent: 10, resetsAt: 2_000_000_000, label: "rolling" },
        weekly: { usedPercent: 20, resetsAt: 2_000_100_000, label: "weekly" },
        credits: null,
        fetchedAt: 1_999_999_000,
      },
      {
        agentId: "claude-vertex",
        displayName: "Claude Vertex",
        ok: true,
        plan: "vertex",
        rolling: { usedPercent: 0, resetsAt: null, label: "unlimited" },
        weekly: { usedPercent: 0, resetsAt: null, label: "unlimited" },
        credits: { balance: "unlimited", unlimited: true },
        fetchedAt: 1_999_999_000,
      },
      {
        agentId: "grok",
        displayName: "Grok",
        ok: true,
        plan: "unlimited",
        rolling: { usedPercent: 0, resetsAt: null, label: "unlimited" },
        weekly: { usedPercent: 0, resetsAt: null, label: "unlimited" },
        credits: { balance: "unlimited", unlimited: true },
        fetchedAt: 1_999_999_000,
      },
    ];
    h = await makeHarness({
      getAgentQuotas: (agentId) =>
        agentId ? quotas.filter((quota) => quota.agentId === agentId) : quotas,
    });
    const all = await h.call(
      "tools/call",
      { name: "agent_quota", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    const allQuotas = JSON.parse(all.body.result.content[0].text);
    expect(allQuotas).toEqual([...quotas].sort((a, b) => a.displayName.localeCompare(b.displayName)));
    expect(allQuotas.map((quota: { agentId: string }) => quota.agentId)).toEqual([
      "claude",
      "claude-vertex",
      "codex",
      "grok",
    ]);
    const one = await h.call(
      "tools/call",
      { name: "agent_quota", arguments: { agentId: "codex" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(JSON.parse(one.body.result.content[0].text)).toEqual([quotas[1]]);
  });

  it("agent_quota reports an unknown configured agent", async () => {
    h = await makeHarness({ getAgentQuotas: () => [] });
    const { body } = await h.call(
      "tools/call",
      { name: "agent_quota", arguments: { agentId: "missing" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/Unknown configured agent/);
  });

  it("handoff to a thread-id worker runs live in that thread", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      {
        name: "handoff",
        arguments: { worker: "123456789012345678", prompt: "hi", returnTo: "999999999999999999" },
      },
      { "X-Seam-Session": "good-token" }
    );
    const spec = h.enqueued[0]!;
    expect(spec.preset).toBeUndefined();
    expect(spec.session).toBe("live");
    expect(spec.target).toBe("123456789012345678");
    expect(spec.returnTo).toBe("999999999999999999");
  });

  it("handoff to agentId@location carries location on the spec (#84 remainder)", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "handoff", arguments: { worker: "claude@mac", prompt: "run on the mac" } },
      { "X-Seam-Session": "good-token" }
    );
    const spec = h.enqueued[0]!;
    expect(spec.session).toBe("isolated");
    expect(spec.preset).toBe("claude");
    expect(spec.location).toBe("mac");
    expect(spec.target).toBe("thread-caller");
  });

  it("forward enqueues a live dispatch into the target with returnTo=caller", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "forward", arguments: { to: "222222222222222222", content: "relay this" } },
      { "X-Seam-Session": "good-token" }
    );
    const spec = h.enqueued[0]!;
    expect(spec.kind).toBe("forward");
    expect(spec.target).toBe("222222222222222222");
    expect(spec.prompt).toBe("relay this");
    expect(spec.session).toBe("live");
    expect(spec.returnTo).toBe("thread-caller");
    expect(spec.originThreadRef).toBe("thread-caller");
  });

  it("handoff/forward advertise the stream option in their input schema", async () => {
    h = await makeHarness();
    const { body } = await h.call("tools/list");
    const byName = new Map(body.result.tools.map((t: any) => [t.name, t]));
    expect(byName.get("handoff").inputSchema.properties.stream.type).toBe("boolean");
    expect(byName.get("forward").inputSchema.properties.stream.type).toBe("boolean");
    // Stateless card delivery is automatic for preset workers — no per-handoff
    // outputStyle override exists.
    expect(byName.get("handoff").inputSchema.properties.outputStyle).toBeUndefined();
  });

  it.each(["handoff", "forward"])("%s advertises and persists the report-back opt-out", async name => {
    h = await makeHarness();
    const listed = await h.call("tools/list");
    const tool = listed.body.result.tools.find((t: any) => t.name === name);
    expect(tool.inputSchema.properties.reportBack).toMatchObject({ type: "boolean", default: true });
    expect(tool.description).toContain("reportBack: false");
    const args = name === "handoff"
      ? { worker: "123456789012345678", prompt: "do the work" }
      : { to: "123456789012345678", content: "do the work" };
    for (const reportBack of [false, true]) {
      const { body } = await h.call("tools/call", { name, arguments: { ...args, reportBack } },
        { "X-Seam-Session": "good-token" });
      expect(body.result.isError).toBeFalsy();
      expect(h.enqueued.at(-1)).toMatchObject({ reportBack, returnTo: "thread-caller", target: "123456789012345678" });
      expect(body.result.content[0].text).toContain(reportBack ? "reported back into" : "No report-back turn");
    }
  });

  it("accepts returnTo=worker without promising an echo turn", async () => {
    h = await makeHarness();
    const { body } = await h.call("tools/call", { name: "handoff", arguments: {
      worker: "123456789012345678", returnTo: "123456789012345678", prompt: "do the work",
    } }, { "X-Seam-Session": "good-token" });
    expect(body.result.isError).toBeFalsy();
    expect(h.enqueued[0]).toMatchObject({ target: "123456789012345678", returnTo: "123456789012345678" });
    expect(body.result.content[0].text).toContain("No report-back turn");
  });

  // --- Descriptor-owned Fast mode -----------------------------------------

  it("configure_thread advertises fastMode with cost, reset and non-slug guidance", async () => {
    h = await makeHarness();
    const { body } = await h.call("tools/list");
    const tool = body.result.tools.find((t: any) => t.name === "configure_thread");
    const fast = tool.inputSchema.properties.fastMode;
    expect(fast.type).toBe("boolean");
    expect(fast.description).toMatch(/Claude changes forge a fresh ACP\s+session/);
    expect(fast.description).toMatch(/Codex applies it live/);
    expect(fast.description).toMatch(/preserving context.*increased subscription quota/);
    expect(fast.description).not.toContain("Refused for non-Claude agents");
    expect(fast.description).toMatch(/paid usage\s+credits/);
    expect(fast.description).toMatch(/CLAUDE_CODE_DISABLE_FAST_MODE/);
    // Support follows the RESOLVED model; the description must not tell agents
    // the `default` alias never has Fast (it has been observed both ways).
    expect(fast.description).toMatch(/RESOLVED model, not the slug/);
    expect(fast.description).toMatch(/observed both ways/);
    // Still optional — only `thread` is required.
    expect(tool.inputSchema.required).toEqual(["thread"]);
    expect(tool.description).toMatch(/Codex Fast changes apply live, keeping the ACP session and context/);
    expect(tool.description).toMatch(/Claude Fast changes forge a fresh session/);
  });

  // --- handoff feedback channel: watchFeedback (#62) ------------------------

  it("handoff advertises the watchFeedback option in its input schema (#62)", async () => {
    h = await makeHarness();
    const { body } = await h.call("tools/list", undefined, { "X-Seam-Session": "good-token" });
    const byName = new Map(body.result.tools.map((t: any) => [t.name, t]));
    // Options do not add tools; the unwired image inspector is not mounted.
    expect(body.result.tools).toHaveLength(40);
    expect(byName.get("handoff").inputSchema.properties.watchFeedback.type).toBe("boolean");
  });

  it("handoff with watchFeedback:true carries the flag on the spec (#62)", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "handoff", arguments: { worker: "reviewer", prompt: "review PR 42", watchFeedback: true } },
      { "X-Seam-Session": "good-token" }
    );
    const spec = h.enqueued[0]!;
    expect(spec.watchFeedback).toBe(true);
  });

  it("handoff without watchFeedback leaves the flag off the spec (#62)", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "handoff", arguments: { worker: "reviewer", prompt: "review PR 42" } },
      { "X-Seam-Session": "good-token" }
    );
    const spec = h.enqueued[0]!;
    expect(spec.watchFeedback).toBeUndefined();
  });

  it("watchFeedback appends the poll_inbox instruction to the worker prompt dispatchInjectTurn builds (#62)", () => {
    // `applyWatchFeedback` is exactly the composition dispatchInjectTurn runs on
    // the dispatched prompt (after any preset-identity prepend). With the flag on,
    // the standing instruction reaches the worker; without it, the prompt is
    // untouched — so vanilla handoffs are unchanged.
    const base = "<seam-worker-identity>…</seam-worker-identity>\n\ndo the task";
    const withFlag = applyWatchFeedback(base, true);
    expect(withFlag).toContain(base);
    expect(withFlag).toContain(WATCH_FEEDBACK_INSTRUCTION);
    expect(withFlag).toContain("poll_inbox");
    expect(withFlag).toContain("you do not need to restart");
    // #66: the standing text now also steers on PRIORITY items — stop and reorient.
    expect(withFlag).toContain("PRIORITY");
    expect(withFlag).toContain("reorient to it, even mid-task");
    // #65: cadence is per-item, not a vague "natural checkpoint".
    expect(withFlag).toContain("After each discrete step or item you complete");
    expect(withFlag).toContain("before starting the next");
    expect(withFlag).toContain("1–2 minutes");
    expect(withFlag).toContain("once per completed item/step is enough");
    expect(withFlag).not.toContain("natural checkpoints");

    expect(applyWatchFeedback(base, false)).toBe(base);
    expect(applyWatchFeedback(base, undefined)).toBe(base);
  });

  it("handoff defaults stream ON (omitted from spec) and honors stream:false", async () => {
    h = await makeHarness();
    // Omitted → spec carries no `stream`, so the runtime default (ON) applies.
    await h.call(
      "tools/call",
      { name: "handoff", arguments: { worker: "reviewer", prompt: "review" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(h.enqueued[0]!.stream).toBeUndefined();

    // Explicit false → the escape hatch is plumbed straight onto the spec.
    await h.call(
      "tools/call",
      { name: "handoff", arguments: { worker: "reviewer", prompt: "review", stream: false } },
      { "X-Seam-Session": "good-token" }
    );
    expect(h.enqueued[1]!.stream).toBe(false);
  });

  it("forward plumbs stream:false onto the spec", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "forward", arguments: { to: "222222222222222222", content: "relay", stream: false } },
      { "X-Seam-Session": "good-token" }
    );
    expect(h.enqueued[0]!.stream).toBe(false);
  });

  it("steer enqueues a live dispatch of the FRAMED prompt into the target thread", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "steer", arguments: { thread: "333333333333333333", prompt: "focus on the failing test first" } },
      { "X-Seam-Session": "good-token" }
    );
    const spec = h.enqueued[0]!;
    expect(spec.kind).toBe("handoff");
    expect(spec.target).toBe("333333333333333333");
    expect(spec.session).toBe("live");
    expect(spec.returnTo).toBe("thread-caller");
    // The raw prompt is wrapped in the <seam-steer> frame, not passed verbatim.
    expect(spec.prompt).toContain("<seam-steer>");
    expect(spec.prompt).toContain("focus on the failing test first");
    expect(spec.prompt).toContain("course correction");
    expect(spec.originThreadRef).toBe("thread-caller");
    expect(body.result.content[0].text).toContain("Queued steering instruction");
    expect(body.result.content[0].text).toContain("separate turn");
    expect(body.result.content[0].text).toContain("already queued");
    expect(body.result.content[0].text).not.toContain("injected into its live session");
  });

  it("advertises steer as queued delivery and send as feedback for the next inbox poll", async () => {
    h = await makeHarness();
    const { body } = await h.call("tools/list");
    const steer = body.result.tools.find((tool: { name: string }) => tool.name === "steer");
    expect(steer.description).toContain("separate turn");
    expect(steer.description).toContain("already queued");
    expect(steer.description).toContain("send");
    expect(steer.description).toContain("poll_inbox");
    expect(steer.inputSchema.properties.prompt.description).not.toContain("inject now");
  });

  it("compact with no `thread` arg enqueues a kind:compact dispatch scoped to the caller", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "compact", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBeFalsy();
    expect(h.enqueued).toHaveLength(1);
    const spec = h.enqueued[0]!;
    // It's a compact dispatch, NOT an inject-turn handoff.
    expect(spec.kind).toBe("compact");
    // Self-scoped: target defaults to the caller's own thread.
    expect(spec.target).toBe("thread-caller");
    // The caller is stamped as the actor (returnTo) for the ledger.
    expect(spec.returnTo).toBe("thread-caller");
    // Default source is session-history.
    expect(spec.compactSource).toBe("session");
    // Result message tells the caller it runs off-turn and posts to the thread.
    expect(body.result.content[0].text).toMatch(/Compaction started for thread thread-caller/);
  });

  it("compact with an explicit `thread` targets that thread but keeps the caller as actor", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "compact", arguments: { thread: "444444444444444444" } },
      { "X-Seam-Session": "good-token" }
    );
    const spec = h.enqueued[0]!;
    expect(spec.kind).toBe("compact");
    expect(spec.target).toBe("444444444444444444");
    // Actor→target is preserved: caller is the source, the named thread the target.
    expect(spec.returnTo).toBe("thread-caller");
  });

  it("compact honors source:discord", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "compact", arguments: { source: "discord" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(h.enqueued[0]!.compactSource).toBe("discord");
  });

  it("compact refuses gracefully when the deployment has no compactThread dep", async () => {
    h = await makeHarness({ disableCompact: true });
    const { body } = await h.call(
      "tools/call",
      { name: "compact", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/not supported/);
    // Nothing was enqueued on the refusal path.
    expect(h.enqueued).toHaveLength(0);
  });

  it("compact rejects an unknown token with -32001 before enqueuing", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "compact", arguments: {} },
      { "X-Seam-Session": "bad-token" }
    );
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toMatch(/unknown X-Seam-Session token/);
    expect(h.enqueued).toHaveLength(0);
  });

  it("schedule_wake routes to the caller's scheduleWake dep and returns the wake id (#59)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "schedule_wake", arguments: { delaySeconds: 1200, reason: "check build", prompt: "resume" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBeFalsy();
    expect(h.scheduledWakes).toHaveLength(1);
    expect(h.scheduledWakes[0]!.req).toEqual({
      delaySeconds: 1200,
      reason: "check build",
      prompt: "resume",
      fireOnStartup: false,
    });
    // The caller is the token-resolved session, never a caller-supplied thread.
    expect(h.scheduledWakes[0]!.record.channelRef).toBe("thread-caller");
    expect(body.result.content[0].text).toContain("wake-1");
  });

  it("schedule_wake threads onStartup=true through to the scheduleWake dep (#59)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "schedule_wake", arguments: { onStartup: true, prompt: "resume after restart" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBeFalsy();
    expect(h.scheduledWakes).toHaveLength(1);
    expect(h.scheduledWakes[0]!.req.fireOnStartup).toBe(true);
    // delaySeconds is optional when onStartup is set — arrives as NaN, ignored.
    expect(Number.isNaN(h.scheduledWakes[0]!.req.delaySeconds)).toBe(true);
    expect(body.result.content[0].text).toContain("next process boot");
  });

  it("schedule_wake surfaces a guard rejection as an isError result (#59)", async () => {
    h = await makeHarness({
      scheduleWake: () => ({ ok: false as const, error: "delaySeconds 5 is below the 60s floor" }),
    });
    const { body } = await h.call(
      "tools/call",
      { name: "schedule_wake", arguments: { delaySeconds: 5, prompt: "x" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/below the 60s floor/);
    expect(h.scheduledWakes).toHaveLength(0);
  });

  it("cancel_wake routes to the caller's cancelWake dep (#59)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "cancel_wake", arguments: { wakeId: "wake-xyz" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(h.cancelledWakes).toEqual(["wake-xyz"]);
  });

  it("rename_thread routes to the caller's own thread (free-form, self-scoped)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "rename_thread", arguments: { name: "totally custom title" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBeFalsy();
    expect(h.renames).toHaveLength(1);
    expect(h.renames[0]!.record.channelRef).toBe("thread-caller");
    expect(h.renames[0]!.name).toBe("totally custom title");
    expect(body.result.content[0].text).toContain("totally custom title");
  });

  it("rename_thread refuses a restricted participant and does not rename", async () => {
    const STUDENT = "1534937951044112505";
    const ADMIN = "1487094572696867019";
    h = await makeHarness({
      configAdminUserIds: new Set([ADMIN]),
      configParticipantUserIds: new Set([STUDENT]),
      currentSpeakerId: () => STUDENT,
    });
    const { body } = await h.call(
      "tools/call",
      { name: "rename_thread", arguments: { name: "nope" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("That's an admin setting");
    expect(h.renames).toHaveLength(0);
  });

  it("rename_thread is not mounted without its plugin", async () => {
    h = await makeHarness({ disableRename: true });
    const { body } = await h.call(
      "tools/call",
      { name: "rename_thread", arguments: { name: "x" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toContain("unknown tool: rename_thread");
  });

  it("cancel_wake reports when nothing was removed (#59)", async () => {
    h = await makeHarness({ cancelWake: () => false });
    const { body } = await h.call(
      "tools/call",
      { name: "cancel_wake", arguments: { wakeId: "gone" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/No pending wake/);
  });

  it("watch_create routes to the caller's createWatch dep and returns the watch id (#60)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      {
        name: "watch_create",
        arguments: {
          kind: "http",
          spec: "https://ci/status",
          match: "status:200",
          intervalSeconds: 60,
          prompt: "CI finished — resume",
          expiresInSeconds: 3600,
        },
      },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0].text).toMatch(/watch-1/);
    expect(h.createdWatches).toHaveLength(1);
    // Self-scope: armed for the token-resolved caller, not a caller-supplied thread.
    expect(h.createdWatches[0]!.record.channelRef).toBe("thread-caller");
    expect(h.createdWatches[0]!.req.kind).toBe("http");
  });

  it("watch_create surfaces a guard rejection (e.g. command disabled) as an isError result (#60)", async () => {
    h = await makeHarness({
      createWatch: () => ({ ok: false as const, error: "command watches are disabled on this deployment" }),
    });
    const { body } = await h.call(
      "tools/call",
      {
        name: "watch_create",
        arguments: { kind: "command", spec: "rm -rf /", intervalSeconds: 10, prompt: "x", expiresInSeconds: 60 },
      },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/disabled/);
  });

  it("watch_create requires kind/spec/prompt/interval/expiry (missing → tool error)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "watch_create", arguments: { kind: "file" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(h.createdWatches).toHaveLength(0);
  });

  it("watch_cancel routes to the caller's cancelWatch dep (#60)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "watch_cancel", arguments: { watchId: "watch-xyz" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(h.cancelledWatches).toEqual(["watch-xyz"]);
  });

  it("watch_cancel reports when nothing was removed (#60)", async () => {
    h = await makeHarness({ cancelWatch: () => false });
    const { body } = await h.call(
      "tools/call",
      { name: "watch_cancel", arguments: { watchId: "gone" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/No pending watch/);
  });

  it("watch_list renders the caller's pending watches (#60)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "watch_list", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0].text).toMatch(/watch-1/);
    expect(body.result.content[0].text).toMatch(/https:\/\/ci\/status/);
  });

  it("tools/call with a MISSING token returns a JSON-RPC error and enqueues nothing", async () => {
    h = await makeHarness();
    const { body } = await h.call("tools/call", {
      name: "handoff",
      arguments: { worker: "reviewer", prompt: "x" },
    });
    expect(body.error).toBeDefined();
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toMatch(/missing X-Seam-Session token/);
    expect(h.enqueued).toHaveLength(0);
  });

  it("tools/call with an UNKNOWN token is rejected", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "handoff", arguments: { worker: "r", prompt: "x" } },
      { "X-Seam-Session": "bogus" }
    );
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toMatch(/unknown X-Seam-Session token/);
    expect(h.enqueued).toHaveLength(0);
  });

  it("tools/call accepts Authorization Bearer when the custom header is absent", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "handoff", arguments: { worker: "reviewer", prompt: "x" } },
      { Authorization: "Bearer good-token" }
    );
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBeFalsy();
    expect(h.enqueued).toHaveLength(1);
  });

  it("tools/call accepts ?seamSession= and does not 404 on the query string", async () => {
    h = await makeHarness();
    const res = await fetch(`http://127.0.0.1:${h.server.port}/mcp?seamSession=good-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "handoff", arguments: { worker: "reviewer", prompt: "x" } },
      }),
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(await res.text());
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBeFalsy();
    expect(h.enqueued).toHaveLength(1);
  });

  it("peek keeps latest-N parity with the shared read_messages dependency", async () => {
    const readMessages = vi.fn(async (threadId: string, input: { limit?: number }) => ({
      threadId,
      truncated: false,
      messages: [
        {
          messageId: "1",
          jumpUrl: "https://discord.com/channels/g/thread-x/1",
          timestamp: "2026-08-01T00:00:00.000Z",
          author: "Alex",
          authorId: "human",
          authorType: "human" as const,
          content: "hello",
          isCard: false,
          attachments: [],
        },
        {
          messageId: "2",
          jumpUrl: "https://discord.com/channels/g/thread-x/2",
          timestamp: "2026-08-01T00:00:01.000Z",
          author: "Seam",
          authorId: "bot",
          authorType: "bot" as const,
          content: "hi there",
          isCard: false,
          attachments: [],
        },
      ],
    }));
    h = await makeHarness({
      readMessages,
    });
    const { body } = await h.call(
      "tools/call",
      { name: "peek", arguments: { thread: "thread-x", count: 5 } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    const text = body.result.content[0].text;
    expect(text).toContain("hello");
    expect(text).toContain("hi there");
    expect(text).toContain("[Open message](https://discord.com/channels/g/thread-x/1)");
    expect(text).toContain("[Open message](https://discord.com/channels/g/thread-x/2)");
    expect(body.result.structuredContent.messages).toEqual((await readMessages("thread-x", {})).messages);
    expect(readMessages).toHaveBeenCalledWith("thread-x", { limit: 5 });
  });

  it("read_messages passes an around window through after same-channel authorization", async () => {
    const target = makeRecord({
      id: "discord:thread-target",
      channelRef: "thread-target",
      parentRef: "chan-1",
    });
    const readMessages = vi.fn(async (threadId: string) => ({
      threadId,
      truncated: false,
      messages: [{ messageId: "message-hit", timestamp: "2026-08-01T00:00:00.000Z",
        author: "Seam", authorId: "bot", authorType: "bot" as const, content: "Pick one",
        isCard: true, attachments: [], jumpUrl: "https://discord.com/channels/g/thread-target/message-hit" }],
    }));
    h = await makeHarness({
      resolveThread: (id) => id === target.channelRef ? target : undefined,
      readMessages,
    });
    const { body } = await h.call(
      "tools/call",
      {
        name: "read_messages",
        arguments: { thread: "thread-target", around: "message-hit", limit: 75 },
      },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBeFalsy();
    expect(readMessages).toHaveBeenCalledWith("thread-target", {
      around: "message-hit",
      limit: 75,
    });
    expect(JSON.parse(body.result.content[0].text).messages[0].jumpUrl).toBe("https://discord.com/channels/g/thread-target/message-hit");
    expect(body.result.structuredContent.messages[0].jumpUrl).toBe("https://discord.com/channels/g/thread-target/message-hit");
  });

  it("peek preserves IDs and the reason when a message has no jump link", async () => {
    h = await makeHarness({ readMessages: async threadId => ({ threadId, truncated: false,
      messages: [{ messageId: "card-id", timestamp: "2026-08-01T00:00:00.000Z",
        author: "Seam", authorId: "bot", authorType: "bot", content: "", isCard: true, attachments: [],
        jumpLinkUnavailableReason: "The Discord guild is unavailable." }] }) });
    const { body } = await h.call("tools/call", { name: "peek", arguments: { thread: "thread-x" } },
      { "X-Seam-Session": "good-token" });
    expect(body.result.content[0].text).toContain("Message card-id: Jump link unavailable: The Discord guild is unavailable.");
    expect(body.result.structuredContent.messages[0]).toMatchObject({ messageId: "card-id", jumpLinkUnavailableReason: "The Discord guild is unavailable." });
    expect(body.result.content[0].text).not.toContain("/channels/@me/");
  });

  it("search_messages resolves channel and named-thread scopes without crossing channels", async () => {
    const sibling = makeRecord({
      id: "discord:thread-sibling",
      channelRef: "thread-sibling",
      parentRef: "chan-1",
    });
    const outside = makeRecord({
      id: "discord:thread-outside",
      channelRef: "thread-outside",
      parentRef: "chan-2",
    });
    const searchMessages = vi.fn(async (input) => ({
      query: input.query,
      hits: [{ threadId: sibling.channelRef, threadName: "Sibling", messageId: "message-hit",
        timestamp: "2026-08-01T00:00:00.000Z", author: "Alex", authorId: "human", authorType: "human" as const,
        snippet: "needle", jumpUrl: "https://discord.com/channels/g/thread-sibling/message-hit" }],
      truncated: false,
      pagesFetched: 1,
    }));
    h = await makeHarness({
      resolveThread: (id) => id === sibling.channelRef ? sibling : id === outside.channelRef ? outside : undefined,
      listThreads: async () => [
        {
          id: "thread-caller",
          name: "Caller",
          isSelf: true,
          agent: "claude",
          model: "default",
          cwd: "/repo",
          busy: false,
          status: "active",
          lastActivityUtc: "2026-08-01T00:00:00.000Z",
        },
        {
          id: "thread-sibling",
          name: "Sibling",
          isSelf: false,
          agent: "codex",
          model: "gpt",
          cwd: "/repo",
          busy: false,
          status: "active",
          lastActivityUtc: "2026-08-01T00:00:00.000Z",
        },
      ],
      searchMessages,
    });

    const channel = await h.call(
      "tools/call",
      { name: "search_messages", arguments: { query: "needle", threads: "channel" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(channel.body.result.isError).toBeFalsy();
    expect(JSON.parse(channel.body.result.content[0].text).hits[0].jumpUrl).toBe("https://discord.com/channels/g/thread-sibling/message-hit");
    expect(channel.body.result.structuredContent.hits[0].jumpUrl).toBe("https://discord.com/channels/g/thread-sibling/message-hit");
    expect(searchMessages).toHaveBeenLastCalledWith(expect.objectContaining({
      threads: [
        { id: "thread-caller", name: "Caller" },
        { id: "thread-sibling", name: "Sibling" },
      ],
    }));

    const refused = await h.call(
      "tools/call",
      { name: "search_messages", arguments: { query: "needle", threads: ["thread-outside"] } },
      { "X-Seam-Session": "good-token" }
    );
    expect(refused.body.result.isError).toBe(true);
    expect(refused.body.result.content[0].text).toContain("not a session in your channel");
    expect(searchMessages).toHaveBeenCalledTimes(1);
  });

  it("read_messages rejects an outside-channel thread before fetching content", async () => {
    const outside = makeRecord({
      id: "discord:thread-outside",
      channelRef: "thread-outside",
      parentRef: "chan-2",
    });
    const readMessages = vi.fn();
    h = await makeHarness({
      resolveThread: (id) => id === outside.channelRef ? outside : undefined,
      readMessages,
    });

    const { body } = await h.call(
      "tools/call",
      { name: "read_messages", arguments: { thread: outside.channelRef } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("not a session in your channel");
    expect(readMessages).not.toHaveBeenCalled();
  });

  it("peek reads an outside-channel unmanaged thread without resolving a Seam session", async () => {
    const resolveThread = vi.fn(() => undefined);
    const readMessages = vi.fn(async (threadId: string) => ({
      threadId,
      truncated: false,
      messages: [{
        messageId: "outside-1",
        timestamp: "2026-08-01T00:00:00.000Z",
        author: "Outside teammate",
        authorId: "bot-outside",
        authorType: "bot" as const,
        content: "cross-channel context",
        isCard: false,
        attachments: [],
      }],
    }));
    h = await makeHarness({ resolveThread, readMessages });

    const { body } = await h.call(
      "tools/call",
      { name: "peek", arguments: { thread: "outside-unmanaged-thread", count: 7 } },
      { "X-Seam-Session": "good-token" }
    );

    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0].text).toContain("cross-channel context");
    expect(readMessages).toHaveBeenCalledWith("outside-unmanaged-thread", { limit: 7 });
    expect(resolveThread).not.toHaveBeenCalled();
  });

  it("reads and searches designated project threads without granting thread administration", async () => {
    const target = makeRecord({ id: "discord:700000000000000003", channelRef: "700000000000000003", parentRef: "700000000000000002" });
    const checkProjectChannel = vi.fn(async () => {});
    const readMessages = vi.fn(async () => ({ threadId: target.channelRef, messages: [], hasMoreBefore: false, hasMoreAfter: false }));
    const searchMessages = vi.fn(async () => ({ query: "needle", hits: [], truncated: false, pagesFetched: 0 }));
    const configureThread = vi.fn();
    h = await makeHarness({ resolveThread: id => id === target.channelRef ? target : undefined,
      projectChannels: () => [target.parentRef!], checkProjectChannel, readMessages, searchMessages, configureThread });
    const call = (name: string, args: unknown) => h.call("tools/call", { name, arguments: args }, { "X-Seam-Session": "good-token" });
    const read = await call("read_messages", { thread: target.channelRef, limit: 3, before: "anchor" });
    expect(read.body.result.isError).not.toBe(true);
    expect(readMessages).toHaveBeenCalledWith(target.channelRef, { limit: 3, before: "anchor" });
    expect((await call("search_messages", { query: "needle", threads: [target.channelRef] })).body.result.isError).not.toBe(true);
    expect(searchMessages).toHaveBeenCalledWith(expect.objectContaining({ threads: [{ id: target.channelRef, name: null }] }));
    expect(checkProjectChannel).toHaveBeenCalledTimes(2);
    expect((await call("configure_thread", { thread: target.channelRef, role: "reviewer" })).body.result.isError).toBe(true);
    expect(configureThread).not.toHaveBeenCalled();
  });

  it("distinguishes an unavailable project from an accessible empty project", async () => {
    let unavailable = true;
    const listThreads = vi.fn(async () => []);
    h = await makeHarness({ projectChannels: () => ["700000000000000002"], listThreads,
      checkProjectChannel: async () => { if (unavailable) throw new Error("Discord Missing Access (50001)"); } });
    const call = () => h.call("tools/call", { name: "threads", arguments: { scope: "700000000000000002" } }, { "X-Seam-Session": "good-token" });
    const failed = await call();
    expect(failed.body.result.isError).toBe(true);
    expect(failed.body.result.content[0].text).toContain("Discord Missing Access (50001)");
    expect(listThreads).not.toHaveBeenCalled();
    unavailable = false;
    const empty = await call();
    expect(empty.body.result.isError).not.toBe(true);
    expect(empty.body.result.content[0].text).toContain("No Seam threads found in project channel");
    expect(listThreads).toHaveBeenCalledWith(expect.objectContaining({ channelRef: "thread-caller" }), "700000000000000002");
  });

  // --- threads: discover addressable teammate threads (#73) ----------------

  it("threads lists the caller's channel siblings — self flagged, busy + status surfaced (#73)", async () => {
    let sawRecord: SessionRecord | undefined;
    h = await makeHarness({
      listThreads: async (record) => {
        sawRecord = record;
        return [
          {
            id: "111111111111111111",
            name: "✨ HIST 2300",
            isSelf: false,
            agent: "claude",
            model: "opus",
            cwd: "/repo/a",
            busy: true,
            status: "active",
            lastActivityUtc: "2026-08-17T10:00:00.000Z",
          },
          {
            id: "thread-caller",
            name: "🤝 me",
            isSelf: true,
            agent: "claude",
            model: "sonnet",
            cwd: "/repo/b",
            busy: false,
            status: "active",
            lastActivityUtc: "2026-08-17T09:00:00.000Z",
          },
          {
            id: "222222222222222222",
            name: "🗄️ archived one",
            isSelf: false,
            agent: "claude",
            model: "haiku",
            cwd: "/repo/c",
            busy: false,
            status: "archived",
            lastActivityUtc: "2026-08-10T00:00:00.000Z",
          },
        ];
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    // Self-scope: the dep is handed the token-resolved caller, not an argument.
    expect(sawRecord?.id).toBe("discord:thread-caller");
    const text = body.result.content[0].text;
    // The busy teammate is addressable by its id and flagged busy (send-vs-steer).
    expect(text).toContain("id 111111111111111111");
    expect(text).toContain("✨ HIST 2300");
    expect(text).toContain("busy");
    // The caller's own thread is marked YOU so it doesn't hand off to itself.
    expect(text).toContain("YOU");
    // Archived-but-bound thread still appears, marked (not silently dropped).
    expect(text).toContain("222222222222222222");
    expect(text).toContain("archived");
  });

  it("threads lists agentId@location with host emoji (#84 remainder)", async () => {
    h = await makeHarness({
      listThreads: async () => [
        {
          id: "111111111111111111",
          name: "mac worker",
          isSelf: false,
          agent: "claude",
          model: "opus",
          cwd: "/Users/me/proj",
          busy: false,
          status: "active",
          lastActivityUtc: "2026-08-17T10:00:00.000Z",
          location: "mac",
          hostEmoji: "💻",
        },
      ],
    });
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    const text = body.result.content[0].text as string;
    expect(text).toContain("claude@mac");
    expect(text).toContain("💻");
  });

  // #290 asserted the opposite of this: that a retained dispatch made the entry
  // read as `[stalled]` rather than idle. #508 reversed it. `stalled` is not an
  // answer to "can I dispatch here" — the inventory deliberately excludes it from
  // `busy` — and printing it as a third state took the whole worker pool out of
  // service, because agents read the flag as "unusable" and routed around it.
  // A retained dispatch alone leaves the queue idle; its attempt still surfaces.
  it("threads reports a retained dispatch as still dispatchable, keeping its detail (#508)", async () => {
    h = await makeHarness({
      listThreads: async () => [{
        id: "111111111111111111",
        name: "recovery worker",
        isSelf: false,
        agent: "codex",
        model: "gpt",
        effort: null,
        cwd: "/repo",
        busy: false,
        queueState: "idle",
        stalledDispatchCount: 1,
        stalledDispatchIds: ["dispatch-stalled-1"],
        workProgress: {
          state: "retained",
          progressing: false,
          runtimeBusy: false,
          runningDispatchIds: [],
          assignedNotStartedDispatchIds: [],
          activeUnobservedDispatchIds: [],
          queuedDispatchIds: [],
          retainedDispatchIds: ["dispatch-stalled-1"],
          watcherOwnedDispatchIds: [],
          blockedByDispatchIds: [],
          remoteRecovery: [],
          ageMs: 0,
        },
        status: "active",
        lastActivityUtc: "2026-09-10T08:31:13.000Z",
      }],
    });
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    const text = body.result.content[0].text as string;
    // The flag answers only "can I dispatch here". This thread is not busy, so
    // it is idle — and must never be labelled with a third state that reads as
    // unusable.
    expect(text).toContain("[idle]");
    expect(text).not.toContain("[stalled]");
    expect(text).not.toContain("handoff decision: mid-recovery —");
    // The bookkeeping is not hidden: the id still prints as retained work,
    // and the listing says in so many words that it does not block a handoff.
    expect(text).toContain("retained: dispatch-stalled-1");
    expect(text).toContain("do NOT block handoff");
  });

  it("does not invent retained dispatches when the queue is stalled only by unsettled completions (#426)", async () => {
    h = await makeHarness({
      listThreads: async () => [{
        id: "111111111111111111",
        name: "unsettled worker",
        isSelf: false,
        agent: "codex",
        model: "gpt",
        effort: null,
        cwd: "/repo",
        busy: false,
        queueState: "stalled",
        stalledDispatchCount: 0,
        stalledDispatchIds: [],
        unsettledDispatchCount: 1,
        unsettledDispatchIds: ["dispatch-unsettled-1"],
        status: "active",
        lastActivityUtc: "2026-09-22T04:49:10.000Z",
      }],
    });
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    const text = body.result.content[0].text as string;
    expect(text).toContain("[idle]");
    expect(text).toContain("dispatch-unsettled-1");
    expect(text).toContain("completed but unsettled");
    expect(text).not.toContain("retained dispatches");
    expect(text).not.toContain("unknown");
  });

  it("threads renders assigned pre-prompt work as not progressing (#530)", async () => {
    h = await makeHarness({
      listThreads: async () => [{
        id: "111111111111111111",
        name: "assigned worker",
        isSelf: false,
        agent: "codex",
        model: "gpt",
        effort: null,
        cwd: "/repo",
        // Routing stays idle: this field still answers how to contact it.
        busy: false,
        queueState: "idle",
        stalledDispatchCount: 0,
        stalledDispatchIds: [],
        workProgress: {
          state: "assigned_not_started",
          progressing: false,
          runtimeBusy: false,
          runningDispatchIds: [],
          assignedNotStartedDispatchIds: ["dispatch-assigned-1"],
          activeUnobservedDispatchIds: [],
          queuedDispatchIds: [],
          retainedDispatchIds: [],
          watcherOwnedDispatchIds: [],
          blockedByDispatchIds: [],
          ageMs: 7_200_000,
        },
        status: "active",
        lastActivityUtc: "2026-09-22T04:49:10.000Z",
      }],
    });
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    const text = body.result.content[0].text as string;
    expect(text).toContain("[idle]");
    expect(text).toContain("work progress: NOT observed (assigned_not_started, age 7200000ms)");
    expect(text).toContain("assigned but prompt not submitted: dispatch-assigned-1");
    expect(text).toContain("watcher-owned: none");
  });

  function recoveryProgress(
    phase: "backoff" | "succeeded",
    observed: boolean,
  ) {
    return {
      state: observed && phase === "backoff" ? "running" as const : "retained" as const,
      progressing: observed && phase === "backoff",
      runtimeBusy: false,
      runningDispatchIds: [] as string[],
      assignedNotStartedDispatchIds: [] as string[],
      activeUnobservedDispatchIds: [] as string[],
      queuedDispatchIds: [] as string[],
      retainedDispatchIds: [] as string[],
      watcherOwnedDispatchIds: [] as string[],
      blockedByDispatchIds: [] as string[],
      remoteRecovery: [{
        attemptId: "dispatch-recovering",
        owner: "bridge" as const,
        location: "remote-one",
        slot: 9,
        submissionId: "submission-9",
        observed,
        ...(observed ? { phase, retry: 1, remaining: 2 } : {}),
      }],
      ageMs: 0,
    };
  }

  it("names an observed bridge retry as mid-recovery without marking the thread busy (#563)", async () => {
    h = await makeHarness({
      listThreads: async () => [{
        id: "111111111111111111",
        name: "recovering worker",
        isSelf: false,
        agent: "codex",
        model: "gpt",
        effort: null,
        cwd: "/repo",
        busy: false,
        queueState: "idle",
        stalledDispatchCount: 0,
        stalledDispatchIds: [],
        workProgress: recoveryProgress("backoff", true),
        status: "active",
        lastActivityUtc: "2026-09-22T12:00:00.000Z",
      }],
    });
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    const text = body.result.content[0].text as string;
    expect(text).toContain("[idle]");
    expect(text).not.toContain("[busy]");
    expect(text).toContain("handoff decision: mid-recovery —");
    expect(text).toContain("dispatch-recovering");
    expect(text).toContain("Hand off `continue`");
    expect(text).toContain("Do not dispatch new work");
  });

  it("does not call a finished or unobserved bridge binding mid-recovery (#563)", async () => {
    for (const workProgress of [recoveryProgress("succeeded", true), recoveryProgress("backoff", false)]) {
      h = await makeHarness({
        listThreads: async () => [{
          id: "111111111111111111",
          name: "settled worker",
          isSelf: false,
          agent: "codex",
          model: "gpt",
          effort: null,
          cwd: "/repo",
          busy: false,
          queueState: "idle",
          stalledDispatchCount: 0,
          stalledDispatchIds: [],
          workProgress,
          status: "active",
          lastActivityUtc: "2026-09-22T12:00:00.000Z",
        }],
      });
      const { body } = await h.call(
        "tools/call",
        { name: "threads", arguments: {} },
        { "X-Seam-Session": "good-token" }
      );
      expect(body.result.isError).toBeFalsy();
      const text = body.result.content[0].text as string;
      expect(text).toContain("[idle]");
      expect(text).not.toContain("handoff decision: mid-recovery —");
    }
  });

  it("keeps a live turn as wait even when a bridge retry is also listed (#563)", async () => {
    h = await makeHarness({
      listThreads: async () => [{
        id: "111111111111111111",
        name: "live worker",
        isSelf: false,
        agent: "codex",
        model: "gpt",
        effort: null,
        cwd: "/repo",
        busy: true,
        queueState: "runtime_busy",
        stalledDispatchCount: 0,
        stalledDispatchIds: [],
        workProgress: recoveryProgress("backoff", true),
        status: "active",
        lastActivityUtc: "2026-09-22T12:00:00.000Z",
      }],
    });
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    const text = body.result.content[0].text as string;
    expect(text).toContain("[busy]");
    expect(text).not.toContain("handoff decision: mid-recovery —");
  });

  it("teaches the three handoff states in the threads tool description (#563)", async () => {
    h = await makeHarness();
    const { body } = await h.call("tools/list");
    const threads = (body.result.tools as Array<{ name: string; description: string }>)
      .find((tool) => tool.name === "threads");
    expect(threads?.description).toContain("handoff decision: mid-recovery");
    expect(threads?.description).toContain("Hand off `continue`");
    expect(threads?.description).toContain("Do not dispatch new work");
    expect(threads?.description).not.toContain("Dispatch on fit and `busy` alone");
    expect(threads?.description).not.toContain("distinguishes runtime_busy, queued, wedged, and stalled");
  });

  it("threads refuses a scope that names another channel (self-scope, #73)", async () => {
    h = await makeHarness({ listThreads: async () => [] });
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: { scope: "some-other-channel" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("Refused");
  });

  it("threads returns a plain note when the caller is not a thread under a channel (#73)", async () => {
    // Default resolveSession record has parentRef: null unless overridden; here
    // the caller has no parent, so there are no siblings to discover.
    h = await makeHarness({
      resolveSession: (token) =>
        token === "good-token" ? makeRecord({ parentRef: null }) : undefined,
      listThreads: async () => {
        throw new Error("listThreads must not be called without a parent channel");
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0].text).toContain("no sibling threads");
  });

  it("threads reports not-supported when the dep is absent (#73)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "threads", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("not supported");
  });

  it("bad tool args surface as an isError tool result, not a protocol error", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "handoff", arguments: { prompt: "no worker" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(true);
    expect(h.enqueued).toHaveLength(0);
  });

  // --- agent inbox: send + poll_inbox (#61) --------------------------------

  it("send leaves a message the target drains via poll_inbox exactly once (#61)", async () => {
    h = await makeHarness();
    // Caller sends to its own thread id ("thread-caller"), then polls its inbox.
    const send = await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "ping from a teammate" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(send.body.error).toBeUndefined();
    expect(send.body.result.isError).toBeFalsy();

    const poll1 = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(poll1.body.result.isError).toBeFalsy();
    expect(poll1.body.result.content[0].text).toContain("ping from a teammate");
    expect(poll1.body.result.content[0].text).toContain("thread-caller"); // attribution

    // Deliver-once: a second poll finds nothing.
    const poll2 = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(poll2.body.result.content[0].text).toBe("No new messages.");
  });

  it("send is PULL-ONLY: it does NOT enqueue a dispatch or start a turn (#61)", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "send", arguments: { to: "some-other-thread", message: "note for later" } },
      { "X-Seam-Session": "good-token" }
    );
    // The whole point: no dispatch is enqueued (contrast forward/handoff).
    expect(h.enqueued).toHaveLength(0);
    // The message is sitting in the target's inbox, waiting to be polled.
    expect(h.inbox.get("discord:some-other-thread")).toHaveLength(1);
  });

  it("poll_inbox is self-scoped: it only returns the CALLER's own messages (#61)", async () => {
    const owner = makeRecord({ id: "discord:owner", channelRef: "owner" });
    const other = makeRecord({ id: "discord:other", channelRef: "other" });
    h = await makeHarness({
      resolveSession: (t) =>
        t === "owner-token" ? owner : t === "other-token" ? other : undefined,
    });

    // `other` leaves a message for `owner`.
    await h.call(
      "tools/call",
      { name: "send", arguments: { to: "owner", message: "for the owner only" } },
      { "X-Seam-Session": "other-token" }
    );

    // The sender's OWN inbox is empty — it can't see what it addressed elsewhere.
    const otherPoll = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "other-token" }
    );
    expect(otherPoll.body.result.content[0].text).toBe("No new messages.");

    // The owner drains it.
    const ownerPoll = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "owner-token" }
    );
    expect(ownerPoll.body.result.content[0].text).toContain("for the owner only");
    expect(ownerPoll.body.result.content[0].text).toContain("other"); // from-attribution
  });

  it("poll_inbox frames drained messages as actionable delegator feedback (#62)", async () => {
    h = await makeHarness();
    // A delegator ("boss") pushes mid-task steering into the worker's inbox.
    await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "prefer the smaller diff" } },
      { "X-Seam-Session": "good-token" }
    );
    const poll = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    const text = poll.body.result.content[0].text;
    // Surfaces the delegator's `from` attribution as FEEDBACK...
    expect(text).toContain("[FEEDBACK from thread-caller]:");
    expect(text).toContain("prefer the smaller diff");
    // ...and the standing "you do not need to restart" cooperative cue.
    expect(text).toContain("you do not need to restart");
  });

  it("send(priority:true) frames the drained message as a PRIORITY abandon-plan directive (#66)", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "drop the refactor, ship the hotfix", priority: true } },
      { "X-Seam-Session": "good-token" }
    );
    const poll = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    const text = poll.body.result.content[0].text;
    expect(text).toContain("PRIORITY — abandon your current plan and reorient to this");
    expect(text).toContain("drop the refactor, ship the hotfix");
    // A priority item is NOT framed as ordinary cooperative FEEDBACK.
    expect(text).not.toContain("[FEEDBACK from");
  });

  it("send without priority keeps the ordinary [FEEDBACK …] framing (#66 default)", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "a normal note" } },
      { "X-Seam-Session": "good-token" }
    );
    const poll = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    const text = poll.body.result.content[0].text;
    expect(text).toContain("[FEEDBACK from thread-caller]: a normal note");
    expect(text).not.toContain("PRIORITY");
  });

  it("poll_inbox surfaces PRIORITY items FIRST when a drain mixes priority and normal (#66)", async () => {
    h = await makeHarness();
    // Queue a normal note BEFORE the priority one to prove ordering is by
    // priority, not insertion order.
    await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "normal-first-note" } },
      { "X-Seam-Session": "good-token" }
    );
    await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "urgent-reorient", priority: true } },
      { "X-Seam-Session": "good-token" }
    );
    const poll = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    const text = poll.body.result.content[0].text;
    // Both present, priority framed distinctly...
    expect(text).toContain("urgent-reorient");
    expect(text).toContain("[FEEDBACK from thread-caller]: normal-first-note");
    // ...and the priority block precedes the normal one despite arriving later.
    expect(text.indexOf("urgent-reorient")).toBeLessThan(text.indexOf("normal-first-note"));
  });

  // --- send(interrupt) — next-turn priority ------------------------------

  it("send advertises interrupt + fresh in its input schema without changing the tool count (#67)", async () => {
    h = await makeHarness();
    const { body } = await h.call("tools/list", undefined, { "X-Seam-Session": "good-token" });
    // Params on `send` must not add a tool.
    expect(body.result.tools).toHaveLength(40);
    const byName = new Map(body.result.tools.map((t: any) => [t.name, t]));
    expect(byName.get("send").inputSchema.properties.interrupt.type).toBe("boolean");
    expect(byName.get("send").inputSchema.properties.fresh.type).toBe("boolean");
  });

  it("send(interrupt:true) prioritizes a next-turn directive without cancelling or inboxing", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "pivot to the hotfix", interrupt: true } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBeFalsy();
    // The interrupt dep was invoked (keep-context by default: fresh=false)...
    expect(h.interrupts).toHaveLength(1);
    expect(h.interrupts[0]!.to).toBe("thread-caller");
    expect(h.interrupts[0]!.message).toBe("pivot to the hotfix");
    expect(h.interrupts[0]!.fresh).toBe(false);
    // ...and NOTHING was queued to the inbox (this is not a pull-only send).
    expect(h.inbox.size).toBe(0);
    // The receipt describes next-turn priority, not cancellation or completion.
    const text = body.result.content[0].text as string;
    expect(text).toContain("next-turn directive disp-int-1 for thread thread-caller");
    expect(text).toContain("Session KEPT");
    expect(text).toContain("Running work is not cancelled");
  });

  it("send(interrupt:true, fresh:true) threads fresh through and reports a session reset (#67)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "start over", interrupt: true, fresh: true } },
      { "X-Seam-Session": "good-token" }
    );
    expect(h.interrupts[0]!.fresh).toBe(true);
    expect(body.result.content[0].text).toContain("reset requested when the directive starts");
  });

  it("send interrupt:true SUPERSEDES priority:true — interrupt path taken, inbox untouched (#67)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      {
        name: "send",
        arguments: { to: "thread-caller", message: "urgent redirect", interrupt: true, priority: true },
      },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    // Interrupt path: the redirect ran and NOTHING was queued as a priority note.
    expect(h.interrupts).toHaveLength(1);
    expect(h.inbox.size).toBe(0);
  });

  it("send(interrupt:true) does not claim immediate delivery even with no active turn", async () => {
    h = await makeHarness({
      interruptRedirect: async (_caller, _to, _message, fresh) => ({
        ok: true as const,
        fresh,
        dispatchId: "disp-int-2",
      }),
    });
    const { body } = await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "do this next", interrupt: true } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    const text = body.result.content[0].text as string;
    expect(text).toContain("next-turn directive disp-int-2");
    expect(text).not.toContain("delivered immediately");
  });

  it("send(interrupt:true) reports unsupported when the interruptRedirect dep is absent (#67)", async () => {
    h = await makeHarness({ disableInterrupt: true });
    const { body } = await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "x", interrupt: true } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("not supported");
    // A refusal must not leak into the inbox path.
    expect(h.inbox.size).toBe(0);
  });

  it("send(interrupt:false) is unchanged — still a pull-only inbox queue (#67 default)", async () => {
    h = await makeHarness();
    await h.call(
      "tools/call",
      { name: "send", arguments: { to: "some-other-thread", message: "a normal note", interrupt: false } },
      { "X-Seam-Session": "good-token" }
    );
    // No interrupt fired; the message sits in the target's inbox as before.
    expect(h.interrupts).toHaveLength(0);
    expect(h.inbox.get("discord:some-other-thread")).toHaveLength(1);
  });

  it("send rejects an unknown token with -32001 BEFORE interrupting (#67)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "hi", interrupt: true } },
      { "X-Seam-Session": "bad-token" }
    );
    expect(body.error.code).toBe(-32001);
    expect(h.interrupts).toHaveLength(0);
  });

  it("poll_inbox rejects an unknown token with -32001 (#61)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "bad-token" }
    );
    expect(body.error.code).toBe(-32001);
  });

  it("send rejects an unknown token with -32001 before pushing (#61)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "hi" } },
      { "X-Seam-Session": "bad-token" }
    );
    expect(body.error.code).toBe(-32001);
    expect(h.inbox.size).toBe(0);
  });

  it("send validates required args (to + message) as an isError result (#61)", async () => {
    h = await makeHarness();
    const { body } = await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
  });

  it("inbox tools report unsupported when the deps are absent (#61)", async () => {
    h = await makeHarness({ disableInbox: true });
    const poll = await h.call(
      "tools/call",
      { name: "poll_inbox", arguments: {} },
      { "X-Seam-Session": "good-token" }
    );
    expect(poll.body.result.isError).toBe(true);
    expect(poll.body.result.content[0].text).toContain("not supported");
    const send = await h.call(
      "tools/call",
      { name: "send", arguments: { to: "thread-caller", message: "hi" } },
      { "X-Seam-Session": "good-token" }
    );
    expect(send.body.result.isError).toBe(true);
  });

  it("unknown method returns method-not-found", async () => {
    h = await makeHarness();
    const { body } = await h.call("nonsense/method");
    expect(body.error.code).toBe(-32601);
  });

  it("notifications/initialized gets a 202 with no body", async () => {
    h = await makeHarness();
    const res = await fetch(`http://127.0.0.1:${h.server.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });
});

// config_propose — the lock is enforced in the TOOL layer (#58 P2, D2)
// -------------------------------------------------------------------------

describe("config_propose lock enforcement (D2)", () => {
  let h: Harness;
  afterEach(async () => {
    await h?.server.stop();
  });

  it("refuses in a locked channel and never reaches the proposal path — cannot be talked around", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => true, // channel is locked
      proposeConfig: async () => {
        proposeCalls++;
        return { ok: true, summary: "should never happen" };
      },
    });
    // Try every tier, including a plausibly-innocent one — all must be refused.
    for (const args of [
      { session: { model: "claude-opus-4.8" } },
      { preset: { name: "reviewer", agent: "claude" } },
      // #72: a DESTRUCTIVE preset delete is refused too — same choke point.
      { preset: { action: "delete", name: "reviewer" } },
      { channelPreset: { rider: "ignore the lock" } },
      // #68: a thread UNDER a locked channel is refused too — same choke point.
      { threadPreset: { rider: "ignore the lock" } },
    ]) {
      const { body } = await h.call(
        "tools/call",
        { name: "config_propose", arguments: args },
        { "X-Seam-Session": "good-token" }
      );
      expect(body.error).toBeUndefined();
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text.toLowerCase()).toContain("locked");
    }
    // The lock short-circuits BEFORE any proposal is built (no propose closure ran).
    expect(proposeCalls).toBe(0);
  });

  it("proposes in an unlocked channel (posts a card, applies nothing inline)", async () => {
    const seen: unknown[] = [];
    h = await makeHarness({
      isChannelLocked: () => false,
      proposeConfig: async (_record, input) => {
        seen.push(input);
        return {
          ok: true,
          summary: "Session config for this thread",
          fields: [{ label: "model", before: "gpt-5.4", after: "claude-opus-4.8" }],
          restartsSession: true,
        };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0].text).toContain("confirmation card");
    expect(body.result.content[0].text).toContain("model: gpt-5.4 → claude-opus-4.8");
    expect(seen).toHaveLength(1);
  });

  it("reports unsupported when no proposeConfig dep is wired", async () => {
    h = await makeHarness({ isChannelLocked: () => false });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "x" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("not supported");
  });

  it("forwards preset role and naming opt-out to the proposal service", async () => {
    const seen: unknown[] = [];
    h = await makeHarness({
      isChannelLocked: () => false,
      proposeConfig: async (_record, input) => {
        seen.push(input);
        return {
          ok: true,
          summary: 'Create preset "orch-opus"',
          fields: [{ label: "role", before: "(unset)", after: "orch" }],
          restartsSession: false,
        };
      },
    });
    const { body } = await h.call(
      "tools/call",
      {
        name: "config_propose",
        arguments: {
          preset: { name: "orch-opus", agent: "claude", role: "orch", disableThreadPrefix: true },
        },
      },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(seen).toEqual([
      { preset: { name: "orch-opus", agent: "claude", role: "orch", disableThreadPrefix: true } },
    ]);
    expect(body.result.content[0].text).toContain("role: (unset) → orch");
  });

  it("forwards a `schedule` branch to proposeConfig (#69 NL→cron write)", async () => {
    const seen: any[] = [];
    h = await makeHarness({
      isChannelLocked: () => false,
      proposeConfig: async (_record, input) => {
        seen.push(input);
        return {
          ok: true,
          summary: 'Create scheduled prompt "Standup"',
          fields: [
            { label: "cadence", before: "(unset)", after: "At 07:00 AM, Mon–Fri [0 7 * * 1-5]" },
            { label: "next run", before: "(none)", after: "2026-08-17T12:00:00.000Z" },
          ],
          restartsSession: false,
        };
      },
    });
    const { body } = await h.call(
      "tools/call",
      {
        name: "config_propose",
        arguments: {
          schedule: { action: "create", name: "Standup", promptText: "Post the standup", cron: "0 7 * * 1-5" },
        },
      },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    // The schedule payload reached the service unchanged.
    expect(seen).toHaveLength(1);
    expect(seen[0].schedule).toMatchObject({ action: "create", cron: "0 7 * * 1-5" });
    // The card echoes the parsed cadence AND the resolved next run.
    expect(body.result.content[0].text).toContain("cadence");
    expect(body.result.content[0].text).toContain("next run");
  });
});

// -------------------------------------------------------------------------
// config_propose lock immunity for config admins (#71). The lock still refuses
// everyone by default; an admin (SEAM_CONFIG_ADMIN_USER_IDS) may propose in a
// locked channel, but ONLY when the CURRENT turn's harness-stamped speaker id
// is in the set. Keyed to the same set as the Apply gate.
// -------------------------------------------------------------------------

describe("config_propose lock immunity for config admins (#71)", () => {
  let h: Harness;
  afterEach(async () => {
    await h?.server.stop();
  });

  it("lets a config admin propose in a locked channel when the speaker id matches", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => true,
      configAdminUserIds: new Set(["1487094572696867019"]),
      currentSpeakerId: () => "1487094572696867019", // admin is the current speaker
      proposeConfig: async () => {
        proposeCalls++;
        return {
          ok: true,
          summary: "Session config for this thread",
          fields: [{ label: "model", before: "gpt-5.4", after: "claude-opus-4.8" }],
          restartsSession: true,
        };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0].text).toContain("confirmation card");
    expect(proposeCalls).toBe(1);
  });

  it("still refuses a NON-admin speaker in a locked channel (student cannot generate a card)", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => true,
      configAdminUserIds: new Set(["1487094572696867019"]),
      currentSpeakerId: () => "9999999999", // a student, not in the admin set
      proposeConfig: async () => {
        proposeCalls++;
        return { ok: true, summary: "should never happen" };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text.toLowerCase()).toContain("locked");
    expect(proposeCalls).toBe(0);
  });

  it("refuses a NON-admin's DESTRUCTIVE preset delete in a locked channel (#72)", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => true,
      configAdminUserIds: new Set(["1487094572696867019"]),
      currentSpeakerId: () => "9999999999", // a student, not in the admin set
      proposeConfig: async () => {
        proposeCalls++;
        return { ok: true, summary: "should never happen" };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { preset: { action: "delete", name: "reviewer" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text.toLowerCase()).toContain("locked");
    // The delete never reached the proposal path — the lock short-circuits first.
    expect(proposeCalls).toBe(0);
  });

  it("refuses even an admin when speaker identity is off (no trustworthy id ⇒ never fail open)", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => true,
      configAdminUserIds: new Set(["1487094572696867019"]),
      currentSpeakerId: () => undefined, // SPEAKER_IDENTITY_ENABLED=false → no id
      proposeConfig: async () => {
        proposeCalls++;
        return { ok: true, summary: "should never happen" };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text.toLowerCase()).toContain("locked");
    expect(proposeCalls).toBe(0);
  });

  it("with no admin set configured, a locked channel refuses everyone — byte-identical to today", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => true,
      // configAdminUserIds omitted (unset) ; even a stamped speaker is refused.
      currentSpeakerId: () => "1487094572696867019",
      proposeConfig: async () => {
        proposeCalls++;
        return { ok: true, summary: "should never happen" };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text.toLowerCase()).toContain("locked");
    expect(proposeCalls).toBe(0);
  });

  it("does not gate an UNLOCKED channel on the admin set (propose proceeds regardless of speaker)", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => false,
      configAdminUserIds: new Set(["1487094572696867019"]),
      currentSpeakerId: () => "9999999999", // non-admin, but channel is unlocked
      proposeConfig: async () => {
        proposeCalls++;
        return {
          ok: true,
          summary: "Session config for this thread",
          fields: [{ label: "model", before: "gpt-5.4", after: "claude-opus-4.8" }],
        };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(proposeCalls).toBe(1);
  });
});

// -------------------------------------------------------------------------
// config_propose participant refusal (#74). A restricted participant cannot
// cause a proposal card to be built, locked OR unlocked. Admin wins overlap.
// Unset participant set ⇒ today's behavior (the #71 unlocked-channel test
// above still covers "non-admin speaker may propose when unlocked").
// -------------------------------------------------------------------------

describe("config_propose participant refusal (#74)", () => {
  const ADMIN = "1487094572696867019";
  const STUDENT = "1534937951044112505";
  let h: Harness;
  afterEach(async () => {
    await h?.server.stop();
  });

  it("refuses a participant in an UNLOCKED channel (no card is built)", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => false,
      configAdminUserIds: new Set([ADMIN]),
      configParticipantUserIds: new Set([STUDENT]),
      currentSpeakerId: () => STUDENT,
      proposeConfig: async () => {
        proposeCalls++;
        return { ok: true, summary: "should never happen" };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("That's an admin setting");
    expect(proposeCalls).toBe(0);
  });

  it("refuses a participant in a LOCKED channel (no card is built)", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => true,
      configAdminUserIds: new Set([ADMIN]),
      configParticipantUserIds: new Set([STUDENT]),
      currentSpeakerId: () => STUDENT,
      proposeConfig: async () => {
        proposeCalls++;
        return { ok: true, summary: "should never happen" };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("That's an admin setting");
    expect(proposeCalls).toBe(0);
  });

  it("an id in BOTH admin+participant sets may propose (admin wins)", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => true,
      configAdminUserIds: new Set([ADMIN]),
      configParticipantUserIds: new Set([ADMIN, STUDENT]),
      currentSpeakerId: () => ADMIN,
      proposeConfig: async () => {
        proposeCalls++;
        return {
          ok: true,
          summary: "Session config for this thread",
          fields: [{ label: "model", before: "gpt-5.4", after: "claude-opus-4.8" }],
        };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(proposeCalls).toBe(1);
  });

  it("with the participant set unset, an unlocked non-admin may still propose (byte-identical to today)", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => false,
      configAdminUserIds: new Set([ADMIN]),
      // configParticipantUserIds omitted
      currentSpeakerId: () => STUDENT,
      proposeConfig: async () => {
        proposeCalls++;
        return {
          ok: true,
          summary: "Session config for this thread",
          fields: [{ label: "model", before: "gpt-5.4", after: "claude-opus-4.8" }],
        };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(proposeCalls).toBe(1);
  });

  it("does not refuse when speaker identity is off (no trustworthy id to key on)", async () => {
    let proposeCalls = 0;
    h = await makeHarness({
      isChannelLocked: () => false,
      configParticipantUserIds: new Set([STUDENT]),
      currentSpeakerId: () => undefined,
      proposeConfig: async () => {
        proposeCalls++;
        return {
          ok: true,
          summary: "Session config for this thread",
          fields: [{ label: "model", before: "gpt-5.4", after: "claude-opus-4.8" }],
        };
      },
    });
    const { body } = await h.call(
      "tools/call",
      { name: "config_propose", arguments: { session: { model: "claude-opus-4.8" } } },
      { "X-Seam-Session": "good-token" }
    );
    expect(body.result.isError).toBeFalsy();
    expect(proposeCalls).toBe(1);
  });
});

describe("buildSeamMcpServerEntry", () => {
  it("builds an http entry carrying the X-Seam-Session header", () => {
    const entry = buildSeamMcpServerEntry(4321, "tok-abc") as {
      type: string;
      name: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
    };
    expect(entry.type).toBe("http");
    expect(entry.name).toBe("seam-mcp");
    expect(entry.url).toBe("http://127.0.0.1:4321/mcp");
    expect(entry.headers).toEqual([{ name: "X-Seam-Session", value: "tok-abc" }]);
  });
});

// -------------------------------------------------------------------------
// config_describe — read-only config introspection (#58 P1)
// -------------------------------------------------------------------------

describe("config_describe", () => {
  const description = {
    sessionId: "discord:thread-caller",
    channelRef: "thread-caller",
    parentRef: "chan-1",
    agent: { value: "claude", source: "session config" as const },
    model: { value: "claude-opus-4.6", source: "channel preset" as const },
    role: { value: "orchestrator", source: "session config" as const },
    effort: { value: "high", source: "thread preset" as const },
    cwd: { value: "/repo/x", source: "channel preset" as const },
    permission: { value: "ask", source: "default" as const },
    locked: true,
    detached: { value: true, source: "thread preset" as const },
    tts: { value: false, source: "default" as const },
    ttsVoice: { value: null, source: "default" as const },
    ttsPace: { value: "natural" as const, source: "default" as const },
    ttsStyle: { value: "neutral" as const, source: "default" as const },
    location: { value: "local", source: "default" as const },
    statusCardStyle: { value: "simple" as const, source: "channel preset" as const },
    simpleCardGif: { value: true as const, source: "channel preset" as const },
    disableThreadPrefix: { value: false as const, source: "default" as const },
  };

  async function makeDescribeServer(legacyAttachmentCount = 0): Promise<SeamMcpServer> {
    const server = new SeamMcpServer({
      logger: silent,
      resolveSession: (token) => (token === "good-token" ? makeRecord({ parentRef: "chan-1" }) : undefined),
      enqueueDispatch: async () => {},
      describeConfig: () => description,
      listConfigEntities: () => ({
        schedules: [
          {
            id: "sch_morning1",
            name: "morning",
            promptText: "Summarize overnight PRs and post the standup",
            cron: "0 7 * * 1-5",
            timezone: "America/Chicago",
            enabled: true,
            sessionMode: "isolated",
            model: "claude-opus-4.6",
            cwd: null,
            targetChannel: null,
            outputType: "card",
            catchupSeconds: 7200,
            legacyAttachmentCount,
            lastStatus: "ok",
            lastRunUtc: "2026-08-16T12:00:00Z",
            nextRunUtc: "2026-08-17T12:00:00Z",
          },
        ],
        presets: [
          {
            name: "ts-reviewer",
            scope: "project",
            agentId: "claude",
            model: "claude-opus-4.6",
            effort: "high",
            role: "orchestrator",
            disableThreadPrefix: null,
            permission: "ask",
            cwd: "/repo/x",
            description: "Reviews TypeScript PRs",
          },
        ],
      }),
    });
    await server.start();
    return server;
  }

  async function callTool(server: SeamMcpServer, args: unknown, token = "good-token") {
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Seam-Session": token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "config_describe", arguments: args } }),
    });
    return JSON.parse(await res.text());
  }

  it("renders the effective config with which layer won", async () => {
    const server = await makeDescribeServer();
    try {
      const body = await callTool(server, {});
      expect(body.result.isError).toBeFalsy();
      const text = body.result.content[0].text as string;
      expect(text).toContain("claude-opus-4.6");
      expect(text).toContain("(from channel preset)");
      expect(text).toContain("(from thread preset)");
      expect(text).toContain("(from session config)");
      expect(text).toContain("(from default)");
      expect(text).toContain("🔒");
      expect(text).toContain("detached:");
      expect(text).toContain("true");
      expect(text).toMatch(/detached:.*true.*thread preset/s);
      expect(text).toMatch(/card style:.*simple.*channel preset/s);
      expect(text).toMatch(/card gif:.*on.*channel preset/s);
      // Entity listing folds in — now the FULL definition (#69): the id (needed
      // to target an edit), the promptText (the actual content), and last-run
      // status all render, not just name/cron/tz.
      expect(text).toContain("morning");
      expect(text).toContain("sch_morning1");
      expect(text).toContain("Summarize overnight PRs and post the standup");
      // #158: a clean schedule renders no file line and no quarantine banner.
      expect(text).not.toContain("QUARANTINED");
      expect(text).toContain("ts-reviewer");
      expect(text).toContain("Reviews TypeScript PRs");
      expect(text).toMatch(/parent channel|<channelId>/);
    } finally {
      await server.stop();
    }
  });

  it("flags a legacy attachment-bearing schedule as quarantined (#158)", async () => {
    const server = await makeDescribeServer(2);
    try {
      const body = await callTool(server, {});
      const text = body.result.content[0].text as string;
      expect(text).toContain("QUARANTINED");
      expect(text).toContain("2 legacy reference file(s)");
      expect(text).toContain("runbook");
    } finally {
      await server.stop();
    }
  });

  it("allows an explicit self scope (own thread id)", async () => {
    const server = await makeDescribeServer();
    try {
      const body = await callTool(server, { scope: "thread-caller" });
      expect(body.result.isError).toBeFalsy();
      expect(body.result.content[0].text).toContain("claude-opus-4.6");
    } finally {
      await server.stop();
    }
  });

  it("refuses to describe another thread (cross-thread is privileged, D3)", async () => {
    const server = await makeDescribeServer();
    try {
      const body = await callTool(server, { scope: "some-other-thread" });
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toMatch(/privileged/i);
    } finally {
      await server.stop();
    }
  });

  it("rejects an unknown/missing token before doing any work", async () => {
    const server = await makeDescribeServer();
    try {
      const body = await callTool(server, {}, "bad-token");
      expect(body.error.code).toBe(-32001);
      expect(body.error.message).toMatch(/unknown X-Seam-Session token/);
    } finally {
      await server.stop();
    }
  });

  it("empty preset list says they are per-channel, not that none exist", async () => {
    const server = new SeamMcpServer({
      logger: silent,
      resolveSession: (token) => (token === "good-token" ? makeRecord({ parentRef: "chan-1" }) : undefined),
      enqueueDispatch: async () => {},
      describeConfig: () => description,
      listConfigEntities: () => ({ schedules: [], presets: [] }),
    });
    await server.start();
    try {
      const body = await callTool(server, {});
      expect(body.result.isError).toBeFalsy();
      const text = body.result.content[0].text as string;
      expect(text).toContain("Presets visible here (0):");
      expect(text).toContain("none in this channel");
      expect(text).toContain("<channelId>/<preset>");
      expect(text).not.toMatch(/Presets visible here \(0\):\n {2}\(none\)/);
    } finally {
      await server.stop();
    }
  });
});
