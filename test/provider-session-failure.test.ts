import { describe, expect, it } from "vitest";
import {
  classifyCodexError, classifyClaudeError,
  sessionFailureError, readSessionFailure, codexReplyFailure, CodexReplyGate, CopilotReplyGate,
} from "@seam/adapters";
import { classifyCopilotError } from "../packages/adapters/src/profiles/copilot.js";

const rollout = JSON.stringify({ type: "error", error: {
  message: "model 'gpt-6.1-sol' is not enabled in rustponsesapi", type: "invalid_request_error", param: null, code: null,
}, status: 400 });

function terminal(title: string, category = "service", actions: string[] = ["retry"], severity = "error") {
  return { stopReason: "end_turn", _meta: { jetbrains: { air: { version: 1, sessionFailure: {
    id: "turn:error", revision: 1, category, severity, title, actions,
  } } } } };
}

describe("observed provider failures", () => {
  it("recognises the rollout 400 in the provider's terminal AIR metadata", () => {
    const error = sessionFailureError(terminal(rollout))!;
    expect(error.message).toBe(rollout);
    expect(error.data).toMatchObject({ status: 400, code: null, providerResponse: { error: { type: "invalid_request_error" } } });
    expect(classifyCodexError(error)).toMatchObject({ errorKind: "overloaded", sourceKind: "invalid_request_error" });
    expect(classifyCodexError(Object.assign(new Error("Internal error"), { data: JSON.parse(rollout) }))).toMatchObject({ errorKind: "overloaded" });
  });

  it("retains typed failure details when the title is only a summary", () => {
    const result = terminal("Provider rejected request");
    const frame = { ...result, _meta: { jetbrains: { air: { version: 1, sessionFailure: {
      ...result._meta.jetbrains.air.sessionFailure, details: rollout,
    } } } } };
    const error = sessionFailureError(frame)!;
    expect(error.message).toBe(`Provider rejected request\n${rollout}`);
    expect(error.data.status).toBe(400);
    expect(classifyCodexError(error).errorKind).toBe("overloaded");
  });

  it("recognises the exact September 27 capacity reply, not prose discussing it", () => {
    const text = "Selected model is at capacity. Please try a different model.";
    expect(classifyCodexError(codexReplyFailure(text)!)).toMatchObject({ errorKind: "overloaded" });
    expect(classifyCodexError(sessionFailureError(terminal(text))!)).toMatchObject({ errorKind: "overloaded" });
    expect(codexReplyFailure(`The agent said: ${text}`)).toBeUndefined();
    expect(codexReplyFailure(`\`\`\`json\n${rollout}\n\`\`\``)).toBeUndefined();
    expect(codexReplyFailure(`Here is the error:\n${rollout}`)).toBeUndefined();
  });

  it("does not turn an unknown model or another HTTP 400 into a rollout retry", () => {
    const unknown = JSON.stringify({ type: "error", error: { message: "The model 'not-a-model' does not exist",
      type: "invalid_request_error", code: "model_not_found" }, status: 400 });
    expect(classifyCodexError(sessionFailureError(terminal(unknown))!)).toMatchObject({ errorKind: "model_not_found" });
    const bad = JSON.stringify({ type: "error", error: { message: "Invalid input", type: "invalid_request_error", code: null }, status: 400 });
    expect(classifyCodexError(codexReplyFailure(bad)!)).toMatchObject({ errorKind: "invalid_request" });
  });

  it.each([
    ["server_error", undefined, "server_error"],
    ["server_error", 529, "overloaded"],
    ["overloaded", 529, "overloaded"],
  ])("preserves Claude ACP %s / %s as %s", (errorKind, status, expected) => {
    const error = Object.assign(new Error("Overloaded"), { data: { errorKind, status } });
    expect(classifyClaudeError(error).errorKind).toBe(expected);
  });

  it("uses AIR's agent-owned categories without treating warnings as terminal", () => {
    const metadata = terminal("temporary provider failure", "service", ["retry"]);
    expect(classifyClaudeError(sessionFailureError(metadata)!)).toMatchObject({ errorKind: "server_error" });
    expect(readSessionFailure(terminal("retrying internally", "service", ["retry"], "warning"))).toMatchObject({ severity: "warning" });
    expect(sessionFailureError(terminal("retrying internally", "service", ["retry"], "warning"))).toBeUndefined();
    expect(sessionFailureError({ stopReason: "end_turn" })).toBeUndefined();
  });

  it("splits a retryable throttle from exhausted quota and login", () => {
    expect(classifyCodexError(sessionFailureError(terminal("throttled", "limit", ["retry"]))!).errorKind).toBe("rate_limit");
    expect(classifyCodexError(sessionFailureError(terminal("You've hit your usage limit", "limit", []))!).errorKind).toBe("quota_exhausted");
    expect(classifyClaudeError(sessionFailureError(terminal("sign in", "access", ["login"]))!).errorKind).toBe("auth_required");
  });

  it("holds a split legacy error and flushes an ordinary answer intact", () => {
    const gate = new CodexReplyGate();
    for (const chunk of [rollout.slice(0, 9), rollout.slice(9, 70), rollout.slice(70)]) expect(gate.push(chunk)).toBe("");
    expect(gate.failure()?.message).toBe(rollout);
    const normal = new CodexReplyGate();
    expect(normal.push("Selected ")).toBe("");
    expect(normal.push("files updated.")).toBe("Selected files updated.");
    expect(normal.push(" Done.")).toBe(" Done.");
    expect(normal.failure()).toBeUndefined();
    const json = new CodexReplyGate();
    const reply = '{"answer":42}';
    expect(json.push(reply)).toBe(reply);
    expect(json.failure()).toBeUndefined();
    expect(json.flush()).toBe("");
  });
});

