import { EventEmitter } from "node:events";
import { pino } from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { makeMux, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime, type AgentEvent } from "../packages/core/src/agents/agent-runtime.js";

/**
 * A turn that timed out while its bridge was away leaves its agent running. The
 * next message adopts that process, which replays what nobody had read (#1413).
 */
const slot = 6;

/** Bridge socket holding one unread line; answers the next prompt with "New reply." */
class Bridge extends EventEmitter {
  readyState = 1;
  private seq = 10;
  send(raw: string): void {
    const frame = JSON.parse(raw);
    setImmediate(() => this.answer(frame));
  }
  ping(): void {}
  terminate(): void {}
  close(): void {}

  private deliver(message: object): void {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
  private line(value: object) {
    return { slot, seq: ++this.seq, type: "data", data: `${JSON.stringify({ jsonrpc: "2.0", ...value })}\n` };
  }
  chunk(text: string) {
    return this.line({ method: "session/update", params: { sessionId: "acp",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  }
  /** The retained turn ends. */
  finishRetained(): void {
    this.deliver({ slot, seq: ++this.seq, type: "session",
      session: { agentId: "codex", acpSessionId: "acp", busy: false, updatedUtc: new Date().toISOString() } });
  }
  private answer(frame: Record<string, any>): void {
    if (frame.type === "cmd") {
      const payload = frame.action === "replayOutput" ? { slot, frames: [this.chunk("Late line.")] }
        : frame.action === "armRung1Recovery" ? { version: 1, owner: "bridge", rung: 1, phase: "armed",
          submissionId: frame.payload.submissionId, acpSessionId: "acp", retry: 0, budget: 3, remaining: 3,
          disposition: "none", updatedUtc: new Date().toISOString() }
        : {};
      this.deliver({ type: "cmd_reply", cmdId: frame.cmdId, payload });
      return;
    }
    if (frame.type !== "data") return;
    for (const text of String(frame.data).split("\n").filter(Boolean)) {
      const request = JSON.parse(text);
      if (request.method !== "session/prompt") continue;
      this.deliver(this.chunk("New reply."));
      this.deliver(this.line({ id: request.id, result: { stopReason: "end_turn" } }));
    }
  }
}

const runtimes: AgentRuntime[] = [];
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.releaseRecovery(); });
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

function adopt(busy: boolean) {
  const mux = makeMux({ id: "late-output" });
  const bridge = new Bridge();
  mux.attach(bridge as never);
  const child = mux.adopt(slot, { allowAppTraffic: true, afterSeq: 10 });
  const runtime = new AgentRuntime({ profile: { id: "codex" } as AgentAdapter,
    logger: pino({ level: "silent" }) as any, spawnFn: () => { throw new Error("must not spawn"); },
    bridgeHealth: { sendCmd: mux.sendCmd } });
  runtime.attachRecovery(child, "acp", undefined, Date.now(), { busy });
  runtimes.push(runtime);
  const posted: string[] = [];
  const listen = () => runtime.onEvent((event: AgentEvent) => {
    if (event.kind === "agent-text") posted.push(`reply: ${event.text}`);
    else if (event.kind === "recovery") posted.push(`notice: ${event.message}`);
  });
  const prompt = async (text: string) => {
    await runtime.prompt(text, undefined, {
      onRemoteRecovery: async () => {}, onRemoteRecoveryReleased: async () => {},
    });
    await runtime.idle();
  };
  return { runtime, bridge, posted, listen, prompt };
}

const late = "notice: Late output from an earlier turn:\n\nLate line.";

describe("output an earlier turn left unread on a retained agent (#1413)", () => {
  it("is posted on its own, not as part of the next reply", async () => {
    const h = adopt(false);
    h.listen();
    await h.prompt("Next message");
    expect(h.posted).toEqual([late, "reply: New reply."]);
  });

  it("is kept until the next message when the agent was reattached with nobody listening", async () => {
    const h = adopt(false);
    await settle();
    h.listen();
    await h.prompt("Next message");
    await h.prompt("Another message");
    expect(h.posted).toEqual([late, "reply: New reply.", "reply: New reply."]);
  });

  it("is posted once the earlier turn ends, before the waiting message is sent", async () => {
    const h = adopt(true);
    h.listen();
    const next = h.prompt("Next message");
    await settle();
    expect(h.posted).toEqual([]);
    h.bridge.finishRetained();
    await next;
    expect(h.posted).toEqual([late, "reply: New reply."]);
  });
});
