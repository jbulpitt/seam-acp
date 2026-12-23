import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import Database from "better-sqlite3";
import { PluginHost } from "../packages/core/src/plugins/host.js";
import { createTtsAttachPlugin } from "../packages/core/src/plugins/tts-attach/index.js";
import { SeamMcpServer, type SeamMcpServerDeps } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { ExplicitReplyAudio } from "../packages/core/src/core/audio/explicit-reply-audio.js";
import { replyTtsSettings } from "../packages/core/src/core/audio/reply-tts-settings.js";
import { TurnAttemptStore } from "../packages/core/src/core/dispatch/attempt-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(enabled = false) {
  const logger = pino({ level: "silent" });
  const db = new Database(":memory:"); cleanups.push(() => db.close());
  const store = new TurnAttemptStore(db);
  const spec = { id: "turn-tts", target: "thread", prompt: "Lesson", session: "live", createdUtc: new Date().toISOString() } as DispatchSpec;
  store.admit(spec); const attempt = store.claim(spec, "identity", "boot"); store.bind(attempt, "acp"); store.startPrompt(attempt);
  const config = { threadPresets: new Map([["thread", { tts: enabled, ttsVoice: "Aoede", ttsPace: "slow", ttsStyle: "warm" }]]),
    SEAM_GEMINI_SPEECH_PROVIDER: "vertex", SEAM_GEMINI_API_KEY: "fixture-key", SEAM_GEMINI_VERTEX_PROJECT_ID: "fixture-project",
    SEAM_GEMINI_VERTEX_LOCATION: "global", SEAM_GEMINI_TTS_MODEL: "fixture-tts", SEAM_GEMINI_TTS_VOICE: "Kore" } as never;
  const synthesize = vi.fn(async () => ({ ok: true as const, ogg: new Uint8Array([1, 2]), filename: "reply.ogg", mimeType: "audio/ogg", voiceMessage: { durationSeconds: 1, waveform: "AA==" } }));
  const speech = new ExplicitReplyAudio(store, synthesize);
  const host = Object.create(Orchestrator.prototype) as any;
  Object.assign(host, { store: { turnAttempts: store, getByChannel: () => record }, replyAudio: speech, config, activeLiveDispatch: new Map([["thread", spec.id]]) });
  const plugins = new PluginHost(logger); cleanups.push(() => plugins.dispose());
  await plugins.loadBuiltins([{ id: "tts-attach", load: async () => createTtsAttachPlugin((caller, input) => host.prepareReplyAudio(caller, input)) }]);
  const record = { id: "discord:thread", platform: "discord", channelRef: "thread", parentRef: "parent", agentId: "codex", acpSessionId: "acp" } as SessionRecord;
  const server = new SeamMcpServer({ logger, resolveSession: token => token === "authenticated" ? record : undefined, pluginTools: plugins.mcp } as SeamMcpServerDeps);
  await server.start(); cleanups.push(() => server.stop());
  const rpc = async (method: string, params: object = {}, token = "authenticated") => {
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST", headers: { "content-type": "application/json", "x-seam-session": token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return response.json() as Promise<any>;
  };
  return { rpc, synthesize, store, record, config, host, plugins };
}

