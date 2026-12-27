import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestError } from "@agentclientprotocol/sdk";
import { classifyAgyError, classifyClaudeError, classifyCodexError, readErrorClassification, resolveError, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { ReauthParked } from "../packages/core/src/core/reauth-negotiation.js";
import type { ClaudeCredentialFacts } from "../packages/core/src/core/claude-oauth-contention.js";
import { DEFAULT_ERROR_RULES } from "../packages/core/src/core/error-resolution-rules.js";
import { BootAcquisitionExhaustedError, isRetryableBootAcquisitionError } from "../packages/core/src/core/dispatch/acquisition-phase.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import { fastProviderRetryClock } from "./helpers/provider-retry-clock.js";

beforeEach(fastProviderRetryClock);
afterEach(() => vi.restoreAllMocks());

function fixture(error: unknown, classifyError?: AgentAdapter["classifyError"], agentId = "claude",
  bridgeHealth?: ConstructorParameters<typeof AgentRuntime>[0]["bridgeHealth"],
  claudeCredentialFacts?: () => ClaudeCredentialFacts | undefined) {
  const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), child() { return this; } };
  const profile = { id: agentId, classifyError, spawn: () => { throw error; } } as unknown as AgentAdapter;
  const runtime = new AgentRuntime({ profile, logger: logger as unknown as Logger, bridgeHealth, claudeCredentialFacts, spawnFn: () => { throw error; } });
  const prompt = vi.fn().mockRejectedValue(error);
  Object.assign(runtime, { connection: { prompt, newSession: prompt, loadSession: prompt }, sessionId: "dispatch:fixture-session", promptCapabilities: {} });
  return { runtime, logger, prompt };
}

