import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { AgentAdapter } from "@seam/adapters";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { localBridgeHub, localBridgeWiring } from "./local-bridge-fixture.js";
import { visualConfig } from "./plugin-card-visuals-fixture.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks(); });

// Saved config says fixture-model/low; `preset` says preset-model/high.
async function fixture(location: string, preset?: "thread" | "channel") {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "seam-thread-compact-"));
    cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
    fs.writeFileSync(path.join(cwd, "compact.md"), "Summarize the entire conversation.");
    const store = new SessionStore(path.join(cwd, "seam.db"));
    cleanups.push(() => store.close());
    const logger = pino({ level: "silent" }) as any;
    const prompts: Array<{ sessionId: string; prompt: Array<{ text?: string }> }> = [];
    const launches: any[] = [];
    const calls: Array<{ method: "new" | "load" | "set"; sessionId: string; value?: unknown }> = [];
    const hooks: { summarizing?: () => void } = {};
    const options = (current: string) => [{
      id: "model", name: "Model", type: "select" as const, currentValue: current,
      options: ["fixture-model", "preset-model"].map(value => ({ value, name: value })),
    }];
    let sequence = 0;
    const profile = {
      id: "claude", displayName: "Claude fixture", defaultModel: "fixture-model",
      staticModels: [{ modelId: "fixture-model", name: "Fixture", contextLimit: 200_000 },
        { modelId: "preset-model", name: "Preset", contextLimit: 100_000 }],
      effort: { mechanism: "meta", levels: ["low", "high"] },
      newSessionMeta: (_model?: string, effort?: string) => effort ? { fixtureEffort: effort } : {},
      spawn() { throw new Error("controller profile spawn must never run"); },
      sessionManager: {
        listSessions: async () => [], getTranscript: async () => "human: retain this context",
        cloneSession: async () => {}, deleteSession: async () => {},
      },
    } as unknown as AgentAdapter;
    const wiring = localBridgeWiring(params => {
      launches.push(params);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        killed: false, exitCode: null, signalCode: null,
        kill() { this.killed = true; this.emit("exit", 0, null); this.emit("close", 0, null); return true; },
      });
      const sessionId = `compact-${++sequence}`;
      agent({ name: "thread-compaction-fixture" })
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }))
        .onRequest(methods.agent.session.new, ({ params }) => {
          calls.push({ method: "new", sessionId, value: (params._meta as any)?.fixtureEffort });
          return { sessionId, configOptions: options("fixture-model") };
        })
        .onRequest(methods.agent.session.load, ({ params }) => {
          calls.push({ method: "load", sessionId: params.sessionId, value: (params._meta as any)?.fixtureEffort });
          return { configOptions: options("fixture-model") };
        })
        .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
          calls.push({ method: "set", sessionId: params.sessionId, value: params.value });
          return { configOptions: options(String(params.value)) };
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
          prompts.push(params as any);
          if (prompts.length === 1) hooks.summarizing?.();
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture summary" },
            },
          });
          return { stopReason: "end_turn" };
        })
        .onNotification(methods.agent.session.cancel, () => {})
        .connect(ndJsonStream(Writable.toWeb(child.stdout) as WritableStream<Uint8Array>, Readable.toWeb(child.stdin) as ReadableStream<Uint8Array>));
      return child as any;
    });
    const pin = { model: { value: "preset-model" }, effort: { value: "high" } };
    const threadPresets = new Map([["thread", { location, ...(preset === "thread" ? pin : {}) }]]);
    const channelPresets = new Map(preset === "channel" ? [["parent", pin]] : []);
    const catalog = fixtureModelCatalog([profile]);
    const router = new SessionRouter({
      store, logger, profiles: [profile], modelCatalog: catalog, defaultAgentId: profile.id,
      defaultModel: profile.defaultModel, defaultCwd: cwd, threadPresets, channelPresets,
      seamMcp: wiring,
    });
    const record = router.ensureSessionRecord({
      platform: "discord", channelRef: "thread", parentRef: "parent", cwd,
    });
    store.upsert({ ...record, acpSessionId: "original-preserved",
      configJson: JSON.stringify({ model: "fixture-model", reasoningEffort: "low" }) },
      { source: "fixture", cause: "set provider binding for test" });
    const hub = localBridgeHub([profile], cwd, wiring);
    const localGet = hub.get.bind(hub);
    hub.get = () => localGet("local");
    hub.isBridgeReady = id => id === location;
    const orch = new Orchestrator({
      store, router, logger, modelCatalog: catalog, renderer: discordRenderer,
      config: { ...visualConfig, DATA_DIR: cwd, REPOS_ROOT: cwd, TURN_TIMEOUT_SECONDS: 15,
        REPO_EMOJIS: new Map(), channelPresets, threadPresets, bridgePresets: new Map() } as any,
      adapter: { fetchThreadMessages: async () => [
        { authorIsBot: false, authorName: "Jesse", text: "retain this human context" },
        { authorIsBot: true, text: "retain this agent context" },
      ] } as any,
    });
    orch.setBridgeHub(hub);
    return { cwd, store, router, orch, record, prompts, launches, calls, hooks, threadPresets };
}

