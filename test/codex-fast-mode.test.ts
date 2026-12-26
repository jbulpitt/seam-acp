import { afterEach, describe, expect, it, vi } from "vitest";
import { makeCodexProfile, type AgentAdapter } from "@seam/adapters";
import { pino } from "pino";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { controllerMetadataAdapter } from "../packages/core/src/agents/controller-metadata.js";
import { checkFastModeEligibility, describeFastModeOutcome, fastModeNeedsFreshSession } from "../packages/core/src/core/fast-mode.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { googleChatStatusPanel } from "../packages/core/src/platforms/google-chat/status-panel.js";
import { testSessionRouter, testSessionStore } from "./helpers/session-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { RuntimeTransition } from "../packages/core/src/core/runtime-transition.js";
import type { ConfigDescription } from "../packages/core/src/core/session-router.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";

const spec = { configId: "fast-mode", onValue: "on", offValue: "off", applicationMode: "live" } as const;
afterEach(() => { vi.unstubAllEnvs(); });

function runtime(optionType: "select" | "boolean" | "missing" = "select", values = ["off", "on"], initial = "off") {
  let current = initial;
  const model = { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-fast",
    options: [{ value: "gpt-fast", name: "gpt-fast" }] };
  const options = () => optionType === "missing" ? [model] : [model, {
    id: "fast-mode", name: "Fast mode", category: "model_config", type: optionType,
    currentValue: optionType === "boolean" ? current !== "off" : current,
    ...(optionType === "select" ? { options: values.map(value => ({ value, name: value })) } : {}),
  }];
  const connection = {
    newSession: vi.fn(async () => ({ sessionId: "codex-existing", configOptions: options(), models: { currentModelId: "gpt-fast", availableModels: [] } })),
    loadSession: vi.fn(async () => ({ sessionId: "codex-existing", configOptions: options(), models: { currentModelId: "gpt-fast", availableModels: [] } })),
    setSessionConfigOption: vi.fn(async (input: { configId: string; value: string | boolean }) => {
      current = input.value === true ? "on" : input.value === false ? "off" : input.value;
      return { configOptions: options() };
    }),
  };
  const rt = new AgentRuntime({ profile: { id: "codex", defaultModel: "gpt-fast", fastMode: spec } as unknown as AgentAdapter,
    logger: pino({ level: "silent" }), spawnFn: () => { throw new Error("not used"); } });
  Object.assign(rt, { connection, promptCapabilities: {} });
  return { rt, connection };
}

