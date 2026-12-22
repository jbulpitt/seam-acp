/**
 * PR4 / D9 / D10 / #84 remainder / #86 — location binding.
 *
 * Default location is local; binding round-trips presets + audit;
 * markSessionBridge is called on start when location is a bridge id;
 * threads() includes agentId@location.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pino } from "pino";
import type { AgentAdapter } from "@seam/adapters";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { scanWorkspaces } from "@seam/adapters";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SeamTokenRegistry } from "../packages/core/src/core/mcp/token-registry.js";
import {
  formatAgentAtLocation,
  listAgentLocationChoices,
  listHosts,
  parseAgentAtLocation,
  parseDispatchWorker,
} from "../packages/core/src/core/location.js";
import { resolveThreadLocation } from "../packages/core/src/config.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import type { SessionRecord, SessionConfigState } from "../packages/core/src/core/types.js";
import type { SessionStore } from "../packages/core/src/core/session-store.js";
import type { ThreadPreset, BridgeHostConfig } from "../packages/core/src/config.js";

const silent = pino({ level: "silent" }) as unknown as Logger;

function stubProfile(id: string, spawnCalls: unknown[]): AgentAdapter {
  return {
    id,
    displayName: id,
    defaultModel: id,
    spawn(model?: string, effort?: string, mcpServers = []) {
      spawnCalls.push({ model, effort, mcpServers });
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      return Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        killed: false,
        kill() {},
      });
    },
  } as unknown as AgentAdapter;
}

function stubStore(): SessionStore {
  return {
    needsAgyIdentityRebuild: () => false,
    lookupAgentChannelRestriction: () => ({ state: "absent" as const }),
    readConfig: (record: SessionRecord): SessionConfigState => {
      if (!record.configJson) return {};
      try {
        return JSON.parse(record.configJson) as SessionConfigState;
      } catch {
        return {};
      }
    },
  } as unknown as SessionStore;
}

function makeRecord(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "discord:thread-1",
    platform: "discord",
    channelRef: "thread-1",
    parentRef: "chan-1",
    agentId: "claude",
    acpSessionId: "",
    repoPath: "/repo",
    configJson: JSON.stringify({ model: "opus" } satisfies SessionConfigState),
    createdUtc: "2026-01-01T00:00:00Z",
    updatedUtc: "2026-01-01T00:00:00Z",
    ...over,
  };
}

describe("default location is local (#86)", () => {
  it("resolveThreadLocation and describeConfig default to local when omitted", () => {
    expect(resolveThreadLocation({ threadPresets: new Map() }, "thread-1")).toBe("local");
    const router = new SessionRouter({
      logger: silent,
      store: stubStore(),
      profiles: [stubProfile("claude", [])],
      modelCatalog: fixtureModelCatalog([stubProfile("claude", [])]),
      defaultAgentId: "claude",
      defaultModel: "opus",
      threadPresets: new Map(),
    });
    const d = router.describeConfig(makeRecord());
    expect(d.location).toEqual({ value: "local", source: "default" });
  });

  it("describeConfig sources location from the thread preset", () => {
    const threadPresets = new Map<string, ThreadPreset>([["thread-1", { location: "mac" }]]);
    const router = new SessionRouter({
      logger: silent,
      store: stubStore(),
      profiles: [stubProfile("claude", [])],
      modelCatalog: fixtureModelCatalog([stubProfile("claude", [])]),
      defaultAgentId: "claude",
      defaultModel: "opus",
      threadPresets,
    });
    expect(router.describeConfig(makeRecord()).location).toEqual({
      value: "mac",
      source: "thread preset",
    });
  });
});

describe("markSessionBridge is called on start when location is a bridge id (#84)", () => {
  it("plans a remote-only advertised agent without a controller-local profile", () => {
    const remote = stubProfile("remote-grok", []);
    const catalog = fixtureModelCatalog([remote]);
    const lookup = catalog.lookup.bind(catalog);
    catalog.lookup = binding => {
      const found = lookup(binding);
      return binding.location === "mac" ? found : { ...found, state: "warming", snapshot: null };
    };
    const threadPresets = new Map<string, ThreadPreset>([["thread-1", { location: "mac" }]]);
    const router = new SessionRouter({
      logger: silent,
      store: stubStore(),
      profiles: [],
      modelCatalog: catalog,
      defaultAgentId: "remote-grok",
      defaultModel: "remote-grok",
      threadPresets,
      bindSessionLocation: () => {},
      seamMcp: {
        registry: new SeamTokenRegistry(),
        getPort: () => undefined,
        isBridgeSession: () => true,
        muxForLocation: () => ({}) as any,
      },
    });
    const plan = router.planRuntimeSpawn(makeRecord({
      agentId: "remote-grok",
      configJson: JSON.stringify({ model: "remote-grok" }),
    }));
    expect(plan).toMatchObject({
      agentId: "remote-grok",
      model: "remote-grok",
      profile: { id: "remote-grok" },
    });
    expect(router.getProfile("remote-grok", "mac")?.id).toBe("remote-grok");
    expect(router.getProfile("remote-grok", "local")).toBeUndefined();
  });

  it("binds the session to the thread-preset location before planning remote spawn", () => {
    const marked: Array<{ sessionId: string; location: string }> = [];
    const sessionBridge = new Map<string, string>();
    const localSpawnCalls: unknown[] = [];
    const threadPresets = new Map<string, ThreadPreset>([["thread-1", { location: "mac" }]]);
    const registry = new SeamTokenRegistry();
    const router = new SessionRouter({
      logger: silent,
      store: stubStore(),
      profiles: [stubProfile("claude", localSpawnCalls)],
      modelCatalog: fixtureModelCatalog([stubProfile("claude", [])]),
      defaultAgentId: "claude",
      defaultModel: "opus",
      threadPresets,
      bindSessionLocation: (sessionId, location) => {
        marked.push({ sessionId, location });
        sessionBridge.set(sessionId, location);
      },
      seamMcp: {
        registry,
        getPort: () => 18765,
        isBridgeSession: (sessionId) => sessionBridge.has(sessionId),
        muxForLocation: () => undefined,
      },
    });

    const record = makeRecord();
    expect(() => router.planRuntimeSpawn(record)).toThrow(/not connected/);
    expect(marked).toEqual([{ sessionId: "discord:thread-1", location: "mac" }]);
    expect(sessionBridge.get("discord:thread-1")).toBe("mac");
    expect(localSpawnCalls).toHaveLength(0);
  });

  it("binds a local thread and spawns it through the local bridge", async () => {
    const marked: Array<{ sessionId: string; location: string }> = [];
    const localSpawnCalls: unknown[] = [];
    const registry = new SeamTokenRegistry();
    const router = new SessionRouter({
      logger: silent,
      store: stubStore(),
      profiles: [stubProfile("claude", localSpawnCalls)],
      modelCatalog: fixtureModelCatalog([stubProfile("claude", [])]),
      defaultAgentId: "claude",
      defaultModel: "opus",
      threadPresets: new Map(),
      seamMcp: {
        registry,
        getPort: () => 18765,
        isBridgeSession: () => true,
        bindSessionLocation: (sessionId, location) => {
          marked.push({ sessionId, location });
        },
        muxForLocation: () => ({
          spawn: () => Object.assign(new EventEmitter(), {
            slot: 1,
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill() {},
          }),
          rpc: async () => ({ projectMcpInjection: true }),
          releaseStdin() {},
        }),
      },
    });
    const plan = router.planRuntimeSpawn(makeRecord());
    expect(marked).toEqual([{ sessionId: "discord:thread-1", location: "local" }]);
    await plan.spawnChild(plan.model, plan.effort);
    expect(localSpawnCalls).toHaveLength(0);
    expect(plan.mcpServers).toEqual([expect.objectContaining({ name: "seam-mcp", type: "http" })]);
  });
});

describe("threads() includes @location (#84)", () => {
  it("formats agentId@location with host emoji", () => {
    expect(formatAgentAtLocation("claude", "mac")).toBe("claude@mac");
    expect(formatAgentAtLocation("claude", undefined)).toBe("claude@local");
  });

  it("parseDispatchWorker splits agentId@location and snowflake threads", () => {
    expect(parseDispatchWorker("111111111111111111")).toEqual({
      kind: "thread",
      threadId: "111111111111111111",
    });
    expect(parseDispatchWorker("claude@mac")).toEqual({
      kind: "named",
      name: "claude",
      location: "mac",
    });
    expect(parseDispatchWorker("reviewer")).toEqual({ kind: "named", name: "reviewer" });
  });

  it("parseDispatchWorker treats a ref the caller recognises as a thread, never a name@host", () => {
    const known = new Set(["AAA.UUU"]);
    const isThread = (ref: string) => known.has(ref);
    expect(parseDispatchWorker("AAA.UUU", isThread)).toEqual({ kind: "thread", threadId: "AAA.UUU" });
    expect(parseDispatchWorker("AAA.UUU")).toEqual({ kind: "named", name: "AAA.UUU" });
    expect(parseDispatchWorker("reviewer", isThread)).toEqual({ kind: "named", name: "reviewer" });
    expect(parseDispatchWorker("AAA.UUU@mac", () => true)).toEqual({ kind: "named", name: "AAA.UUU", location: "mac" });
  });
});

describe("flattened host-prefixed picker (D10)", () => {
  it("lists every agentId@location prefixed by host emoji", () => {
    const bridges = new Map<string, BridgeHostConfig>([
      [
        "mac",
        {
          id: "mac",
          emoji: "💻",
          shortName: "mac",
          tokenHash: "a".repeat(64),
        },
      ],
    ]);
    const hosts = listHosts({ bridges: bridges.values(), connected: new Set(["local", "mac"]) });
    const choices = listAgentLocationChoices({
      profiles: [
        { id: "claude", displayName: "Claude" },
        { id: "grok", displayName: "Grok" },
      ],
      hosts,
      agentsByHost: new Map([
        ["local", new Set(["claude", "grok"])],
        ["mac", new Set(["claude", "grok"])],
      ]),
    });
    expect(choices.map((c) => c.value)).toEqual([
      "claude@local",
      "grok@local",
      "claude@mac",
      "grok@mac",
    ]);
    expect(choices[0]!.label.startsWith("🏠")).toBe(true);
    expect(choices[2]!.label.startsWith("💻")).toBe(true);
    expect(parseAgentAtLocation(choices[2]!.value)).toEqual({
      agentId: "claude",
      location: "mac",
      explicit: true,
    });
  });

  it("remote hosts only list advertised installed agents", () => {
    const bridges = new Map<string, BridgeHostConfig>([
      [
        "media-server",
        {
          id: "media-server",
          emoji: "🖥️",
          shortName: "media-server",
          tokenHash: "b".repeat(64),
        },
      ],
    ]);
    const hosts = listHosts({
      bridges: bridges.values(),
      connected: new Set(["local", "media-server"]),
    });
    const choices = listAgentLocationChoices({
      profiles: [
        { id: "claude", displayName: "Claude" },
        { id: "copilot", displayName: "Copilot" },
        { id: "grok", displayName: "Grok" },
      ],
      hosts,
      agentsByHost: new Map([
        ["local", new Set(["claude", "copilot", "grok"])],
        ["media-server", new Set(["grok"])],
      ]),
    });
    expect(choices.map((c) => c.value)).toEqual([
      "claude@local",
      "copilot@local",
      "grok@local",
      "grok@media-server",
    ]);
  });

  it("lists an advertised remote-only agent without inventing a local row", () => {
    const hosts = listHosts({
      bridges: [{ id: "gpu", emoji: "🖥️", shortName: "gpu", tokenHash: "d".repeat(64) }],
      connected: new Set(["local", "gpu"]),
    });
    const choices = listAgentLocationChoices({
      profiles: [{ id: "claude", displayName: "Claude" }],
      hosts,
      agentsByHost: new Map([
        ["local", new Set(["claude"])],
        ["gpu", new Set(["remote-zai"])],
      ]),
    });
    expect(choices.map((choice) => choice.value)).toEqual([
      "claude@local",
      "remote-zai@gpu",
    ]);
  });

  it("does not invent VPS agents on a remote host with no inventory", () => {
    const bridges = new Map<string, BridgeHostConfig>([
      ["mac", { id: "mac", tokenHash: "c".repeat(64) }],
    ]);
    const hosts = listHosts({ bridges: bridges.values(), connected: new Set() });
    const choices = listAgentLocationChoices({
      profiles: [{ id: "claude", displayName: "Claude" }],
      hosts,
    });
    expect(choices.map((c) => c.value)).toEqual([]);
  });
});

describe("D11 workspace scan", () => {
  let tmp: string;
  afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("scans the host root for the bridge RPC implementation", () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "seam-ws-"));
    fs.mkdirSync(path.join(tmp, "alpha"));
    fs.mkdirSync(path.join(tmp, "beta"));
    fs.mkdirSync(path.join(tmp, ".hidden"));
    fs.symlinkSync(path.join(tmp, "alpha"), path.join(tmp, "alias"));
    expect(scanWorkspaces(tmp).map((w) => w.name).sort()).toEqual(["alpha", "beta"]);
  });
});