describe("a rejected request is not retried (#1495)", () => {
  const rejected = (message: string, code: string | null = null) =>
    JSON.stringify({ error: { type: "invalid_request_error", message, code } });
  const failed = (title: string, category?: string, actions?: string[]) =>
    sessionFailureError(terminal(title, category, actions))!;

  it.each([
    ["API Error: 400 injected provider failure", "invalid_request"],
    ["Prompt is too long", "context_length"],
    ["API Error: an image in the conversation could not be processed and was removed.", "invalid_request"],
    ["API Error: 500 Internal server error", "server_error"],
    ["API Error: 529 Overloaded", "server_error"],
  ])("classifies Claude's %s", (title, kind) => {
    expect(classifyClaudeError(failed(title)).errorKind).toBe(kind);
  });

  it.each([
    [rejected("injected provider failure"), "invalid_request"],
    [JSON.stringify(JSON.parse(rejected("Invalid image", "invalid_image")), null, 2), "invalid_request"],
    [`unexpected status 400 Bad Request: ${rejected("Unsupported value")}`, "invalid_request"],
    [rejected("Too many tokens", "context_length_exceeded"), "context_length"],
    [JSON.stringify({ detail: "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account." }), "model_not_found"],
    [JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error",
      message: "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account." } }), "invalid_request"],
    [JSON.stringify({ detail: "Bad Request" }), "server_error"],
    [`unexpected status 503 Service Unavailable: ${JSON.stringify({ detail: "Unable to verify access. Please try again." })}`, "server_error"],
    [rejected("model 'fixture' is not enabled in rustponsesapi"), "server_error"],
    [`unexpected status 500 Internal Server Error: ${rejected("Broken")}`, "server_error"],
    [JSON.stringify({ error: { type: "server_error", message: "The server had an error" } }), "server_error"],
  ])("classifies Codex's %s", (title, kind) => {
    expect(classifyCodexError(failed(title)).errorKind).toBe(kind);
  });

  it.each([
    ["limit", ["retry"], "rate_limit"],
    ["limit", [], "quota_exhausted"],
    ["access", ["login"], "auth_required"],
  ])("keeps the wrapper's %s %j label", (category, actions, kind) => {
    expect(classifyClaudeError(failed("API Error: 400 refused", category, actions)).errorKind).toBe(kind);
    expect(classifyCodexError(failed(rejected("refused"), category, actions)).errorKind).toBe(kind);
  });
});

describe("Copilot's own error lines (#1497)", () => {
  // As Copilot CLI 1.0.129 wrote them against a fake provider.
  const retried = "Error: Failed to get response from the AI model; retried 5 times (total retry wait time: 15.11 seconds) Last error:";
  it.each([
    ["Error: 400 injected provider failure", "invalid_request"],
    [`${retried} 429 Rate limit reached for requests`, "rate_limit"],
    [`${retried} 500 The server had an error`, "server_error"],
    ["Error: Authentication failed with provider at http://127.0.0.1:9/v1 (HTTP 401).", "auth_required"],
    ["Error: The provider rejected the prompt as too long, but automatic recovery could not reduce it. Reduce context before retrying.", "context_length"],
  ])("classifies %s", (text, kind) => {
    const gate = new CopilotReplyGate();
    expect(gate.push(text)).toBe("");
    expect(classifyCopilotError(gate.failure()).errorKind).toBe(kind);
  });

  it("keeps the failure across later CLI lines and drops it when the model replies", () => {
    const gate = new CopilotReplyGate();
    expect(gate.push("Error: 400 injected provider failure")).toBe("");
    expect(gate.push("Info: Operation cancelled by user")).toBe("Info: Operation cancelled by user");
    expect(gate.failure()?.message).toBe("Error: 400 injected provider failure");
    expect(gate.push("Carrying on.", "reply")).toBe("Error: 400 injected provider failureCarrying on.");
    expect(gate.failure()).toBeUndefined();
  });
});