describe("#441 real runtime boundary to pure resolver (no providers)", () => {
  it("keeps an unbound AGY failure and its reason without sending continue or replay", async () => {
    const reason = "AGY never bound a native conversation for this prompt, so it can't be continued.";
    const original = new RequestError(-32603, `native AGY exited_early\n${reason}`, {
      errorKind: "unclassified", agentId: "agy", code: "exited_early", continuationUnavailable: reason,
    });
    const { runtime, prompt } = fixture(original, classifyAgyError, "agy");
    await expect(runtime.prompt("original isolated brief", undefined, { recoveryScope: "ephemeral" }))
      .rejects.toBe(original);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(original.message).toContain("native AGY exited_early");
    expect(original.data).toMatchObject({ continuationUnavailable: reason });
  });

  it("continues a bound AGY session through the same runtime and ACP identity", async () => {
    const original = new RequestError(-32603, "native AGY exited_early: unclassified", {
      errorKind: "unclassified", agentId: "agy", exitCode: 52,
    });
    const { runtime, prompt } = fixture(original, classifyAgyError, "agy");
    prompt.mockRejectedValueOnce(original).mockResolvedValue({ stopReason: "end_turn" });
    await expect(runtime.prompt("original isolated brief", undefined, { recoveryScope: "ephemeral" }))
      .resolves.toMatchObject({ stopReason: "end_turn" });
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(prompt.mock.calls[1]?.[0]).toMatchObject({
      sessionId: "dispatch:fixture-session", prompt: [{ type: "text", text: expect.stringMatching(/^continue\n/) }],
    });
    expect(prompt.mock.calls[1]?.[0].prompt[0].text).not.toContain("original isolated brief");
  });

  it("calls the adapter and makes rate_limit a field on the thrown ACP error", async () => {
    const original = new RequestError(-32603,
      "Internal error: Server is temporarily limiting requests (not your usage limit) · Rate limited", { trace: "retained" });
    const classify = vi.fn(classifyClaudeError);
    const { runtime, logger, prompt } = fixture(original, classify);
    const thrown = await runtime.prompt("fixture").catch((error: unknown) => error);
    expect(thrown).toBe(original);
    expect(classify).toHaveBeenCalledExactlyOnceWith(original);
    expect(original.data).toMatchObject({ trace: "retained", errorKind: "rate_limit", agentId: "claude" });
    expect(resolveError(readErrorClassification(thrown)!, DEFAULT_ERROR_RULES))
      .toMatchObject({ errorKind: "rate_limit", transience: "transient", startRung: 1 });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "claude", errorKind: "rate_limit", operation: "session/prompt",
        errorMessage: original.message, errorCode: -32603, errorStatus: null, errorData: { trace: "retained" } }),
      "adapter error classified");
    expect(prompt).toHaveBeenCalledTimes(8);
  });

  it.each(["missing", "unrecognized", "throws"] as const)("%s classifier is attributable unclassified, not invisible", async (mode) => {
    const original = new Error("temporarily limiting requests · Rate limited");
    const classifier = mode === "missing" ? undefined : mode === "throws" ? () => { throw new Error("classifier bug"); }
      : () => ({ errorKind: "unclassified" as const, agentId: "fixture" });
    const { runtime, logger } = fixture(original, classifier, "fixture");
    const thrown = await runtime.prompt("fixture").catch((error: unknown) => error);
    expect(thrown).toBe(original);
    expect(readErrorClassification(thrown)).toMatchObject({ errorKind: "unclassified", agentId: "fixture" });
    expect(resolveError(readErrorClassification(thrown)!, DEFAULT_ERROR_RULES))
      .toMatchObject({ ruleId: null, startRung: 1, action: "recover", surface: true });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "fixture", errorKind: "unclassified", operation: "session/prompt",
        errorMessage: original.message, errorCode: null, errorStatus: null }), "adapter error classified");
  });

  it.each([
    { status: 529, code: "overloaded_error", message: "Overloaded" },
    { httpStatus: 400, code: "unknown_provider_code", message: "provider rejected request" },
  ])("logs the original provider payload before classification replaces its data", async (data) => {
    const original = new RequestError(-32603, "Internal error", data);
    const { runtime, logger } = fixture(original, () => { throw new Error("classifier bug"); }, "fixture");
    await expect(runtime.prompt("fixture")).rejects.toBe(original);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "fixture", errorKind: "unclassified", errorMessage: "Internal error", errorCode: -32603,
      errorStatus: "status" in data ? data.status : data.httpStatus, errorData: data,
    }), "adapter error classified");
    expect(data).not.toHaveProperty("errorKind");
  });

  it.each(["primitive", "frozen", "readonly-data"] as const)("preserves %s failures instead of throwing a classification assignment error", async (shape) => {
    const original = shape === "primitive" ? "provider failure" : shape === "frozen" ? Object.freeze(new Error("provider failure"))
      : Object.defineProperty(new Error("provider failure"), "data", { value: { trace: 1 }, writable: false, enumerable: true });
    const { runtime, logger } = fixture(original);
    const thrown = await runtime.prompt("fixture").catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("provider failure");
    expect(readErrorClassification(thrown)).toMatchObject({ errorKind: "unclassified", agentId: "claude" });
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: "provider failure", errorCode: null, errorStatus: null,
    }), "adapter error classified");
  });

  it.each(["start", "session/new", "session/load"] as const)("classifies %s failures as well as prompts", async (operation) => {
    const original = new RequestError(-32603, "Internal error: Failed to authenticate: OAuth session expired and could not be refreshed",
      { errorKind: "authentication_failed" });
    const { runtime, logger } = fixture(original, classifyClaudeError);
    if (operation === "start") Object.assign(runtime, { connection: undefined });
    const call = operation === "start" ? runtime.start() : operation === "session/new"
      ? runtime.newSession({ cwd: "/fixture" }) : runtime.loadSession({ sessionId: "fixture-session", cwd: "/fixture" });
    const thrown = await call.catch(error => error);
    if (operation === "session/load") {
      expect(thrown).toBeInstanceOf(ReauthParked);
      expect(thrown.cause).toBe(original);
      expect(readErrorClassification(thrown)).toMatchObject({ errorKind: "auth_expired", agentId: "claude" });
    } else {
      expect(thrown).toBe(original);
    }
    expect(readErrorClassification(original)).toMatchObject({ errorKind: "auth_expired", agentId: "claude" });
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ agentId: "claude", errorKind: "auth_expired", operation,
      errorMessage: original.message, errorCode: -32603, errorData: { errorKind: "authentication_failed" } }), "adapter error classified");
  });

  it("parks a prompt when the refresh token is dead and does not park when it is still valid or unreadable", async () => {
    const expired = new RequestError(-32603,
      "Failed to authenticate: OAuth session expired and could not be refreshed https://device.example.com/start code ABCD-EFGH",
      { errorKind: "authentication_failed" });
    const dead = fixture(expired, classifyClaudeError, "claude", undefined,
      () => ({ refreshTokenExpiresAt: 1 }));
    await expect(dead.runtime.prompt("fixture")).rejects.toBeInstanceOf(ReauthParked);
    expect(dead.prompt).toHaveBeenCalledTimes(1);

    const valid = fixture(expired, classifyClaudeError, "claude", undefined,
      () => ({ refreshTokenExpiresAt: Date.now() + 86_400_000 }));
    await expect(valid.runtime.prompt("fixture")).rejects.toBe(expired);
    expect(valid.prompt).toHaveBeenCalledTimes(1);

    const unreadable = fixture(expired, classifyClaudeError, "claude", undefined,
      () => ({ refreshTokenExpiresAt: null }));
    await expect(unreadable.runtime.prompt("fixture")).rejects.toBe(expired);

    const bridge = Object.assign(new RequestError(-32603, expired.message, { errorKind: "authentication_failed" }), { closeCode: 4001 });
    const rejected = fixture(bridge, classifyClaudeError, "claude", undefined,
      () => ({ refreshTokenExpiresAt: 1 }));
    await expect(rejected.runtime.prompt("fixture")).rejects.toBe(bridge);
  });

  it("surfaces the Codex workspace-routing 401 from session/new as a non-retryable auth failure", async () => {
    // Production 2026-10-05: ledger, ingest result and compaction error all said only "Internal error".
    const original = new RequestError(-32603, "Internal error", { details: "workspace routing discovery unauthorized (401)" });
    const { runtime, prompt } = fixture(original, classifyCodexError, "codex");
    const error = await runtime.newSession({ cwd: "/tmp" }).then(() => undefined, (err: unknown) => err);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(readErrorClassification(error)).toMatchObject({ errorKind: "auth_required", agentId: "codex",
      details: "workspace routing discovery unauthorized (401)" });
    expect((error as Error).message).toContain("workspace routing discovery unauthorized (401)");
    expect(isRetryableBootAcquisitionError(error)).toBe(false);
  });

  it("surfaces Codex's oversized input refusal without continuing the conversation", async () => {
    const title = "Input exceeds the maximum length of 1048576 characters.";
    const { runtime, prompt } = fixture(new Error("unused"), classifyCodexError, "codex");
    prompt.mockResolvedValueOnce({ stopReason: "end_turn", _meta: { jetbrains: { air: {
      sessionFailure: { id: "fixture", category: "service", severity: "error", title, actions: ["retry", "new_session"] },
    } } } }).mockResolvedValue({ stopReason: "end_turn" });
    await expect(runtime.prompt("original message")).rejects.toThrow(title);
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("surfaces an unmapped seed failure without submitting a continuation", async () => {
    const original = new RequestError(-32603, "Codex encountered an internal error.", {
      errorKind: "server_error", agentId: "codex",
    });
    const { runtime, prompt } = fixture(original, classifyCodexError, "codex");
    prompt.mockRejectedValueOnce(original).mockResolvedValue({ stopReason: "end_turn" });
    // The seed's caller can only attach the session after the original seed succeeds.
    await expect(runtime.prompt("reconstruction seed", undefined, { retryOriginalOnly: true })).rejects.toBe(original);
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("keeps the load RPC cause and stderr through error classification", async () => {
    const original = new RequestError(-32603, "Internal error", { trace: "native-resume" });
    const { runtime } = fixture(original, undefined, "codex");
    Object.assign(runtime, { stderrRing: ["native thread/resume failed: session is busy"] });
    const thrown = await runtime.loadSession({ sessionId: "fixture-session", cwd: "/fixture" })
      .catch(error => error);
    expect(thrown.message).toContain("Internal error");
    expect(thrown.message).toContain("native thread/resume failed: session is busy");
    expect(thrown).toMatchObject({ code: -32603, cause: original,
      data: { trace: "native-resume", agentId: "codex", errorKind: "unclassified" } });
  });

  it("carries Claude's unavailable-session SDK error through load stderr without a prompt", async () => {
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const original = RequestError.resourceNotFound(sessionId);
    const agentId = "claude-office";
    const { runtime, logger, prompt } = fixture(original, error => classifyClaudeError(error, agentId), agentId);
    const load = vi.fn().mockRejectedValue(original);
    const request = vi.fn().mockRejectedValue(new RequestError(-32002, "Resource not found", { sessionId }));
    Object.assign(runtime, { connection: { loadSession: load, prompt, request },
      stderrRing: ["synthetic resume diagnostics"] });
    const thrown = await runtime.loadSession({ sessionId, cwd: "/fixture" }).catch(error => error);
    expect(load).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId, cwd: "/fixture" }));
    expect(request).toHaveBeenCalledExactlyOnceWith("session/status", { sessionId });
    expect(prompt).not.toHaveBeenCalled();
    expect(thrown).toMatchObject({ code: -32002, cause: original,
      data: { uri: sessionId, errorKind: "session_gone", agentId } });
    expect(thrown.message).toContain(original.message);
    expect(thrown.message).toContain("synthetic resume diagnostics");
    const classification = readErrorClassification(thrown)!;
    expect(classification).toMatchObject({ errorKind: "session_gone", agentId, details: original.message });
    expect(isRetryableBootAcquisitionError(thrown)).toBe(false);
    expect(resolveError(classification, DEFAULT_ERROR_RULES)).toMatchObject({
      startRung: 4, action: "recover", sessionUsable: "no",
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
      agentId, operation: "session/load", errorKind: "session_gone", errorCode: -32002,
      errorMessage: original.message, errorData: expect.objectContaining({ uri: sessionId }),
    }), "adapter error classified");
  });

  it("keeps the conversation when session/status fails", async () => {
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const original = RequestError.resourceNotFound(sessionId);
    const { runtime } = fixture(original, classifyClaudeError);
    const request = vi.fn().mockRejectedValue(new RequestError(-32603, "Internal error", { details: "EACCES" }));
    Object.assign(runtime, { connection: { loadSession: vi.fn().mockRejectedValue(original), request } });
    const thrown = await runtime.loadSession({ sessionId, cwd: "/fixture" }).catch(error => error);
    expect(request).toHaveBeenCalledExactlyOnceWith("session/status", { sessionId });
    expect(readErrorClassification(thrown)).toMatchObject({ errorKind: "unclassified", sourceKind: "session_kept" });
    expect(isRetryableBootAcquisitionError(thrown)).toBe(true);
  });

  it("leaves the agent's stderr out of the message for a kept conversation", async () => {
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const original = RequestError.resourceNotFound(sessionId);
    const { runtime } = fixture(original, classifyClaudeError);
    Object.assign(runtime, { stderrRing: Array.from({ length: 40 }, (_, i) => `stderr line ${i} ${"x".repeat(200)}`),
      connection: { loadSession: vi.fn().mockRejectedValue(original),
        request: vi.fn().mockResolvedValue({ status: "saved" }) } });
    const thrown = await runtime.loadSession({ sessionId, cwd: "/fixture" }).catch(error => error);
    expect(thrown.message.length).toBeGreaterThan(3000);
    const exhausted = new BootAcquisitionExhaustedError(6, thrown);
    expect(exhausted.message).toContain(original.message);
    expect(exhausted.message).not.toContain("agent stderr");
    expect(exhausted.message.length).toBeLessThan(400);
    expect(exhausted.cause).toBe(thrown);
  });

  const missingId = "11111111-2222-4333-8444-555555555555";
  it.each([
    ["Claude's old wording", "claude", classifyClaudeError, RequestError.resourceNotFound(missingId), "session_gone"],
    ["Claude's new wording", "claude", classifyClaudeError,
      new RequestError(-32002, "Resource not found", { sessionId: missingId }), "unclassified"],
    ["Codex's wording", "codex", classifyCodexError,
      new RequestError(-32002, `Session not found: ${missingId}`, { sessionId: missingId }), "session_gone"],
  ])("leaves %s to the agent's classifier without session/status", async (_name, agentId, classify, original, errorKind) => {
    const { runtime } = fixture(original, classify, agentId);
    const request = vi.fn().mockRejectedValue(RequestError.methodNotFound("session/status"));
    Object.assign(runtime, { connection: { loadSession: vi.fn().mockRejectedValue(original), request } });
    const thrown = await runtime.loadSession({ sessionId: missingId, cwd: "/fixture" }).catch(error => error);
    expect(request).toHaveBeenCalledExactlyOnceWith("session/status", { sessionId: missingId });
    expect(readErrorClassification(thrown)).toMatchObject({ errorKind, agentId });
    expect(readErrorClassification(thrown)!.sourceKind).not.toBe("session_kept");
  });

  it("leaves a successful prompt unchanged and emits no failure metric", async () => {
    const classify = vi.fn(classifyClaudeError);
    const { runtime, logger, prompt } = fixture(new Error("unused"), classify);
    prompt.mockResolvedValue({ stopReason: "end_turn" });
    await expect(runtime.prompt("fixture")).resolves.toMatchObject({ stopReason: "end_turn", cancelled: false });
    expect(classify).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("#487 child-owner health precedes the recovery verdict", () => {
  const nativeExit = () => new RequestError(-32603, "Internal error: native AGY exited_early", { code: "exited_early" });
  function remote(error = nativeExit(), reply: unknown = { health: [{ slot: 7, alive: true }] }) {
    const sendCmd = vi.fn(async () => reply);
    const h = fixture(error, classifyAgyError, "agy", { sendCmd });
    Object.assign(h.runtime, { child: { slot: 7 } });
    return { ...h, sendCmd, error };
  }

  it("does not classify a live adapter as agent_exit, preserving the failed native turn", async () => {
    const h = remote();
    const thrown = await h.runtime.prompt("fixture").catch(error => error);
    expect(thrown).toBe(h.error);
    expect(thrown.message).toBe("Internal error: native AGY exited_early");
    expect(thrown.data).toMatchObject({ code: "exited_early", errorKind: "protocol_error", agentId: "agy" });
    expect(thrown.data.details).toContain("bridge slot 7 is alive");
    expect(resolveError(readErrorClassification(thrown)!, DEFAULT_ERROR_RULES).errorKind).toBe("protocol_error");
    expect(h.sendCmd).toHaveBeenCalledExactlyOnceWith("listSlots", {});
    expect(h.prompt).toHaveBeenCalledTimes(8);
    expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ errorKind: "protocol_error", operation: "session/prompt" }), "adapter error classified");
    expect(h.logger.warn).not.toHaveBeenCalledWith(expect.objectContaining({ errorKind: "agent_exit" }), "adapter error classified");
  });

  it("retains an exit diagnosis when the owning bridge explicitly reports dead", async () => {
    const h = remote(nativeExit(), { health: [{ slot: 7, alive: false }] });
    const thrown = await h.runtime.prompt("fixture").catch(error => error);
    expect(readErrorClassification(thrown)?.errorKind).toBe("agent_exit");
    expect(h.sendCmd).toHaveBeenCalledOnce();
    expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ slot: 7, alive: false }), "bridge slot health consulted before exit classification");
  });

  it.each([
    ["old bridge", { slots: [7] }], ["missing slot", { health: [{ slot: 8, alive: true }] }],
    ["malformed health", { health: [{ slot: 7, alive: "true" }] }], ["null reply", null],
  ])("%s has no opinion, not evidence of death", async (_name, reply) => {
    const h = remote(nativeExit(), reply);
    const thrown = await h.runtime.prompt("fixture").catch(error => error);
    // Retain the adapter's original report, never derive an exit from absence.
    expect(readErrorClassification(thrown)?.errorKind).toBe("agent_exit");
    expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ alive: null }), "bridge slot health consulted before exit classification");
    expect(thrown.data.details ?? "").not.toContain("bridge slot");
  });

  it("failed / timed-out health probes do not mask the original failure", async () => {
    const h = remote(); h.sendCmd.mockRejectedValue(new Error("Command 'listSlots' timed out after 15s"));
    await expect(h.runtime.prompt("fixture")).rejects.toBe(h.error);
    expect(readErrorClassification(h.error)?.errorKind).toBe("agent_exit");
    expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ slot: 7 }), "bridge slot health unavailable; no process-liveness opinion");
  });

  it("never promotes another error to agent_exit, even with absent health", async () => {
    const error = new RequestError(-32603, "native AGY protocol_error", { code: "protocol_error" });
    const h = remote(error, { slots: [] });
    await expect(h.runtime.prompt("fixture")).rejects.toBe(error);
    expect(readErrorClassification(error)?.errorKind).toBe("protocol_error");
    expect(h.sendCmd).not.toHaveBeenCalled();
  });

  it("leaves local exit classification alone and skips health for successful turns", async () => {
    const local = fixture(nativeExit(), classifyAgyError, "agy");
    expect(readErrorClassification(await local.runtime.prompt("fixture").catch(error => error))?.errorKind).toBe("agent_exit");
    const h = remote(); h.prompt.mockResolvedValue({ stopReason: "end_turn" });
    await expect(h.runtime.prompt("fixture")).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(h.sendCmd).not.toHaveBeenCalled();
  });
});
