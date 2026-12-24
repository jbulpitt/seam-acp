import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { pino } from "pino";
import { makeMux, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import type { PermissionPolicyMode } from "../packages/core/src/core/types.js";
import type { Logger } from "../packages/core/src/lib/logger.js";

const modes = (currentModeId: string) => ({ currentModeId,
  availableModes: ["default", "acceptEdits", "plan", "auto"].map(id => ({ id, name: id })) });
const profile = (id = "claude") => ({ id, harness: "claude",
  classifyError: () => ({ agentId: id, errorKind: "invalid_request" }) }) as unknown as AgentAdapter;

function setup(opts: { policy?: PermissionPolicyMode; start?: string; chosen?: string; agentId?: string } = {}) {
  const start = opts.start ?? "auto";
  const connection = {
    newSession: vi.fn(async () => ({ sessionId: "s1", modes: modes(start) })),
    loadSession: vi.fn(async () => ({ modes: modes(start) })),
    setSessionMode: vi.fn(async (_params: { sessionId: string; modeId: string }) => ({})),
    prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
    cancel: vi.fn(),
  };
  const logged: any[] = [];
  const runtime = new AgentRuntime({
    profile: profile(opts.agentId),
    logger: pino({ level: "warn" }, { write: (line: string) => { logged.push(JSON.parse(line)); } }) as Logger,
    permissionMode: () => opts.policy ?? "always",
    chosenMode: () => opts.chosen,
    spawnFn: () => { throw new Error("unexpected spawn"); },
  });
  Object.assign(runtime, { connection, promptCapabilities: {} });
  const set = () => connection.setSessionMode.mock.calls.map(([params]) => params.modeId);
  return { runtime, connection, logged, set };
}

describe("Claude sessions run in Manual mode", () => {
  it.each(["always", "ask", "deny"] as const)("replaces Auto on new and loaded sessions under %s", async policy => {
    const { runtime, set } = setup({ policy });
    await runtime.newSession({ cwd: "/workspace" });
    await runtime.loadSession({ sessionId: "s1", cwd: "/workspace" });
    await runtime.prompt("hello");
    expect(set()).toEqual(["default", "default"]);
  });

  it("covers Claude on Google Cloud", async () => {
    const { runtime, set } = setup({ agentId: "claude-vertex" });
    await runtime.newSession({ cwd: "/workspace" });
    expect(set()).toEqual(["default"]);
  });

  it.each(["default", "plan"])("leaves a session in %s", async start => {
    const { runtime, set } = setup({ start });
    await runtime.loadSession({ sessionId: "s1", cwd: "/workspace" });
    await runtime.prompt("hello");
    expect(set()).toEqual([]);
  });

  it.each([
    ["new", (runtime: AgentRuntime) => runtime.newSession({ cwd: "/workspace" })],
    ["loaded", (runtime: AgentRuntime) => runtime.loadSession({ sessionId: "s1", cwd: "/workspace" })],
  ] as const)("puts a picked bypass mode back on a %s session in Auto", async (_name, open) => {
    const { runtime, set } = setup({ chosen: "bypassPermissions" });
    await open(runtime);
    await runtime.prompt("hello");
    expect(set()).toEqual(["bypassPermissions"]);
  });

  it.each(["default", "plan", "acceptEdits"])("leaves a session in %s when another mode was picked", async start => {
    const { runtime, set } = setup({ chosen: "bypassPermissions", start });
    await runtime.loadSession({ sessionId: "s1", cwd: "/workspace" });
    await runtime.prompt("hello");
    expect(set()).toEqual([]);
  });

  it("uses Manual and logs the cause when the pick cannot be set", async () => {
    const { runtime, connection, logged, set } = setup({ chosen: "bypassPermissions" });
    connection.setSessionMode.mockRejectedValueOnce(new Error("Mode bypassPermissions is not available in this session"));
    await runtime.newSession({ cwd: "/workspace" });
    await runtime.prompt("hello");
    expect(set()).toEqual(["bypassPermissions", "default"]);
    expect(logged).toContainEqual(expect.objectContaining({ mode: "bypassPermissions",
      err: expect.objectContaining({ message: "Mode bypassPermissions is not available in this session" }) }));
  });

  it("leaves Auto when Auto itself was picked", async () => {
    const { runtime, set } = setup({ chosen: "auto" });
    await runtime.newSession({ cwd: "/workspace" });
    await runtime.loadSession({ sessionId: "s1", cwd: "/workspace" });
    await runtime.prompt("hello");
    expect(set()).toEqual([]);
  });

  it("restores a picked Manual mode on a session that is in Auto", async () => {
    const { runtime, set } = setup({ chosen: "default" });
    await runtime.newSession({ cwd: "/workspace" });
    expect(set()).toEqual(["default"]);
  });

  it("ignores a mode id left over from another agent", async () => {
    const { runtime, set } = setup({ chosen: "https://agentclientprotocol.com/protocol/session-modes#agent" });
    await runtime.loadSession({ sessionId: "s1", cwd: "/workspace" });
    expect(set()).toEqual(["default"]);
  });

  it("corrects a mode Claude changed itself at the next prompt", async () => {
    const { runtime, set } = setup({ start: "default" });
    await runtime.newSession({ cwd: "/workspace" });
    await (runtime as any).handleSessionUpdate({ sessionUpdate: "current_mode_update", currentModeId: "acceptEdits" }, "s1");
    await runtime.prompt("hello");
    expect(set()).toEqual(["default"]);
  });

  it("runs the turn and logs the cause when the mode cannot be set", async () => {
    const { runtime, connection, logged } = setup();
    connection.setSessionMode.mockRejectedValue(new Error("Mode default is not available in this session"));
    await runtime.newSession({ cwd: "/workspace" });
    await expect(runtime.prompt("hello")).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(connection.prompt).toHaveBeenCalledTimes(1);
    expect(logged).toContainEqual(expect.objectContaining({ msg: "Claude session mode could not be set",
      err: expect.objectContaining({ message: "Mode default is not available in this session" }) }));
  });

  class Bridge extends EventEmitter {
    readyState = 1;
    input: any[] = [];
    send(raw: string) {
      const frame = JSON.parse(raw);
      if (frame.type === "data") for (const line of frame.data.trim().split("\n")) this.input.push(JSON.parse(line));
      if (frame.action === "ackOutput") queueMicrotask(() => this.emit("message",
        Buffer.from(JSON.stringify({ type: "cmd_reply", cmdId: frame.cmdId, payload: {} }))));
    }
    ping() {}
    close() { this.readyState = 3; this.emit("close"); }
  }

  it.each([
    [undefined, true, "default"],
    [undefined, false, "default"],
    ["bypassPermissions", true, "bypassPermissions"],
    ["bypassPermissions", false, "bypassPermissions"],
  ] as const)("sets the mode on a retained session at re-attach: pick %s, busy %s", async (chosen, busy, modeId) => {
    const bridge = new Bridge();
    const mux = makeMux({ id: "retained" });
    mux.attach(bridge as never);
    const runtime = new AgentRuntime({ profile: profile(), logger: pino({ level: "silent" }) as Logger,
      permissionMode: () => "always", chosenMode: () => chosen,
      spawnFn: () => { throw new Error("adoption must not spawn"); } });
    runtime.attachRecovery(mux.adopt(42, { allowAppTraffic: true, afterSeq: 0 }), "s1", undefined, undefined, { busy });
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    expect(bridge.input.filter(frame => frame.method === "session/set_mode").map(frame => frame.params))
      .toEqual([{ sessionId: "s1", modeId }]);
    await runtime.detach();
    bridge.close();
  });
});
