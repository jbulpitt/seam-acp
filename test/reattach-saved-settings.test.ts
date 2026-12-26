import { EventEmitter } from "node:events";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMux, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime, type SavedSettings } from "../packages/core/src/agents/agent-runtime.js";

const slot = 3;
const fastMode = { configId: "fast-mode", onValue: "on", offValue: "off", applicationMode: "live" } as const;

/** A retained agent: it holds its own settings and reports them only in a write's reply. */
class Agent extends EventEmitter {
  readyState = 1;
  calls: string[] = [];
  values: Record<string, string> = { model: "a", effort: "low", "fast-mode": "on" };
  refuse = new Map<string, string>();
  ping(): void {}
  terminate(): void {}
  close(): void {}
  private seq = 0;
  private deliver(message: object): void { this.emit("message", Buffer.from(JSON.stringify(message))); }
  private reply(body: object): void {
    this.deliver({ slot, seq: ++this.seq, type: "data", data: `${JSON.stringify({ jsonrpc: "2.0", ...body })}\n` });
  }
  finishRetained(): void {
    this.deliver({ slot, seq: ++this.seq, type: "session",
      session: { agentId: "codex", acpSessionId: "acp", busy: false, updatedUtc: new Date().toISOString() } });
  }
  send(raw: string): void {
    const frame = JSON.parse(raw);
    queueMicrotask(() => this.answer(frame));
  }
  private answer(frame: Record<string, any>): void {
    if (frame.type === "cmd") {
      this.deliver({ type: "cmd_reply", cmdId: frame.cmdId, payload: {} });
      return;
    }
    if (frame.type !== "data") return;
    for (const line of String(frame.data).split("\n").filter(Boolean)) {
      const request = JSON.parse(line);
      if (request.method === "session/prompt") {
        this.calls.push("prompt");
        this.reply({ id: request.id, result: { stopReason: "end_turn" } });
      } else if (request.method === "session/set_config_option") {
        const { configId, value } = request.params;
        this.calls.push(`${configId}=${value}`);
        const refusal = this.refuse.get(configId);
        if (refusal) { this.reply({ id: request.id, error: { code: -32603, message: "Internal error", data: { details: refusal } } }); continue; }
        this.values[configId] = value;
        // As Copilot may: a new model starts from its own default level.
        if (configId === "model") this.values.effort = "medium";
        this.reply({ id: request.id, result: { configOptions: Object.entries(this.values).map(([id, currentValue]) => ({
          id, name: id, type: "select", currentValue,
          options: (id === "fast-mode" ? ["off", "on"] : [currentValue]).map(v => ({ value: v, name: v })),
        })) } });
      } else if (request.id !== undefined && request.method) {
        this.reply({ id: request.id, result: {} });
      }
    }
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

function reattach(saved: SavedSettings, busy = false) {
  const mux = makeMux({ id: "reattach" });
  const agent = new Agent();
  mux.attach(agent as never);
  const runtime = new AgentRuntime({ profile: { id: "codex", fastMode, classifyError: () => ({ agentId: "codex", errorKind: "unknown" }) } as unknown as AgentAdapter,
    logger: pino({ level: "silent" }) as any, spawnFn: () => { throw new Error("must not spawn"); },
    bridgeHealth: { sendCmd: mux.sendCmd } });
  runtime.attachRecovery(mux.adopt(slot, { allowAppTraffic: true, afterSeq: 0 }), "acp", undefined, Date.now(), { busy });
  runtime.sendBeforeNextPrompt(() => saved);
  const notices: string[] = [];
  runtime.onEvent(async event => { if (event.kind === "recovery") notices.push(event.message); });
  cleanups.push(() => runtime.releaseRecovery());
  return { runtime, agent, notices };
}

describe("a re-attached agent gets the saved settings before its next prompt", () => {
  it("turns Fast off, then sends the effort that differs, and only once", async () => {
    const h = reattach({ fast: false, effort: { configId: "effort", value: "high" } });
    await h.runtime.prompt("next");
    await h.runtime.prompt("later");
    expect(h.agent.calls).toEqual(["fast-mode=off", "effort=high", "prompt", "prompt"]);
  });

  it("does not send an effort the agent already has", async () => {
    const h = reattach({ fast: false, effort: { configId: "effort", value: "low" } });
    await h.runtime.prompt("next");
    expect(h.agent.calls).toEqual(["fast-mode=off", "prompt"]);
  });

  it("sends the model first, then the effort the model change moved", async () => {
    const h = reattach({ model: "b", effort: { configId: "effort", value: "low" } });
    await h.runtime.prompt("next");
    expect(h.agent.calls).toEqual(["model=b", "effort=low", "prompt"]);
  });

  it("waits for the running turn", async () => {
    const h = reattach({ fast: false }, true);
    const next = h.runtime.prompt("next");
    await settle();
    expect(h.agent.calls).toEqual([]);
    h.agent.finishRetained();
    await next;
    expect(h.agent.calls).toEqual(["fast-mode=off", "prompt"]);
  });

  it("shows why a value was refused and still runs the turn", async () => {
    const h = reattach({ fast: false, effort: { configId: "effort", value: "high" } });
    h.agent.refuse.set("effort", "level high is not available on this plan");
    await h.runtime.prompt("next");
    expect(h.agent.calls).toEqual(["fast-mode=off", "effort=high", "prompt"]);
    expect(h.notices).toEqual([expect.stringMatching(/saved effort `high`.*not available on this plan/)]);
  });

  it("does not send the message while Fast cannot be turned off", async () => {
    const h = reattach({ fast: false });
    h.agent.refuse.set("fast-mode", "tier change refused");
    await expect(h.runtime.prompt("next")).rejects.toThrow(/message was not sent: Internal error: tier change refused/);
    expect(h.agent.calls).not.toContain("prompt");
    h.agent.refuse.clear();
    await h.runtime.prompt("again");
    expect(h.agent.calls.slice(-2)).toEqual(["fast-mode=off", "prompt"]);
  });
});