describe("Discord thread reconstruction uses one bridge path", () => {
  it.each(["local", "remote-645"])("sends the transcript inline on %s, then seeds the replacement session there", async location => {
    const { cwd, store, orch, record, prompts, launches } = await fixture(location);
    const result = await (orch as any).compactSessionFromThread({ platform: "discord", id: "thread" }, store.get(record.id));
    expect(result).toEqual({ newSessionId: "compact-2", summary: "fixture summary" });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]!.prompt.map(part => part.text).join("")).toContain(
      "Conversation Transcript:\nHuman (Jesse): retain this human context\nAgent: retain this agent context");
    expect(prompts[0]!.prompt.map(part => part.text).join("")).not.toMatch(/read.*file|transcript\.txt/i);
    expect(prompts[1]!.prompt.map(part => part.text).join("")).toContain("fixture summary");
    expect(launches).toHaveLength(2);
    expect(launches.every(params => params.agentId === "claude" && params.cwd === cwd)).toBe(true);
    expect(store.get(record.id)?.acpSessionId).toBe("compact-2");
  }, 15_000);
});

describe.each(["thread", "channel"] as const)("seeding under a %s preset that differs from the saved config", preset => {
  it.each(["Compact from Thread", "Compact", "Import"] as const)(
    "%s seeds on the preset model and effort, and the next message loads that session", async action => {
      const { cwd, store, router, orch, record, calls } = await fixture("local", preset);
      const profile = router.getProfile("claude", "local")!;
      const actions = (orch as any).makeSessionActions(store.get(record.id), profile, profile.sessionManager,
        { agentId: "claude", location: "local" }, cwd);
      // Only the seeding step is under test; the analysis pipeline has its own coverage.
      (orch as any).buildDefaultCompactionSeed = async () => ({ seed: "SEED", keptTurns: 1, summarizedTurns: 0, pinnedCount: 0 });

      if (action === "Compact from Thread") await actions.compactFromThread({ platform: "discord", id: "thread" });
      else if (action === "Compact") await actions.compact("original-preserved", "original-preserved");
      else await actions.import("original-preserved", cwd, "fixture-model", async () => {});

      const seeded = store.get(record.id)!.acpSessionId;
      expect(seeded).not.toBe("original-preserved");
      const forSeeded = () => calls.filter(call => call.sessionId === seeded).map(call => [call.method, call.value]);
      expect(forSeeded()).toEqual([["new", "high"], ["set", "preset-model"]]);

      const sessionsCreated = calls.filter(call => call.method === "new").length;
      const runtime = await router.getOrStartRuntime(store.get(record.id)!);
      expect(runtime.getSessionInfo()?.sessionId).toBe(seeded);
      expect(forSeeded().slice(2)).toEqual([["load", "high"], ["set", "preset-model"]]);
      expect(calls.filter(call => call.method === "new")).toHaveLength(sessionsCreated);
      await router.disposeAll();
    }, 15_000);
});

describe.each(["Compact from Thread", "Import"] as const)("%s from a card opened earlier (#1295)", action => {
  async function opened() {
    const h = await fixture("local");
    const profile = h.router.getProfile("claude", "local")!;
    // The card holds its own copy of the record from here on.
    const actions = (h.orch as any).makeSessionActions(h.store.get(h.record.id), profile, profile.sessionManager,
      { agentId: "claude", location: "local" }, h.cwd);
    const run = () => action === "Import"
      ? actions.import("original-preserved", h.cwd, "fixture-model", async () => {})
      : actions.compactFromThread({ platform: "discord", id: "thread" });
    const save = (patch: Partial<SessionRecord>, config: object) => {
      const now = h.store.get(h.record.id)!;
      h.store.upsert({ ...now, ...patch, configJson: JSON.stringify({ ...h.store.readConfig(now), ...config }) });
    };
    const moveTo = (name: string) => {
      const folder = path.join(h.cwd, name);
      fs.mkdirSync(folder);
      save({ repoPath: folder }, { sessionCwdExplicit: true });
      return folder;
    };
    return { ...h, run, save, moveTo };
  }

  it("keeps a setting saved while it ran", async () => {
    const h = await opened();
    h.hooks.summarizing = () => h.save({}, { role: "qa" });
    await h.run();
    const after = h.store.get(h.record.id)!;
    expect(after.acpSessionId).not.toBe("original-preserved");
    expect(h.store.readConfig(after).role).toBe("qa");
    await h.router.disposeAll();
  }, 15_000);

  it.each(["agent", "host", "folder"])("leaves the new conversation unattached when the %s changed while it ran", async changed => {
    const h = await opened();
    let folder: string | undefined;
    h.hooks.summarizing = () => {
      if (changed === "agent") h.save({ agentId: "codex" }, {});
      else if (changed === "host") h.threadPresets.set("thread", { location: "elsewhere" });
      else folder = h.moveTo("newer");
    };
    await expect(h.run()).rejects.toThrow("was not attached");
    const after = h.store.get(h.record.id)!;
    expect(after.acpSessionId).toBe("original-preserved");
    if (changed === "agent") expect(after.agentId).toBe("codex");
    if (changed === "folder") expect(after.repoPath).toBe(folder);
    await h.router.disposeAll();
  }, 15_000);

  it.runIf(action === "Compact from Thread")("runs in a folder chosen after the card opened", async () => {
    const h = await opened();
    const folder = h.moveTo("chosen-later");
    await h.run();
    expect(h.launches.map(params => params.cwd)).toEqual([folder, folder]);
    expect(h.store.get(h.record.id)).toMatchObject({ repoPath: folder });
    expect(h.store.get(h.record.id)!.acpSessionId).not.toBe("original-preserved");
    await h.router.disposeAll();
  }, 15_000);
});