describe("Codex Fast wire capability", () => {
  it("declares the direct Codex descriptor, not the reused Ollama profile", () => {
    expect(makeCodexProfile({ defaultModel: "default" }).fastMode).toEqual(spec);
    expect(makeCodexProfile({ id: "ollama-cloud", provider: "ollama-cloud", defaultModel: "qwen" }).fastMode).toBeUndefined();
  });

  it("derives Codex controller metadata without a Claude-only fallback", () => {
    const profile = makeCodexProfile({ defaultModel: "default" });
    expect(controllerMetadataAdapter({ id: "codex", catalog: profile.catalog }).fastMode).toEqual(spec);
  });

  it("does not apply Claude's environment kill switch to Codex", () => {
    expect(checkFastModeEligibility({ requested: true, agentId: "codex", descriptor: spec,
      env: { CLAUDE_CODE_DISABLE_FAST_MODE: "1" } })).toEqual({ ok: true });
  });

  it("requires no fresh ACP session for Codex on/off", () => {
    expect(fastModeNeedsFreshSession({ descriptor: spec, nextFastMode: true, fastModeChanged: true } as never)).toBe(false);
    expect(fastModeNeedsFreshSession({ descriptor: spec, nextFastMode: false, fastModeChanged: true } as never)).toBe(false);
  });

  it("leaves default/off silent", async () => {
    const { rt, connection } = runtime();
    await rt.newSession({ cwd: "/repo" });
    expect(connection.setSessionConfigOption).not.toHaveBeenCalled();
    expect(rt.getFastModeOutcome()).toEqual({ requested: false, applied: false });
  });

  it.each(["select", "boolean"] as const)("applies live on/off with the actual %s wire value, preserving ACP", async type => {
    const { rt, connection } = runtime(type);
    await rt.newSession({ cwd: "/repo" });
    expect(typeof (rt as any).setFastMode).toBe("function");
    await (rt as any).setFastMode(true);
    expect(rt.getFastModeOutcome()).toEqual({ requested: true, applied: true });
    await (rt as any).setFastMode(true);
    await (rt as any).setFastMode(false);
    expect(rt.getFastModeOutcome()).toEqual({ requested: false, applied: false });
    expect(connection.setSessionConfigOption.mock.calls.map(([input]) => [input.configId, input.value]))
      .toEqual([["fast-mode", type === "boolean" ? true : "on"], ["fast-mode", type === "boolean" ? false : "off"]]);
    expect(rt.getSessionInfo()?.sessionId).toBe("codex-existing");
    expect(connection.newSession).toHaveBeenCalledTimes(1);
  });

  it("restores the persisted Codex request on resume without a fresh session", async () => {
    const { rt, connection } = runtime();
    await rt.loadSession({ cwd: "/repo", sessionId: "codex-existing", fastMode: true });
    expect(connection.setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "codex-existing", configId: "fast-mode", value: "on" });
    expect(rt.getFastModeOutcome()).toEqual({ requested: true, applied: true });
    expect(connection.newSession).not.toHaveBeenCalled();
  });

  it("offers Fast only when the live current session advertises it", async () => {
    const { rt, connection } = runtime("missing");
    await rt.newSession({ cwd: "/repo" });
    expect(typeof (rt as any).getFastModeAvailability).toBe("function");
    expect((rt as any).getFastModeAvailability()).toMatchObject({ available: false, reason: expect.stringContaining('"fast-mode"') });
    await expect((rt as any).setFastMode(true)).rejects.toThrow(/live codex\/gpt-fast.*fast-mode/);
    expect(connection.setSessionConfigOption).not.toHaveBeenCalled();
    expect(rt.getSessionInfo()?.sessionId).toBe("codex-existing");
  });

  it("passes the provider's real failure through without retiring context", async () => {
    const { rt, connection } = runtime();
    await rt.newSession({ cwd: "/repo" });
    connection.setSessionConfigOption.mockRejectedValueOnce(new Error("Codex account cannot use fast service tier (403)"));
    expect(typeof (rt as any).setFastMode).toBe("function");
    await expect((rt as any).setFastMode(true)).rejects.toThrow("Codex account cannot use fast service tier (403)");
    expect(rt.getSessionInfo()?.sessionId).toBe("codex-existing");
  });

  it("does not confirm an accepted enable without an echoed state", async () => {
    const { rt, connection } = runtime();
    await rt.newSession({ cwd: "/repo" });
    connection.setSessionConfigOption.mockResolvedValueOnce({} as never);
    expect(typeof (rt as any).setFastMode).toBe("function");
    await expect((rt as any).setFastMode(true)).rejects.toThrow(/did not report/);
    expect(rt.getFastModeOutcome()?.applied).toBeNull();
    await (rt as any).setFastMode(false);
    expect(connection.setSessionConfigOption.mock.calls.map(([input]) => input.value)).toEqual(["on", "off"]);
    expect(rt.getFastModeOutcome()).toEqual({ requested: false, applied: false });
    expect(rt.getSessionInfo()?.sessionId).toBe("codex-existing");
  });

  it("renders the same applied Fast status in Discord and Google Chat", async () => {
    const { rt } = runtime();
    await rt.newSession({ cwd: "/repo", fastMode: true });
    const panel = { state: "Working" as const, repoDisplay: "repo", model: "gpt-fast", action: "thinking", elapsedSeconds: 1,
      fastMode: describeFastModeOutcome(rt.getFastModeOutcome()) };
    expect(discordRenderer.statusPanel(panel).footer).toContain("⚡ fast on");
    expect(googleChatStatusPanel(panel).footer).toContain("⚡ fast on");
  });
});

