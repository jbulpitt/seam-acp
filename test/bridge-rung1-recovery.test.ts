import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdapterErrorKind,
  RemoteRecoveryResult,
  RemoteRecoverySnapshot,
  RemoteRung1Policy,
} from "@seam/adapters";
import { isRemoteRung1Policy, isRemoteRecoverySnapshot, isRemoteRecoveryResult, classifyClaudeError, classifyCodexError, PROVIDER_RETRY_WINDOW_MS } from "@seam/adapters";
import { createRung1Recovery } from "../packages/bridge/src/rung1-recovery.js";
import { classifyCopilotError } from "../packages/adapters/src/profiles/copilot.js";
import { DEFAULT_REMOTE_RUNG1_POLICY } from "../packages/core/src/core/remote-spawn.js";

const policy: RemoteRung1Policy = {
  version: 1,
  retryCount: 1,
  backoffMs: [25],
  retryableErrorKinds: ["timeout", "server_error"],
};

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function harness(opts: { kind?: AdapterErrorKind; policy?: RemoteRung1Policy; codex?: boolean; claude?: boolean; copilot?: boolean; agentId?: string; clock?: () => number; write?: () => boolean } = {}) {
  const writes: string[] = [];
  const snapshots: RemoteRecoverySnapshot[] = [];
  const results: RemoteRecoveryResult[] = [];
  const output: string[] = [];
  const recovery = createRung1Recovery({
    policyFor: () => opts.policy ?? policy,
    agentId: opts.agentId ?? (opts.codex ? "codex" : opts.claude ? "claude" : opts.copilot ? "copilot" : undefined),
    classify: (_slot, error) => opts.codex ? classifyCodexError(error).errorKind
      : opts.claude ? classifyClaudeError(error).errorKind
      : opts.copilot ? classifyCopilotError(error).errorKind : opts.kind ?? "timeout",
    write: (_slot, value) => { writes.push(value); return opts.write?.() ?? true; },
    publishSnapshot: (_slot, value) => snapshots.push(value),
    publishResult: (_slot, value) => results.push(value),
    publishOutput: (_slot, value) => output.push(value),
    now: opts.clock ?? (() => Date.parse("2026-09-22T12:00:00.000Z")),
  });
  return { recovery, writes, snapshots, results, output };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("#467 bridge-owned rung 1", () => {
  it.each([false, true])("reports a failed continuation write instead of an app request (throws=%s)", async throws => {
    vi.useFakeTimers();
    const cause = throws ? "write EPIPE: synthetic agent stdin closed" : "agent stdin is not writable";
    const h = harness({ write: () => {
      if (throws) throw new Error(cause);
      return false;
    } });
    h.recovery.arm(4, { submissionId: "write-failure", acpSessionId: "same-session", continuation: "continue" });
    h.recovery.observeInput(4, line({ id: 17, method: "session/prompt", params: {
      sessionId: "same-session", prompt: [{ type: "text", text: "synthetic brief" }],
    } }));
    expect(h.recovery.observeOutput(4, line({ id: 17, error: { code: -32603, message: "provider timeout" } })).forward).toBeNull();
    await vi.advanceTimersByTimeAsync(25);
    expect(h.results).toEqual([expect.objectContaining({ status: "failed", errorKind: "connection_closed", error: cause })]);
    expect(h.recovery.snapshot(4)).toMatchObject({ phase: "exhausted", disposition: "none", errorKind: "connection_closed" });
    expect(h.recovery.snapshot(4)?.terminalReason).toBeUndefined();
    expect(isRemoteRecoverySnapshot(h.recovery.snapshot(4))).toBe(true);
    expect(isRemoteRecoveryResult(h.results[0])).toBe(true);
    expect(JSON.parse(h.output.at(-1)!)).toMatchObject({ id: 17, error: { message: cause } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.writes).toHaveLength(1);
    expect(h.results).toHaveLength(1);
  });

  it.each([false, true])("honours the adapter's bound AGY continuation result: bound=%s", async bound => {
    vi.useFakeTimers();
    const h = harness({ kind: "unclassified", policy: { ...policy, retryableErrorKinds: ["unclassified"] } });
    const reason = "AGY never bound a native conversation for this prompt, so it can't be continued.";
    const message = `native AGY exited_early${bound ? "" : `\n${reason}`}`;
    h.recovery.arm(4, { submissionId: "agy-submission", acpSessionId: "agy-session", continuation: "continue" });
    h.recovery.observeInput(4, line({ id: 17, method: "session/prompt", params: {
      sessionId: "agy-session", prompt: [{ type: "text", text: "original isolated brief" }],
    } }));
    const error = line({ id: 17, error: { code: -32603, message, data: {
      errorKind: "unclassified", agentId: "agy", code: "exited_early",
      ...(!bound ? { continuationUnavailable: reason } : {}),
    } } });
    const decision = h.recovery.observeOutput(4, error);
    await vi.advanceTimersByTimeAsync(25);
    if (!bound) {
      expect(decision.forward).toBe(error);
      expect(h.writes).toEqual([]);
      expect(h.results).toEqual([expect.objectContaining({ status: "failed", error: message, errorKind: "unclassified" })]);
      expect(h.recovery.snapshot(4)?.retry).toBe(0);
    } else {
      expect(decision.forward).toBeNull();
      expect(h.writes).toHaveLength(1);
      const retry = JSON.parse(h.writes[0]!);
      expect(retry.params).toEqual({ sessionId: "agy-session", prompt: [{ type: "text", text: "continue" }] });
      h.recovery.observeOutput(4, line({ id: retry.id, result: { stopReason: "end_turn" } }));
      expect(h.results).toEqual([expect.objectContaining({ status: "completed" })]);
    }
  });

  const rollout = JSON.stringify({ type: "error", error: { message: "model 'gpt-6.1-sol' is not enabled in rustponsesapi",
    type: "invalid_request_error", param: null, code: null }, status: 400 });
  function typedFailure(id: string | number, title = rollout) {
    return line({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { jetbrains: { air: { version: 1,
      sessionFailure: { id: "turn:error", revision: 1, category: "service", severity: "error", title, actions: ["retry"] },
    } } } } });
  }
  function sendCodex(h: ReturnType<typeof harness>) {
    h.recovery.arm(4, { submissionId: "provider-submission", acpSessionId: "provider-session", continuation: "continue" });
    h.recovery.observeInput(4, line({ jsonrpc: "2.0", id: 17, method: "session/prompt", params: {
      sessionId: "provider-session", prompt: [{ type: "text", text: "real brief" }],
    } }));
  }

  const rejections = [
    ["claude", "Prompt is too long"],
    ["claude", "API Error: an image in the conversation could not be processed and was removed."],
    ["codex", JSON.stringify({ error: { type: "invalid_request_error", message: "bad history", code: null } })],
    ["codex", JSON.stringify({ detail: "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account." })],
  ] as const;

  it.each(rejections)("stops a %s rejection on the first failure: %s", async (agent, title) => {
    vi.useFakeTimers();
    const h = harness({ [agent]: true, policy: DEFAULT_REMOTE_RUNG1_POLICY });
    sendCodex(h);
    expect(h.recovery.observeOutput(4, typedFailure(17, title)).forward).toContain(JSON.stringify(title));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.writes).toEqual([]);
    expect(h.results).toEqual([expect.objectContaining({ status: "failed", error: title })]);
  });

  // Progress on a resend resets the retry count, so a rejection retried there never ended (#1495).
  it.each(rejections)("stops a %s rejection after a resend made progress: %s", async (agent, title) => {
    vi.useFakeTimers();
    const h = harness({ [agent]: true, policy: DEFAULT_REMOTE_RUNG1_POLICY });
    sendCodex(h);
    const outage = agent === "claude" ? "API Error: 500 Internal server error"
      : JSON.stringify({ error: { type: "server_error", message: "The server had an error" } });
    expect(h.recovery.observeOutput(4, typedFailure(17, outage))).toEqual({ forward: null });
    await vi.advanceTimersByTimeAsync(10_000);
    const retry = JSON.parse(h.writes[0]!);
    h.recovery.observeOutput(4, line({ method: "session/update", params: { sessionId: "provider-session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacting" } } } }));
    expect(h.recovery.snapshot(4)).toMatchObject({ phase: "executing", retry: 0 });
    expect(h.recovery.observeOutput(4, typedFailure(retry.id, title)).forward).toContain(JSON.stringify(title));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.writes).toHaveLength(1);
    expect(h.results).toEqual([expect.objectContaining({ status: "failed", error: title })]);
  });

  it("retries a typed end_turn failure through the real adapter classifier, keeping its session", async () => {
    vi.useFakeTimers();
    const h = harness({ codex: true, policy: DEFAULT_REMOTE_RUNG1_POLICY });
    sendCodex(h);
    expect(h.recovery.observeOutput(4, typedFailure(17))).toEqual({ forward: null });
    expect(h.results).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    const retry = JSON.parse(h.writes[0]!);
    expect(retry.params).toEqual({ sessionId: "provider-session", prompt: [{ type: "text", text: "continue" }] });
    expect(h.recovery.observeOutput(4, line({ method: "session/update", params: { sessionId: "provider-session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } } })).forward).toContain("answer");
    expect(JSON.parse(h.recovery.observeOutput(4, line({ id: retry.id, result: { stopReason: "end_turn" } })).forward!)).toMatchObject({ id: 17 });
    expect(h.results).toEqual([expect.objectContaining({ status: "completed", text: "answer" })]);
    expect(h.results[0]).not.toHaveProperty("error");
  });

  it("retains the raw provider cause and fails after the bounded overload schedule", async () => {
    vi.useFakeTimers();
    const h = harness({ codex: true, policy: DEFAULT_REMOTE_RUNG1_POLICY, clock: Date.now });
    sendCodex(h);
    let id: string | number = 17;
    for (const delay of [10_000, 30_000, 120_000, 300_000, 420_000, 420_000, 420_000]) {
      expect(h.recovery.observeOutput(4, typedFailure(id))).toEqual({ forward: null });
      await vi.advanceTimersByTimeAsync(delay);
      id = JSON.parse(h.writes.at(-1)!).id;
    }
    expect(h.recovery.observeOutput(4, typedFailure(id)).forward).toBeNull();
    await vi.advanceTimersByTimeAsync(80_000);
    const forwarded = JSON.parse(h.output.at(-1)!);
    expect(forwarded).toMatchObject({ id: 17, error: { message: rollout, data: { status: 400 } } });
    expect(h.results).toEqual([expect.objectContaining({ status: "failed", error: rollout, errorKind: "overloaded", text: "" })]);
    expect(h.recovery.terminalResult(4)).toEqual(h.results[0]);
    expect(h.recovery.snapshot(4)).toMatchObject({ phase: "exhausted", retry: 8, budget: 8, remaining: 0 });
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_WINDOW_MS);
    expect(h.writes).toHaveLength(7);
  });

  it("counts time spent failing, not just sleeps, against the provider horizon", async () => {
    vi.useFakeTimers();
    const h = harness({ codex: true, policy: DEFAULT_REMOTE_RUNG1_POLICY, clock: Date.now });
    sendCodex(h);
    h.recovery.observeOutput(4, typedFailure(17));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_WINDOW_MS);
    const id = JSON.parse(h.writes[0]!).id;
    expect(JSON.parse(h.recovery.observeOutput(4, typedFailure(id)).forward!).error.message).toBe(rollout);
    expect(h.results[0]).toMatchObject({ status: "failed", error: rollout });
    expect(h.writes).toHaveLength(1);
  });

  it("does not send a paid retry if a backoff callback runs after its horizon", async () => {
    vi.useFakeTimers();
    let time = 0;
    const h = harness({ codex: true, policy: DEFAULT_REMOTE_RUNG1_POLICY, clock: () => time });
    sendCodex(h);
    h.recovery.observeOutput(4, typedFailure(17));
    time = PROVIDER_RETRY_WINDOW_MS;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.writes).toEqual([]);
    expect(h.results[0]).toMatchObject({ status: "failed", error: rollout });
    expect(JSON.parse(h.output.at(-1)!)).toMatchObject({ id: 17, error: { message: rollout } });
  });

  it("consumes a split legacy failure without posting it as the answer", async () => {
    vi.useFakeTimers();
    const h = harness({ codex: true, policy: DEFAULT_REMOTE_RUNG1_POLICY });
    sendCodex(h);
    for (const text of ["Selected model is at ", "capacity. Please try a different model."]) {
      expect(h.recovery.observeOutput(4, line({ method: "session/update", params: { sessionId: "provider-session",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }))).toEqual({ forward: null });
    }
    expect(h.recovery.observeOutput(4, line({ id: 17, result: { stopReason: "end_turn" } }))).toEqual({ forward: null });
    expect(h.results).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.writes).toHaveLength(1);
  });

  it.each(["initialize-before-arm", "initialize-during-resume"])("does not inspect replies with negotiated AIR support: %s", order => {
    const h = harness({ codex: true, policy: DEFAULT_REMOTE_RUNG1_POLICY });
    const initialize = () => h.recovery.observeOutput(4, line({ id: "initialize", result: { protocolVersion: 1,
      _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionFailure"] } } } } }));
    if (order === "initialize-before-arm") initialize();
    sendCodex(h);
    if (order === "initialize-during-resume") initialize();
    const text = "Selected model is at capacity. Please try a different model.";
    expect(h.recovery.observeOutput(4, line({ method: "session/update", params: { sessionId: "provider-session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } })).forward).toContain(text);
    h.recovery.observeOutput(4, line({ id: 17, result: { stopReason: "end_turn" } }));
    expect(h.results[0]).toMatchObject({ status: "completed", text });
    expect(h.writes).toEqual([]);
  });

  it.each([
    ["auth_required", "access", ["login"], "provider authentication expired"],
  ] as const)("does not retry typed %s", (kind, category, actions, title) => {
    const h = harness({ codex: true, policy: DEFAULT_REMOTE_RUNG1_POLICY });
    sendCodex(h);
    h.recovery.observeOutput(4, line({ id: 17, result: { stopReason: "end_turn", _meta: { jetbrains: { air: {
      version: 1, sessionFailure: { id: "failure", category, severity: "error", title, actions },
    } } } } }));
    expect(h.results[0]).toMatchObject({ status: "failed", errorKind: kind, error: title });
    expect(h.writes).toEqual([]);
  });

  it("settles a rebound arm that never received a prompt with its actual cause", () => {
    const h = harness();
    const input = { submissionId: "submission-missing", acpSessionId: "session-missing", continuation: "continue" };
    h.recovery.arm(6, input);
    expect(h.recovery.reconcile(6, input, false)).toEqual({ state: "owned" });
    expect(h.results).toEqual([expect.objectContaining({ status: "failed", stopReason: "prompt_not_received",
      error: expect.stringContaining("never received a complete session/prompt") })]);
    expect(h.writes).toEqual([]);
    expect(h.recovery.snapshot(6)).toMatchObject({ phase: "exhausted", terminalReason: "prompt_not_received" });
  });

  it("does not settle restoration, executing input, or another submission", () => {
    const h = harness();
    const input = { submissionId: "submission-live", acpSessionId: "session-live", continuation: "continue" };
    h.recovery.arm(6, input);
    expect(h.recovery.reconcile(6, input, true)).toEqual({ state: "owned" });
    expect(h.recovery.reconcile(6, { ...input, submissionId: "other" }, false)).toMatchObject({ state: "missing" });
    expect(h.results).toEqual([]);
    h.recovery.observeInput(6, line({ id: 7, method: "session/prompt", params: { sessionId: input.acpSessionId, prompt: [] } }));
    expect(h.recovery.reconcile(6, input, false)).toEqual({ state: "owned" });
    expect(h.recovery.snapshot(6)).toMatchObject({ phase: "executing" });
    expect(h.results).toEqual([]);
    expect(h.writes).toEqual([]);
  });

  it("names incomplete input without pretending it was submitted", () => {
    const h = harness();
    const input = { submissionId: "submission-partial", acpSessionId: "session-partial", continuation: "continue" };
    h.recovery.arm(6, input);
    h.recovery.observeInputBytes(6);
    expect(h.recovery.disarm(6, input.submissionId)).toBe(false);
    h.recovery.reconcile(6, input, false);
    expect(h.results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("never received a complete") });
  });

  it("disarms only the exact terminal auth-required rejection after prompt bytes", () => {
    const h = harness({ codex: true, policy: DEFAULT_REMOTE_RUNG1_POLICY });
    sendCodex(h);
    expect(h.recovery.disarm(4, "provider-submission")).toBe(false);
    h.recovery.observeOutput(4, line({ id: 17, error: { code: -32000, message: "Authentication required" } }));
    expect(h.recovery.terminalResult(4)).toMatchObject({ status: "failed", errorKind: "auth_required" });
    expect(h.recovery.disarm(4, "wrong-submission")).toBe(false);
    expect(h.recovery.disarm(4, "provider-submission")).toBe(true);
    expect(h.recovery.snapshot(4)).toBeUndefined();
    expect(h.recovery.terminalResult(4)).toBeUndefined();
    expect(h.writes).toEqual([]);
  });

  it.each([
    { kind: "auth_required", message: "Authentication required" },
    { kind: "auth_expired", message: "Failed to authenticate: OAuth session expired and could not be refreshed" },
  ])("hands a Claude $kind rejection back without retrying", ({ kind, message }) => {
    // Production 2026-10-08, claude@plex-server: this shape was retried at 2s/5s/10s, then failed.
    const h = harness({ claude: true, policy: DEFAULT_REMOTE_RUNG1_POLICY });
    sendCodex(h);
    const decision = h.recovery.observeOutput(4, line({ id: 17, error: { code: -32000, message } }));
    expect(decision.forward).not.toBeNull();
    expect(h.writes).toEqual([]);
    expect(h.recovery.terminalResult(4)).toMatchObject({ status: "failed", errorKind: kind, error: message });
    expect(h.recovery.disarm(4, "wrong-submission")).toBe(false);
    expect(h.recovery.disarm(4, "provider-submission")).toBe(true);
  });

  it.each(["quota_exhausted", "protocol_error"] as const)("does not disarm another terminal failure: %s", kind => {
    const h = harness({ kind });
    sendCodex(h);
    h.recovery.observeOutput(4, line({ id: 17, error: { code: -32000, message: "fixture failure" } }));
    expect(h.recovery.terminalResult(4)).toMatchObject({ status: "failed", errorKind: kind });
    expect(h.recovery.disarm(4, "provider-submission")).toBe(false);
  });

  it("keeps a live owner when another session or response is observed", () => {
    const h = harness({ claude: true });
    h.recovery.arm(4, { submissionId: "live-submission", acpSessionId: "live-session", continuation: "continue" });
    h.recovery.observeInput(4, line({ id: 17, method: "session/prompt", params: { sessionId: "other-session" } }));
    h.recovery.observeOutput(4, line({ id: 17, error: { message: "Failed to authenticate: OAuth session expired and could not be refreshed" } }));
    expect(h.recovery.terminalResult(4)).toBeUndefined();
    expect(h.recovery.disarm(4, "live-submission")).toBe(false);
    h.recovery.observeInput(4, line({ id: 18, method: "session/prompt", params: { sessionId: "live-session" } }));
    expect(h.recovery.reconcile(4, { submissionId: "live-submission", acpSessionId: "other-session" }, false).state).toBe("missing");
    expect(h.recovery.disarm(4, "other-submission")).toBe(false);
    expect(h.recovery.disarm(4, "live-submission")).toBe(false);
    expect(h.recovery.snapshot(4)).toMatchObject({ phase: "executing", acpSessionId: "live-session" });
    expect(h.writes).toEqual([]);
  });

  it("distinguishes eight terminal auth bindings sharing a slot without disarming a newer owner", () => {
    const h = harness({ claude: true });
    const message = "Failed to authenticate: OAuth session expired and could not be refreshed";
    for (let i = 0; i < 8; i++) {
      h.recovery.arm(4, { submissionId: `submission-${i}`, acpSessionId: "shared-session", continuation: "continue" });
      h.recovery.observeInput(4, line({ id: i, method: "session/prompt", params: { sessionId: "shared-session" } }));
      h.recovery.observeOutput(4, line({ id: i, error: { message } }));
    }
    expect(h.results.map(r => [r.submissionId, r.acpSessionId, r.errorKind])).toEqual(
      Array.from({ length: 8 }, (_, i) => [`submission-${i}`, "shared-session", "auth_expired"]));
    for (let i = 0; i < 7; i++) {
      expect(h.recovery.disarm(4, `submission-${i}`)).toBe(false);
      expect(h.recovery.reconcile(4, { submissionId: `submission-${i}`, acpSessionId: "shared-session" }, false).state).toBe("missing");
      expect(h.recovery.snapshot(4)?.submissionId).toBe("submission-7");
    }
    expect(h.recovery.disarm(4, "submission-7")).toBe(true);
    expect(h.recovery.snapshot(4)).toBeUndefined();
    expect(h.writes).toEqual([]);
  });

  it("does not disarm a backoff or a completed submission", () => {
    vi.useFakeTimers();
    const h = harness();
    sendCodex(h);
    h.recovery.observeOutput(4, line({ id: 17, error: { message: "fixture timeout" } }));
    expect(h.recovery.snapshot(4)).toMatchObject({ phase: "backoff" });
    expect(h.recovery.disarm(4, "provider-submission")).toBe(false);
    const done = harness();
    sendCodex(done);
    done.recovery.observeOutput(4, line({ id: 17, result: { stopReason: "end_turn" } }));
    expect(done.recovery.disarm(4, "provider-submission")).toBe(false);
  });

  it("continues the same session without retaining or resending the original prompt", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.recovery.arm(4, {
      submissionId: "submission-1",
      acpSessionId: "session-1",
      continuation: "continue",
    });
    const original = "ORIGINAL PRIVATE BRIEF";
    h.recovery.observeInput(4, line({ jsonrpc: "2.0", id: 17, method: "session/prompt",
      params: { sessionId: "session-1", prompt: [{ type: "text", text: original }] } }));

    const secret = "sk-live-token-that-must-not-survive";
    expect(h.recovery.observeOutput(4, line({ jsonrpc: "2.0", id: 17,
      error: { code: -32_000, message: `timed out: ${secret} /private/path` } }))).toEqual({ forward: null });
    await vi.advanceTimersByTimeAsync(25);

    expect(h.writes).toHaveLength(1);
    const retry = JSON.parse(h.writes[0]!) as any;
    expect(retry).toMatchObject({ method: "session/prompt", params: {
      sessionId: "session-1", prompt: [{ type: "text", text: "continue" }],
    } });
    expect(h.writes[0]).not.toContain(original);
    expect(h.writes[0]).not.toContain(secret);

    h.recovery.observeOutput(4, line({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: "session-1", update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "recovered answer" } },
    } }));
    const forwarded = h.recovery.observeOutput(4, line({ jsonrpc: "2.0", id: retry.id,
      result: { stopReason: "end_turn" } }));
    expect(JSON.parse(forwarded.forward!)).toMatchObject({ id: 17, result: { stopReason: "end_turn" } });
    expect(h.results).toEqual([expect.objectContaining({
      submissionId: "submission-1",
      acpSessionId: "session-1",
      status: "completed",
      text: "recovered answer",
    })]);

    // A fresh controller can still prove and adopt this exact terminal result
    // after live socket delivery or an output-log acknowledgement.
    expect(h.recovery.snapshot(4)).toMatchObject({ phase: "succeeded", retry: 0 });
    expect(h.recovery.terminalResult(4)).toEqual(h.results[0]);
    const publicRecord = JSON.stringify({ snapshots: h.snapshots, results: h.results, writes: h.writes });
    expect(publicRecord).not.toContain(secret);
    expect(publicRecord).not.toContain("/private/path");
    expect(publicRecord).not.toContain(original);
  });

  it("reports a child death as a closed terminal fact instead of stranding ownership", () => {
    const h = harness();
    h.recovery.arm(2, { submissionId: "submission-death", acpSessionId: "session-death",
      continuation: "continue" });
    h.recovery.observeInput(2, line({ id: 3, method: "session/prompt",
      params: { sessionId: "session-death", prompt: [] } }));
    h.recovery.childExited(2, "SIGKILL");
    expect(h.recovery.snapshot(2)).toMatchObject({
      phase: "exhausted",
      errorKind: "connection_closed",
      terminalReason: "child_exited",
    });
    expect(h.recovery.snapshot(2)?.promptNotReceived).toBeUndefined();
    expect(h.results).toEqual([expect.objectContaining({ status: "failed", errorKind: "connection_closed",
      error: "the agent process exited (SIGKILL) before the turn finished" })]);
    expect(h.results[0]?.stopReason).toBeUndefined();
  });

  it("says when a dying child was never sent the prompt", () => {
    const h = harness();
    h.recovery.arm(2, { submissionId: "submission-unsent", acpSessionId: "session-unsent",
      continuation: "continue" });
    // Other input is not the prompt.
    h.recovery.observeInput(2, line({ id: 2, method: "session/set_config_option",
      params: { sessionId: "session-unsent" } }));
    h.recovery.childExited(2, "SIGKILL");
    expect(h.results).toEqual([expect.objectContaining({ status: "failed", stopReason: "prompt_not_received",
      errorKind: "connection_closed",
      error: "the agent process exited (SIGKILL) before it was sent this prompt" })]);
    // The reason stays `child_exited`, which a controller watching a live child does not resend on.
    expect(h.recovery.snapshot(2)).toMatchObject({ terminalReason: "child_exited", promptNotReceived: true });
    expect(isRemoteRecoverySnapshot(h.recovery.snapshot(2))).toBe(true);
  });

  it.each([
    ["a prompt for another session", line({ id: 3, method: "session/prompt", params: { sessionId: "other" } })],
    ["part of a line", '{"jsonrpc":"2.0","id":3,"method":"session/pro'],
  ])("cannot say so after %s went to the child", (_name, input) => {
    const h = harness();
    h.recovery.arm(2, { submissionId: "submission-unknown", acpSessionId: "session-unknown",
      continuation: "continue" });
    h.recovery.observeInput(2, input);
    h.recovery.childExited(2, "code 1");
    expect(h.recovery.snapshot(2)?.promptNotReceived).toBeUndefined();
    expect(h.results[0]?.stopReason).toBeUndefined();
  });

  it("cannot say so for a turn an earlier child was already sent", () => {
    const h = harness();
    h.recovery.arm(2, { submissionId: "submission-resumed", acpSessionId: "session-resumed",
      continuation: "continue" }, true);
    // The resumed child dies while still loading the session.
    h.recovery.childExited(2, "code 1");
    expect(h.recovery.snapshot(2)?.promptNotReceived).toBeUndefined();
    expect(h.results[0]?.stopReason).toBeUndefined();
  });

  it("never hands ownership back after any prompt bytes reached the child", () => {
    const h = harness();
    h.recovery.arm(6, { submissionId: "submission-partial", acpSessionId: "session-partial",
      continuation: "continue" });
    // This models a request split before the newline/JSON boundary. The bridge
    // cannot yet name its id, but it positively knows bytes crossed the wire.
    h.recovery.observeInputBytes(6);
    expect(h.recovery.disarm(6, "submission-partial")).toBe(false);
    expect(h.recovery.snapshot(6)).toMatchObject({ phase: "armed" });
  });

  it("forwards app-owned requests for retained delivery without changing provider recovery", () => {
    const h = harness();
    h.recovery.arm(1, { submissionId: "submission-app", acpSessionId: "session-app",
      continuation: "continue" });
    h.recovery.observeInput(1, line({ id: 9, method: "session/prompt",
      params: { sessionId: "session-app", prompt: [] } }));
    const request = line({ id: 81, method: "session/request_permission", params: {} });
    expect(h.recovery.observeOutput(1, request)).toEqual({ forward: request });
    expect(h.recovery.snapshot(1)).toMatchObject({
      phase: "executing",
      disposition: "none",
    });
    expect(h.writes).toEqual([]);
  });

  it.each(["permission_denied", "model_not_found"] as const)(
    "leaves %s and every model/session decision with Seam",
    (kind) => {
      const h = harness({ kind });
      h.recovery.arm(7, { submissionId: "submission-refused", acpSessionId: "session-refused",
        continuation: "continue" });
      h.recovery.observeInput(7, line({ id: "original", method: "session/prompt",
        params: { sessionId: "session-refused", prompt: [] } }));
      expect(h.recovery.observeOutput(7, line({ id: "original", error: { message: "denied" } })).forward)
        .toContain("denied");
      expect(h.writes).toEqual([]);
      expect(h.results).toEqual([expect.objectContaining({ status: "failed",
        errorKind: kind })]);
    });

  it("cancels a pending bridge retry when the app cancels that session", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.recovery.arm(8, { submissionId: "submission-cancel", acpSessionId: "session-cancel",
      continuation: "continue" });
    h.recovery.observeInput(8, line({ id: 1, method: "session/prompt",
      params: { sessionId: "session-cancel", prompt: [] } }));
    h.recovery.observeOutput(8, line({ id: 1, error: { message: "retryable" } }));
    h.recovery.observeInput(8, line({ method: "session/cancel",
      params: { sessionId: "session-cancel" } }));
    await vi.advanceTimersByTimeAsync(100);
    expect(h.writes).toEqual([]);
    expect(h.results).toEqual([expect.objectContaining({ status: "failed", errorKind: "cancelled" })]);
  });
});

describe("#626 auth_contention waits out Claude's stale refresh lock", () => {
  const CONTENTION = "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh.";

  function failPrompt(h: ReturnType<typeof harness>, slot: number, id: string | number): { forward: string | null } {
    return h.recovery.observeOutput(slot, line({ jsonrpc: "2.0", id, error: { code: -32_603, message: CONTENTION } }));
  }

  function armAndSend(h: ReturnType<typeof harness>, slot: number): void {
    h.recovery.arm(slot, { submissionId: `submission-${slot}`, acpSessionId: `session-${slot}`, continuation: "continue" });
    h.recovery.observeInput(slot, line({ jsonrpc: "2.0", id: 17, method: "session/prompt",
      params: { sessionId: `session-${slot}`, prompt: [{ type: "text", text: "wake prompt" }] } }));
  }

  it("retries three times at 60s under the production auth-contention policy", async () => {
    vi.useFakeTimers();
    const h = harness({ kind: "auth_contention", policy: DEFAULT_REMOTE_RUNG1_POLICY });
    armAndSend(h, 5);

    expect(failPrompt(h, 5, 17)).toEqual({ forward: null });
    // The v1 schedule would have retried at 2s, 5s and 10s — all inside the
    // window in which a dead holder's lock cannot be taken over.
    await vi.advanceTimersByTimeAsync(59_999);
    expect(h.writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.writes).toHaveLength(1);
    for (let index = 0; index < 2; index++) {
      expect(failPrompt(h, 5, JSON.parse(h.writes.at(-1)!).id).forward).toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(JSON.parse(failPrompt(h, 5, JSON.parse(h.writes.at(-1)!).id).forward!)).toMatchObject({ id: 17 });
    expect(h.writes).toHaveLength(3);
    expect(h.recovery.snapshot(5)).toMatchObject({ phase: "exhausted", errorKind: "auth_contention", retry: 3 });
  });

  it("uses the provider schedule for protocol failures", async () => {
    vi.useFakeTimers();
    const h = harness({ kind: "protocol_error", policy: DEFAULT_REMOTE_RUNG1_POLICY });
    armAndSend(h, 6);
    expect(failPrompt(h, 6, 17)).toEqual({ forward: null });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.writes).toHaveLength(1);
  });

  it("stays valid for a bridge that predates the per-kind field", () => {
    // Old bridges run the v1 validator and FAIL THE SPAWN on an invalid
    // policy, so the new field must never make the policy invalid.
    expect(isRemoteRung1Policy(JSON.parse(JSON.stringify(DEFAULT_REMOTE_RUNG1_POLICY)))).toBe(true);
    const { backoffMsByKind: _dropped, ...v1Shape } = DEFAULT_REMOTE_RUNG1_POLICY;
    expect(v1Shape.backoffMs).toEqual([2_000, 5_000, 10_000]);
  });

  it("a malformed per-kind entry refuses only that override, not the retry", async () => {
    vi.useFakeTimers();
    const h = harness({ kind: "auth_contention", policy: {
      ...DEFAULT_REMOTE_RUNG1_POLICY,
      backoffMsByKind: { auth_contention: [PROVIDER_RETRY_WINDOW_MS + 1] },
    } });
    armAndSend(h, 7);
    expect(failPrompt(h, 7, 17)).toEqual({ forward: null });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.writes).toHaveLength(1);
  });
});

describe("#1365 text either side of a tool call", () => {
  const update = (value: unknown) => line({ jsonrpc: "2.0", method: "session/update",
    params: { sessionId: "same-session", update: value } });
  const say = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const tool = update({ sessionUpdate: "tool_call", toolCallId: "call", title: "run" });
  const subagentTool = update({ sessionUpdate: "tool_call", toolCallId: "child", title: "read",
    _meta: { claudeCode: { parentToolUseId: "agent-call" } } });
  const copilotSubagentTool = update({ sessionUpdate: "tool_call", toolCallId: "child", title: "run",
    kind: "execute", status: "pending", rawInput: { command: "run" },
    _meta: { "github.com/copilot": { agentId: "agent-id" } } });
  const copilotSubagentSay = update({ sessionUpdate: "agent_message_chunk", messageId: "child-message",
    content: { type: "text", text: "from the subagent" },
    _meta: { "github.com/copilot": { agentId: "agent-id" } } });

  it.each([
    ["has none", [say("Calling it."), tool, say("Done.")], "Calling it.\n\nDone."],
    ["has one newline", [say("Calling it.\n"), tool, say("Done.")], "Calling it.\n\nDone."],
    ["already has one", [say("Calling it.\n"), tool, say("\n## Done")], "Calling it.\n\n## Done"],
    ["split by the provider", [say("Half a sen"), say("tence.")], "Half a sentence."],
    ["is being written while a Claude subagent runs a tool", [say("Half a sen"), subagentTool, say("tence.")], "Half a sentence."],
    ["is being written while a Copilot subagent runs a tool", [say("Half a sen"), copilotSubagentTool, say("tence.")], "Half a sentence."],
    ["has a Copilot subagent's text arriving inside it", [say("Half a sen"), copilotSubagentSay, say("tence.")], "Half a sentence."],
    ["follows a tool call and a Copilot subagent's text", [say("Calling it."), tool, copilotSubagentSay, say("Done.")], "Calling it.\n\nDone."],
    ["starts with the tool", [tool, say("Done.")], "Done."],
  ])("when the text %s", (_name, frames, reply) => {
    const h = harness();
    h.recovery.arm(4, { submissionId: "tool-break", acpSessionId: "same-session", continuation: "continue" });
    h.recovery.observeInput(4, line({ id: 17, method: "session/prompt", params: { sessionId: "same-session" } }));
    const forwarded = frames.map(frame => h.recovery.observeOutput(4, frame).forward).join("");
    h.recovery.observeOutput(4, line({ id: 17, result: { stopReason: "end_turn" } }));
    const heard = forwarded.trim().split("\n").map(row => JSON.parse(row).params.update)
      .filter(row => row.sessionUpdate === "agent_message_chunk").map(row => row.content.text).join("");
    expect(heard).toBe(reply);
    expect(h.results[0]!.text).toBe(reply);
  });

  it("drops a Copilot subagent's text outside an armed turn too", () => {
    const h = harness();
    expect(h.recovery.observeOutput(4, copilotSubagentSay).forward).toBeNull();
    expect(h.recovery.observeOutput(4, say("Mine.")).forward).toBe(say("Mine."));
  });
});

describe("a resumed turn's text after session/load", () => {
  const update = (value: Record<string, unknown>, sessionId = "resumed") =>
    line({ method: "session/update", params: { sessionId, update: value } });
  const agent = (text: string, sessionId?: string) =>
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, sessionId);
  const user = (text: string) => update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
  const toolCall = update({ sessionUpdate: "tool_call", toolCallId: "t", title: "Bash" });
  const text = (value: string) => ({ type: "text", text: value });
  const image = { type: "image", mimeType: "image/png", data: "aGk=" };
  const prompt = (blocks: unknown[]) =>
    line({ id: 7, method: "session/prompt", params: { sessionId: "resumed", prompt: blocks } });
  const turn = { submissionId: "s", acpSessionId: "resumed", continuation: "continue" };

  /** What the first child leaves in the resume record for a turn started with `blocks`. */
  function recorded(blocks: unknown[]) {
    const h = harness();
    h.recovery.arm(4, turn);
    h.recovery.observeInput(4, prompt(blocks));
    return h.recovery.resumable(4)!;
  }

  function resumed(replay: string[], options: { record?: typeof turn; codex?: boolean; reply?: string } = {}) {
    const h = harness({ codex: options.codex });
    h.recovery.arm(4, options.record ?? recorded([text("job")]), true);
    for (const frame of replay) h.recovery.observeReplay(4, frame);
    h.recovery.observeInput(4, prompt([text("continue")]));
    h.recovery.observeOutput(4, agent(options.reply ?? "Done."));
    h.recovery.observeOutput(4, line({ id: 7, result: { stopReason: "end_turn" } }));
    return h.results[0]!;
  }

  it("keeps what the interrupted turn had said and drops earlier turns", () => {
    expect(resumed([user("first"), agent("Old."), user("job"), agent("Half."), toolCall]).text)
      .toBe("Half.\n\nDone.");
  });

  it.each([
    "continue",
    "This session is being continued from a previous conversation that ran out of context.",
    "[Request interrupted by user for tool use]",
  ])("keeps the turn's text on both sides of a later user message: %s", later => {
    expect(resumed([user("first"), agent("Old."), user("job"), agent("A. "), user(later), agent("B. ")]).text)
      .toBe("A. B. Done.");
  });

  it("keeps the text from before a provider retry when the host then restarts", async () => {
    vi.useFakeTimers();
    const first = harness();
    first.recovery.arm(4, turn);
    first.recovery.observeInput(4, prompt([text("job")]));
    first.recovery.observeOutput(4, agent("Before the error. "));
    first.recovery.observeOutput(4, line({ id: 7, error: { code: -32603, message: "provider timeout" } }));
    await vi.advanceTimersByTimeAsync(25);
    const retry = JSON.parse(first.writes[0]!).params.prompt[0].text as string;
    const replay = [user("job"), agent("Before the error. "), user(retry), agent("After it. ")];
    expect(resumed(replay, { record: first.recovery.resumable(4)! }).text)
      .toBe("Before the error. After it. Done.");
  });

  it("starts at the last copy of a prompt that was sent twice", () => {
    expect(resumed([user("job"), agent("Old."), user("job"), agent("New. ")]).text).toBe("New. Done.");
  });

  it("finds a prompt of several blocks, whatever surrounds its text", () => {
    const record = recorded([text("job  \n"), image]);
    const replayedImage = update({ sessionUpdate: "user_message_chunk", content: image });
    expect(resumed([user("first"), agent("Old."), user("job"), replayedImage, agent("Half. "), user("continue")],
      { record }).text).toBe("Half. Done.");
  });

  it("finds a prompt Copilot replays with a resource link after it", () => {
    const linked = user("job  \n\n[Resource link: file:///tmp/a.bin]");
    expect(resumed([user("first"), agent("Old."), linked, agent("A. "), user("continue"), agent("B. ")],
      { record: recorded([text("job  ")]) }).text).toBe("A. B. Done.");
  });

  it.each([
    { name: "the replayed text differs", record: undefined },
    { name: "the record predates the hash", record: turn },
  ])("keeps only what follows the last prompt when $name", ({ record }) => {
    const replay = [user("first"), agent("Old."), user("job, rewritten"), agent("Half. ")];
    expect(resumed(replay, { record }).text).toBe("Half. Done.");
  });

  it("carries the prompt's hash over to a second restart", () => {
    const record = recorded([text("job")]);
    const h = harness();
    h.recovery.arm(4, record, true);
    h.recovery.observeInput(4, prompt([text("continue")]));
    expect(record).toHaveProperty("promptHash");
    expect(h.recovery.resumable(4)).toEqual(record);
  });

  it("keeps nothing when the replay shows no prompt, or belongs to another session", () => {
    expect(resumed([agent("Old.")]).text).toBe("Done.");
    expect(resumed([user("job"), agent("Child.", "child-session")]).text).toBe("Done.");
  });

  it("does not let earlier turns reach the result limit", () => {
    const result = resumed([user("first"), agent("x".repeat(3 * 1024 * 1024)), user("job")]);
    expect(result).toMatchObject({ status: "completed", text: "Done." });
  });

  it("still sees a Codex failure sent as reply text", () => {
    const capacity = "Selected model is at capacity. Please try a different model.";
    const result = resumed([user("first"), agent("Old."), user("job")], { codex: true, reply: capacity });
    expect(result.status).toBe("failed");
  });
});

describe("#1497 Copilot's own error line", () => {
  const chunk = (text: string, messageId?: string) => line({ method: "session/update", params: { sessionId: "s",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}) } } });
  const armed = (opts: Parameters<typeof harness>[0] = {}) => {
    const h = harness({ copilot: true, ...opts });
    h.recovery.arm(4, { submissionId: "one", acpSessionId: "s", continuation: "continue" });
    h.recovery.observeInput(4, line({ id: 17, method: "session/prompt", params: {
      sessionId: "s", prompt: [{ type: "text", text: "brief" }] } }));
    return h;
  };
  const end = (id: unknown) => line({ id, result: { stopReason: "end_turn" } });

  it("retries a server error, and its retry notices do not refill the budget", async () => {
    vi.useFakeTimers();
    const h = armed({ policy: { ...policy, retryableErrorKinds: ["server_error"] } });
    const failed = "Error: Failed to get response from the AI model; retried 5 times Last error: 500 The server had an error";
    const fail = (id: unknown) => {
      expect(h.recovery.observeOutput(4, chunk("Info: Request failed due to a transient API error. Retrying...")).forward)
        .not.toBeNull();
      expect(h.recovery.observeOutput(4, chunk(failed)).forward).toBeNull();
      return h.recovery.observeOutput(4, end(id)).forward;
    };
    expect(fail(17)).toBeNull();
    await vi.advanceTimersByTimeAsync(25);
    expect(JSON.parse(fail(JSON.parse(h.writes[0]!).id)!)).toMatchObject({ id: 17, error: { message: failed } });
    expect(h.writes).toHaveLength(1);
  });

  it("holds the line for a named profile too", () => {
    const h = armed({ agentId: "copilot-work" });
    const rejected = "Error: 400 injected provider failure";
    expect(h.recovery.observeOutput(4, chunk(rejected)).forward).toBeNull();
    expect(JSON.parse(h.recovery.observeOutput(4, end(17)).forward!)).toMatchObject({ id: 17, error: { message: rejected } });
  });

  it("forwards a model reply that reads like one", () => {
    const h = armed();
    const reply = chunk("Error: 400 quoted by the model", "reply");
    expect(JSON.parse(h.recovery.observeOutput(4, reply).forward!)).toEqual(JSON.parse(reply));
    expect(JSON.parse(h.recovery.observeOutput(4, end(17)).forward!)).toMatchObject({ result: { stopReason: "end_turn" } });
  });
});
