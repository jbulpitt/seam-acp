import { expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { makeMux, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime, type AgentEvent } from "../packages/core/src/agents/agent-runtime.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import { bridgeDetachFixture } from "./helpers/bridge-detach.js";

it("recovers the real pre-write arm refusal through the compiled bridge and mux without a second writer", async () => {
  const mux = makeMux({ id: "fixture" });
  const f = await bridgeDetachFixture(socket => mux.attach(socket));
  const entry = (f.daemon as any).slots.get(9);
  const identity = { ...entry.identity };
  const refusal = vi.spyOn(f.daemon as any, "entryAlive").mockReturnValue(false);
  const events: AgentEvent[] = [];
  const logger = { warn() {}, info() {}, error() {}, debug() {}, child() { return this; } } as unknown as Logger;
  const prompt = vi.fn(async (params: any) => {
    f.input(7, "session/prompt", params);
    await f.frame(frame => frame.data?.includes('"id":7,"result"'), "native completion");
    return { stopReason: "end_turn" };
  });
  const runtime = new AgentRuntime({ profile: { id: "fixture" } as AgentAdapter, logger,
    bridgeHealth: mux, spawnFn: () => { throw new Error("must reuse the existing writer"); } });
  Object.assign(runtime, { connection: { prompt }, sessionId: "s1", promptCapabilities: {}, child: { slot: 9, remoteRung1Recovery: true } });
  runtime.onEvent(async event => { events.push(event); });
  const bind = vi.fn(async () => {});
  const result = runtime.prompt("continue with a synthetic unsent request", undefined, {
    onRemoteRecovery: bind, onRemoteRecoveryReleased: async () => {},
  }).catch(error => error);
  try {
    const wire = await f.frame(frame => frame.type === "cmd_reply" && frame.error, "pre-write refusal reply");
    expect(wire).toMatchObject({ error: "write refused: slot has no attached live process", errorCode: "slot_not_alive" });
    expect(prompt).not.toHaveBeenCalled();
    refusal.mockRestore();
    expect(await result).toEqual({ stopReason: "end_turn", cancelled: false });
    expect(prompt).toHaveBeenCalledOnce();
    expect(bind).toHaveBeenCalledOnce();
    expect(events.filter(event => event.kind === "recovery").map(event => event.message).join("\n"))
      .toContain(wire.error);
    const rows = (await fs.readFile(f.requests, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const submitted = rows.filter(row => row.method === "session/prompt");
    expect(submitted).toHaveLength(1);
    expect(submitted[0].params.sessionId).toBe("s1");
    expect(new Set(rows.map(row => row.pid)).size).toBe(1);
    expect(entry.identity).toEqual(identity);
    expect(f.frames.some(frame => frame.type === "exit")).toBe(false);
  } finally { refusal.mockRestore(); }
}, 30_000);
