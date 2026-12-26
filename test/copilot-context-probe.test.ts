import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { RequestError, type SessionUpdate } from "@agentclientprotocol/sdk";
import { classifyCopilotError, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime, type AgentEvent, type AgentEventHandler } from "../packages/core/src/agents/agent-runtime.js";
import { newSubmissionEvidence, type SubmissionEvidence } from "../packages/core/src/agents/submission-evidence.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { testSessionRouter } from "./helpers/session-fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

function fixture(mode: "valid" | "unparseable" | "failure") {
  const store = new SessionStore(":memory:");
  const logs: any[] = [];
  const logger = pino({ level: "warn" }, { write: line => { logs.push(JSON.parse(line)); } });
  const profile = { id: "copilot", defaultModel: "fixture-model", classifyError: classifyCopilotError,
    spawn() { throw new Error("provider spawn forbidden"); } } as unknown as AgentAdapter;
  const runtime = new AgentRuntime({ profile, logger: logger as never,
    spawnFn: () => { throw new Error("provider spawn forbidden"); } });
  cleanups.push(async () => { await runtime.detach(); store.close(); });
  const events: AgentEvent[] = [];
  const receipts = new Map<string, SubmissionEvidence>();
  const feed = (update: SessionUpdate) => (runtime as any).handleSessionUpdate(update);
  const prompt = vi.fn(async (request: { prompt: Array<{ text?: string }> }) => {
    const text = request.prompt[0]?.text ?? "";
    // Same request-bound receipt that the transport write observer captures.
    receipts.set(text, (runtime as any).submissionRequests.get(request));
    if (text === "/context") {
      for (const part of mode === "unparseable" ? ["Context unavailable"] : ["Usage: 1.5k / ", "64k tokens"]) {
        await feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
      }
      await feed({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "synthetic probe event" } });
      if (mode === "failure") throw new RequestError(-32602, "Synthetic context failure", { agentId: "copilot", errorKind: "invalid_request" });
    } else {
      await feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply: ${text}` }, messageId: "reply" });
    }
    return { stopReason: "end_turn" };
  });
  Object.assign(runtime, { connection: { prompt }, sessionId: "fixture-acp", promptCapabilities: {},
    sessionInfo: { sessionId: "fixture-acp", availableModels: [], currentModelId: "fixture-model" } });
  const orch = new Orchestrator({ logger: logger as never, store,
    config: { DATA_DIR: "/synthetic-unused", REPOS_ROOT: "/synthetic", TURN_TIMEOUT_SECONDS: 60,
      REPO_EMOJIS: new Map(), channelPresets: new Map(), threadPresets: new Map() } as never,
    router: testSessionRouter({}) as never, adapter: {} as never, renderer: discordRenderer,
    modelCatalog: fixtureModelCatalog([profile]) });
  store.turnAttempts.registerOwner("fixture-boot");
  function primary(id: string) {
    const spec = { id, target: "fixture-thread", prompt: id, session: "live" as const,
      kind: "handoff" as const, createdUtc: new Date().toISOString() };
    const attempt = store.turnAttempts.claim(spec, "fixture-identity", "fixture-boot", "dispatch");
    store.turnAttempts.bind(attempt, "fixture-acp");
    store.turnAttempts.startPrompt(attempt);
    const handler: AgentEventHandler = event => {
      if (event.kind === "submission-evidence") (orch as any).recordSubmissionEvidence(attempt, event.evidence);
      else events.push(event);
    };
    return { attempt, handler };
  }
  const writes = vi.spyOn(store.turnAttempts, "recordSubmission");
  return { store, runtime, orch, events, logs, receipts, prompt, feed, primary, writes };
}

describe("Copilot post-turn context probe receipt ownership", () => {
  it.each(["valid", "unparseable", "failure"] as const)("isolates %s probe evidence, including its late captured sink", async mode => {
    const h = fixture(mode);
    const before = h.primary("primary-before");
    const evidence = newSubmissionEvidence("fixture-acp");
    h.runtime.onEvent(before.handler);
    await h.runtime.prompt("ordinary-before", undefined, { submissionEvidence: evidence });
    expect(h.store.turnAttempts.get(before.attempt.id)?.submissions).toMatchObject([
      { id: evidence.id, adapterId: "copilot", outcome: "completed" },
    ]);
    h.store.turnAttempts.complete(before.attempt, { id: before.attempt.id, target: "fixture-thread",
      status: "completed", output: "Reply: ordinary-before", finishedUtc: new Date().toISOString() });
    h.store.turnAttempts.markDeliveryDone(before.attempt.id);
    const saved = h.store.turnAttempts.get(before.attempt.id);
    const refresh = vi.fn();
    await (h.orch as any).probeCopilotContext(h.runtime, before.handler, refresh);
    const probe = h.receipts.get("/context")!;
    expect(probe.id).not.toBe(evidence.id);
    expect(h.events.filter(event => event.kind === "usage-update")).toEqual(mode === "valid"
      ? [{ kind: "usage-update", used: 1500, size: 64000 }] : []);
    expect(refresh).toHaveBeenCalledTimes(mode === "valid" ? 1 : 0);
    expect(h.events.filter(event => event.kind === "agent-thought")).toHaveLength(1);
    expect(h.events.filter(event => event.kind === "agent-text")).toEqual([
      { kind: "agent-text", text: "Reply: ordinary-before", messageId: "reply" },
    ]);
    // Verify restoration before rebinding the next ordinary turn.
    await h.feed({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "restored event" } });
    expect(h.events.filter(event => event.kind === "agent-thought")).toHaveLength(2);
    await h.feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Restored ordinary text" }, messageId: "reply" });
    expect(h.events.filter(event => event.kind === "agent-text")).toEqual([
      { kind: "agent-text", text: "Reply: ordinary-before", messageId: "reply" },
      { kind: "agent-text", text: "Restored ordinary text", messageId: "reply" },
    ]);
    const after = h.primary("primary-after");
    const afterEvidence = newSubmissionEvidence("fixture-acp");
    h.runtime.onEvent(after.handler);
    await h.runtime.prompt("ordinary-after", undefined, { submissionEvidence: afterEvidence });
    expect(h.store.turnAttempts.get(after.attempt.id)?.submissions).toMatchObject([
      { id: afterEvidence.id, adapterId: "copilot", outcome: "completed" },
    ]);
    expect(h.events.filter(event => event.kind === "agent-text")).toEqual([
      { kind: "agent-text", text: "Reply: ordinary-before", messageId: "reply" },
      { kind: "agent-text", text: "Restored ordinary text", messageId: "reply" },
      { kind: "agent-text", text: "Reply: ordinary-after", messageId: "reply" },
    ]);
    // Exercise the real receipt-captured callback after the probe wrapper is restored away.
    await (h.runtime as any).publishSubmission(probe);
    const probeWrites = h.writes.mock.calls.filter(([, entry]) => entry.id === probe.id);
    expect(probeWrites, "auxiliary evidence must never target the completed primary attempt").toHaveLength(0);
    expect(h.store.turnAttempts.get(before.attempt.id)).toEqual(saved);
    expect(h.store.turnAttempts.get(after.attempt.id)?.submissions).toHaveLength(1);
    expect(h.logs.filter(row => row.msg === "submission evidence not recorded: obsolete snapshot or owner")).toEqual([]);
    // Genuine stale primary evidence still reaches its original handler and warning.
    await (h.runtime as any).publishSubmission(evidence);
    expect(h.logs.filter(row => row.msg === "submission evidence not recorded: obsolete snapshot or owner"))
      .toEqual([expect.objectContaining({ attemptId: before.attempt.id, submissionId: evidence.id })]);
    expect(h.store.turnAttempts.get(before.attempt.id)).toEqual(saved);
    expect(h.prompt.mock.calls.map(([request]) => request.prompt[0]?.text))
      .toEqual(["ordinary-before", "/context", "ordinary-after"]);
    expect(h.logs.filter(row => row.msg === "copilot /context probe failed")).toHaveLength(mode === "failure" ? 1 : 0);
  });
});