// codex-acp 2.7.0 offers off/on; 2.17.0 off/fast, and ultrafast on some models.
describe.each([
  [["off", "on"], "on"],
  [["off", "fast"], "fast"],
  [["off", "fast", "ultrafast"], "fast"],
])("Codex Fast offered as %j", (values, on) => {
  it("turns on and off with the advertised value", async () => {
    const { rt, connection } = runtime("select", values);
    await rt.newSession({ cwd: "/repo" });
    expect((rt as any).getFastModeAvailability()).toEqual({ available: true });
    await (rt as any).setFastMode(true);
    expect(rt.getFastModeOutcome()).toEqual({ requested: true, applied: true });
    expect(describeFastModeOutcome(rt.getFastModeOutcome())).toBe("on");
    await (rt as any).setFastMode(false);
    expect(rt.getFastModeOutcome()).toEqual({ requested: false, applied: false });
    expect(connection.setSessionConfigOption.mock.calls.map(([input]) => input.value)).toEqual([on, "off"]);
  });

  it("reads a resumed session that is already on", async () => {
    const kept = runtime("select", values, on);
    await kept.rt.loadSession({ cwd: "/repo", sessionId: "codex-existing", fastMode: true });
    expect(kept.rt.getFastModeOutcome()).toEqual({ requested: true, applied: true });
    expect(kept.connection.setSessionConfigOption).not.toHaveBeenCalled();
    const unasked = runtime("select", values, on);
    await unasked.rt.loadSession({ cwd: "/repo", sessionId: "codex-existing" });
    expect(unasked.connection.setSessionConfigOption.mock.calls.map(([input]) => input.value)).toEqual(["off"]);
  });
});

describe("a Fast option Seam can't map", () => {
  it.each([[["off", "ultrafast"]], [["off", "turbo", "warp"]]])("says what was offered: %j", async values => {
    const { rt, connection } = runtime("select", values);
    await rt.newSession({ cwd: "/repo" });
    await expect((rt as any).setFastMode(true)).rejects.toThrow(`offers ${values.join(", ")} for "fast-mode"`);
    expect(connection.setSessionConfigOption).not.toHaveBeenCalled();
  });
});

// A controller restart attaches the running agent without a session/new or load.
describe("Codex Fast after a re-attach", () => {
  const attached = (...args: Parameters<typeof runtime>) => {
    const made = runtime(...args);
    Object.assign(made.rt, { sessionId: "codex-existing" });
    return made;
  };
  const writes = (connection: ReturnType<typeof runtime>["connection"]) =>
    connection.setSessionConfigOption.mock.calls.map(([input]) => input.value);

  it.each([[["off", "on"], "on"], [["off", "fast"], "fast"]])("writes off and confirms it: %j", async (values, on) => {
    const { rt, connection } = attached("select", values, on);
    await rt.setFastMode(false);
    expect(writes(connection)).toEqual(["off"]);
    expect(rt.getFastModeOutcome()).toEqual({ requested: false, applied: false });
    expect(rt.getConfigCurrentValue("fast-mode")).toBe("off");
  });

  it.each([[["off", "on"], "on"], [["off", "fast"], "fast"]])("turns on: %j", async (values, on) => {
    const { rt, connection } = attached("select", values);
    expect(rt.getFastModeAvailability()).toEqual({ available: true });
    await rt.setFastMode(true);
    expect(writes(connection)).toEqual(["off", on]);
    expect(rt.getFastModeOutcome()).toEqual({ requested: true, applied: true });
  });

  it("turns off on a model without the option", async () => {
    const { rt, connection } = attached("missing");
    await rt.setFastMode(false);
    await rt.setFastMode(false);
    expect(writes(connection)).toEqual(["off", "off"]);
    expect(rt.getFastModeOutcome()).toEqual({ requested: false, applied: false });
    await expect(rt.setFastMode(true)).rejects.toThrow(/fast-mode/);
  });

  it.each([
    ["the write fails", () => Promise.reject(new Error("Codex is gone")), "Codex is gone"],
    ["the reply reports nothing", async () => ({}), "not confirmed off"],
  ])("does not record off when %s", async (_name, reply, message) => {
    const { rt, connection } = attached();
    connection.setSessionConfigOption.mockImplementationOnce(reply as never);
    await expect(rt.setFastMode(false)).rejects.toThrow(message);
    expect(rt.getFastModeOutcome()).toMatchObject({ requested: false, applied: null });
  });
});