describe("tts_attach built-in MCP path", () => {
  it.each([false, true])("discovers and invokes the authenticated current turn with automatic TTS=%s", async enabled => {
    const f = await fixture(enabled);
    const list = await f.rpc("tools/list");
    const descriptor = list.result.tools.find((tool: any) => tool.name === "tts_attach");
    expect(descriptor.inputSchema.oneOf).toEqual([{ required: ["text"] }, { required: ["ssml"] }]);
    const result = await f.rpc("tools/call", { name: "tts_attach", arguments: { text: "Buenos días" } });
    expect(result.result.structuredContent).toMatchObject({ prepared: true, delivered: false, turnId: "turn-tts" });
    expect(f.synthesize).toHaveBeenCalledWith("thread", { text: "Buenos días" });
    expect(f.store.get("turn-tts")!.replyAudio!.state).toBe("prepared");
  });

  it("never accepts a destination or caller session from tool arguments", async () => {
    const f = await fixture();
    const response = await f.rpc("tools/call", { name: "tts_attach", arguments: { text: "Hello", thread: "somebody-else" } });
    expect(JSON.stringify(response)).toMatch(/no other arguments/); expect(f.synthesize).not.toHaveBeenCalled();
    const unknown = await f.rpc("tools/call", { name: "tts_attach", arguments: { text: "Hello" } }, "wrong-token");
    expect(unknown.error.code).toBe(-32001);
  });

  it.each([{}, { text: "", ssml: "<speak>Hello</speak>" }, { text: 1 }, { text: "Hello", ssml: "<speak>Hello</speak>" }])("rejects invalid input without synthesizing: %j", async args => {
    const f = await fixture(); const result = await f.rpc("tools/call", { name: "tts_attach", arguments: args });
    expect(JSON.stringify(result)).toMatch(/exactly one|nonempty/); expect(f.synthesize).not.toHaveBeenCalled();
  });

  it("rejects a stale ACP caller instead of attaching to the next response", async () => {
    const f = await fixture(); f.record.acpSessionId = "replaced-acp";
    const result = await f.rpc("tools/call", { name: "tts_attach", arguments: { text: "Hello" } });
    expect(result.result.isError).toBe(true); expect(result.result.content[0].text).toMatch(/exactly one active requesting turn/);
    expect(f.synthesize).not.toHaveBeenCalled();
  });

  it("offers Google Chat speech with automatic TTS off and uses the qualified space preset", async () => {
    const f = await fixture();
    Object.assign(f.record, { platform: "google-chat", id: "google-chat:thread" });
    f.host.config.threadPresets = new Map([["google-chat:thread", { tts: false, ttsVoice: "Aoede" }]]);
    f.host.config.disabledFeatures = new Map([["tts-default-voice", "missing default"]]);
    const tools = (await f.rpc("tools/list")).result.tools;
    expect(tools.find((tool: any) => tool.name === "tts_attach").description).toContain("Google Chat");
    const args = { ssml: "<speak>One<break time='1s'/>two</speak>" };
    for (let n = 0; n < 2; n++) {
      const response = await f.rpc("tools/call", { name: "tts_attach", arguments: args });
      expect(response.result.structuredContent).toMatchObject({ prepared: true, delivered: false, turnId: "turn-tts" });
    }
    expect(f.synthesize).toHaveBeenCalledExactlyOnceWith("google-chat:thread", args);
  });

  it("uses the same effective provider/model/voice/pace/style resolver as automatic speech", async () => {
    const f = await fixture();
    expect(replyTtsSettings(f.config, "thread")).toEqual({ provider: "vertex", apiKey: "fixture-key", vertexProjectId: "fixture-project", vertexLocation: "global", model: "fixture-tts", voice: "Aoede", pace: "slow", style: "warm" });
  });

  it("satisfies only this turn's auto-TTS check, leaving the next ordinary turn unchanged", async () => {
    const f = await fixture(true); await f.rpc("tools/call", { name: "tts_attach", arguments: { text: "Only this excerpt" } });
    const automatic = vi.fn(async () => {}); f.host.maybeSpeakTurn = automatic;
    await f.host.maybeSpeakCapturedTurn({ platform: "discord", id: "thread" }, { text: "Entire lesson" }, "turn-tts");
    expect(automatic).not.toHaveBeenCalled();
    await f.host.maybeSpeakCapturedTurn({ platform: "discord", id: "thread" }, { text: "Next ordinary response" }, "turn-next");
    expect(automatic).toHaveBeenCalledWith(expect.objectContaining({ prose: "Next ordinary response", alreadyHadAudio: false }));
  });
});