describe("Codex configure_thread Fast", () => {
  async function thread(platform: string) {
    const { rt, connection } = runtime();
    await rt.newSession({ cwd: "/repo" });
    const target = { id: `${platform}:target`, platform, channelRef: "target", parentRef: platform === "discord" ? "channel" : null,
      agentId: "codex", acpSessionId: "codex-existing", repoPath: "/repo", configJson: JSON.stringify({ model: "gpt-fast" }),
      createdUtc: "2026-10-14T00:00:00Z", updatedUtc: "2026-10-14T00:00:00Z" } as SessionRecord;
    const saved = { fast: false };
    const bridge = { offline: false };
    const store = testSessionStore({});
    store.upsert(target);
    const profile = { id: "codex", defaultModel: "gpt-fast", fastMode: spec, staticModels: [{ modelId: "gpt-fast", name: "Fast-capable" }],
      effort: { mechanism: "none", levels: [] } } as unknown as AgentAdapter;
    const router = testSessionRouter({
      describeConfig: () => ({ sessionId: target.id, channelRef: target.channelRef, parentRef: target.parentRef,
        agent: { value: "codex", source: "session config" }, model: { value: "gpt-fast", source: "session config" },
        location: { value: "local", source: "default" }, effort: { value: null, source: "default" },
        cwd: { value: "/repo", source: "session config" }, role: { value: null, source: "default" },
        disableThreadPrefix: { value: false, source: "default" }, fastMode: { value: saved.fast, source: "thread preset" },
        fastModeDescriptor: spec } as ConfigDescription),
      getProfile: () => profile,
      getOrStartRuntime: async () => { if (bridge.offline) throw new Error("Remote bridge is offline"); return rt; },
      invalidate: vi.fn(async () => {}), assertAgentAllowedForRecord: () => {},
    });
    const transition = new RuntimeTransition({ store, router, modelCatalog: fixtureModelCatalog([profile]),
      mutation: { applyThreadOverlay: ({ changes }: any) => { if (changes.fastMode !== undefined) saved.fast = changes.fastMode; return { ok: true, message: "ok", auditId: "audit" }; },
        readThreadPresetEntry: () => ({ fastMode: saved.fast }),
        restoreThreadPresetEntry: (_key: string, previous?: { fastMode?: boolean }) => { saved.fast = previous?.fastMode ?? false; return { ok: true }; },
        applySessionConfig: () => ({ ok: true, result: { ok: true, message: "ok", auditId: "audit", fields: [], warnings: [] } }) } as never });
    return { rt, connection, target, store, router, transition, saved, bridge };
  }

  it.each(["discord", "google-chat"])("changes only Fast in a warm %s session and keeps the ACP", async platform => {
    const { rt, connection, target, store, router, transition, saved } = await thread(platform);
    expect(await transition.configure(target, target, { fastMode: true })).toMatchObject({ ok: true, applied: { fastMode: true }, sessionReset: false, runtimeReloaded: false });
    expect(store.get(target.id)?.acpSessionId).toBe("codex-existing");
    expect(rt.getFastModeOutcome()).toEqual({ requested: true, applied: true });
    expect(await transition.configure(target, target, { fastMode: false })).toMatchObject({ ok: true, applied: { fastMode: false }, sessionReset: false });
    expect(rt.getFastModeOutcome()).toEqual({ requested: false, applied: false });
    const calls = connection.setSessionConfigOption.mock.calls.length;
    expect(await transition.configure(target, target, { fastMode: false })).toMatchObject({ ok: true, changes: { fastMode: { changed: false } }, sessionReset: false });
    expect(connection.setSessionConfigOption).toHaveBeenCalledTimes(calls);
    expect(router.invalidate).not.toHaveBeenCalled();
    expect(connection.newSession).toHaveBeenCalledTimes(1);

    connection.setSessionConfigOption.mockRejectedValueOnce(new Error("Codex fast tier unavailable (403)"));
    expect(await transition.configure(target, target, { fastMode: true }))
      .toEqual({ ok: false, error: "Codex fast tier unavailable (403)" });
    expect(saved.fast).toBe(false);
    expect(rt.getFastModeOutcome()).toEqual({ requested: false, applied: false });
    expect(router.invalidate).not.toHaveBeenCalled();
    expect(connection.newSession).toHaveBeenCalledTimes(1);
  });

  it("keeps the saved value the agent is on when the session can't be reached", async () => {
    const { target, transition, saved, bridge } = await thread("discord");
    await transition.configure(target, target, { fastMode: true });
    bridge.offline = true;
    await expect(transition.configure(target, target, { fastMode: false })).rejects.toThrow("Remote bridge is offline");
    expect(saved.fast).toBe(true);
    // The config card saves first, then applies.
    saved.fast = false;
    await expect(transition.applyLiveFastMode(target, false, true, {} as never)).rejects.toThrow("Remote bridge is offline");
    expect(saved.fast).toBe(true);
  });
});
