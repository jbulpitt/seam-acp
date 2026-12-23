/**
 * #440 — adapters emit structured error classification.
 *
 * Fixtures are shapes captured from `journalctl -u seam-acp`, not invented
 * provider payloads. A test that still passes with its matcher deleted is
 * not covering that classification.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RequestError } from "@agentclientprotocol/sdk";
import {
  classifiedErrorData,
  classifyAgyError,
  classifyAndAttach,
  classifyClaudeError,
  classifyCodexError,
  classifyCopilotError,
  classifyGrokError,
  copilotNoModelConfigError,
  grokExitBeforeBillingError,
  makeClaudeProfile,
  makeCodexProfile,
  makeCopilotProfile,
  makeGrokProfile,
  parseExitCause,
  readErrorClassification,
  type AdapterErrorKind,
} from "@seam/adapters";

const adaptersRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../packages/adapters/src");

/** DispatchTurnError as logged: type/name/message/output/workerError, data absent. */
function dispatchTurn(message: string, extra: { output?: string; workerError?: string } = {}) {
  const err = new Error(message) as Error & {
    name: string;
    output: string;
    workerError?: string;
    data?: unknown;
  };
  err.name = "DispatchTurnError";
  err.output = extra.output ?? "";
  if (extra.workerError !== undefined) err.workerError = extra.workerError;
  return err;
}

function requestError(message: string, data: unknown, code = -32603) {
  return new RequestError(code, message, data);
}

function expectKind(
  classification: { errorKind: AdapterErrorKind; agentId: string },
  errorKind: AdapterErrorKind,
  agentId: string,
) {
  expect(classification).toMatchObject({ errorKind, agentId });
}

describe("#440 journal corpus — Claude", () => {
  const missingSessionId = "11111111-2222-4333-8444-555555555555";

  it.each(["SDK URI", "code/message only"])("recognizes an unavailable Claude session from %s", shape => {
    const sdkError = RequestError.resourceNotFound(missingSessionId);
    const error = shape === "SDK URI" ? sdkError
      : Object.assign(new Error(sdkError.message), { code: sdkError.code });
    expect(classifyClaudeError(error)).toMatchObject({
      errorKind: "session_gone", agentId: "claude", details: sdkError.message,
    });
    expect(error.code).toBe(-32002);
    expect(sdkError.data).toEqual({ uri: missingSessionId });
  });

  it("attributes the SDK missing-session error to its actual Claude profile", () => {
    const profile = makeClaudeProfile({ id: "claude-office", defaultModel: "default" });
    const error = RequestError.resourceNotFound(missingSessionId);
    expect(profile.classifyError?.(error)).toMatchObject({
      errorKind: "session_gone", agentId: "claude-office", details: error.message,
    });
    expect(error).toMatchObject({ code: -32002,
      data: { uri: missingSessionId, errorKind: "session_gone", agentId: "claude-office" } });
  });

  it("classifies claude-agent-acp 0.119's missing session, named only in the data", () => {
    const error = new RequestError(-32002, "Resource not found", { sessionId: missingSessionId });
    expectKind(classifyClaudeError(error), "session_gone", "claude");
  });

  it.each([
    { name: "wrong code", code: -32603, message: `Resource not found: ${missingSessionId}` },
    { name: "string code", code: "-32002", message: `Resource not found: ${missingSessionId}` },
    { name: "no code", code: undefined, message: `Resource not found: ${missingSessionId}` },
    { name: "code alone", code: -32002, message: "Resource not found" },
    { name: "file URI", code: -32002, message: "Resource not found: file:///fixture/session.jsonl",
      data: { uri: "file:///fixture/session.jsonl" } },
    { name: "non-UUID session", code: -32002, message: "Resource not found: saved-session" },
    { name: "query closed", code: -32002, message: "Query closed before response received" },
    { name: "message suffix", code: -32002, message: `Resource not found: ${missingSessionId} during load` },
    { name: "trailing newline", code: -32002, message: `Resource not found: ${missingSessionId}\n` },
    { name: "different UUID URI", code: -32002, message: `Resource not found: ${missingSessionId}`,
      data: { uri: "66666666-7777-4888-8999-aaaaaaaaaaaa" } },
    { name: "file URI alongside UUID message", code: -32002, message: `Resource not found: ${missingSessionId}`,
      data: { uri: "file:///fixture/session.jsonl" } },
    { name: "null supplied URI", code: -32002, message: `Resource not found: ${missingSessionId}`, data: { uri: null } },
  ])("does not infer a missing session from $name", ({ code, message, data }) => {
    const error = Object.assign(new Error(message), { code, ...(data ? { data } : {}) });
    expectKind(classifyClaudeError(error), "unclassified", "claude");
  });

  it.each([
    { data: { errorKind: "authentication_failed" }, kind: "auth_required" },
    { data: { errorKind: "auth_expired" }, kind: "auth_expired" },
    { data: { errorKind: "model_not_found" }, kind: "model_not_found" },
    { data: { errorKind: "server_error" }, kind: "server_error" },
    { data: { status: 401 }, kind: "auth_required" },
    { data: { status: 429 }, kind: "rate_limit" },
    { data: { status: 500 }, kind: "server_error" },
  ] as const)("retains explicit $kind precedence over the resource signature", ({ data, kind }) => {
    const error = new RequestError(-32002, `Resource not found: ${missingSessionId}`, { uri: missingSessionId, ...data });
    expectKind(classifyClaudeError(error), kind, "claude");
  });

  it("classifies an expired OAuth session flattened into DispatchTurnError (data null)", () => {
    // journal 2026-09-13: err.type DispatchTurnError, data absent, reason in the message.
    const err = dispatchTurn(
      "Internal error: Failed to authenticate: OAuth session expired and could not be refreshed",
      {
        output: "Failed to authenticate: OAuth session expired and could not be refreshed",
        workerError: "Internal error: Failed to authenticate: OAuth session expired and could not be refreshed",
      },
    );
    expect(err).not.toHaveProperty("data");
    const result = classifyAndAttach(err, classifyClaudeError(err));
    expectKind(result, "auth_expired", "claude");
    expect(err.data).toMatchObject({ errorKind: "auth_expired", agentId: "claude" });
  });

  it("overrides Claude ACP server_error when the message is refresh contention", () => {
    // journal 2026-09-15: RequestError data.errorKind was `server_error` for the
    // #404 contention signature. Trusting the ACP kind would retry the wrong thing.
    const err = requestError(
      "Internal error: Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute, and if it persists close other Claude Code processes or sign in again",
      { errorKind: "server_error" },
    );
    const result = classifyClaudeError(err);
    expectKind(result, "auth_contention", "claude");
    expect(result.sourceKind).toBe("server_error");
    expect(result.errorKind).not.toBe("server_error");
  });

  it("maps ACP authentication_failed on the expired-OAuth RequestError", () => {
    const err = requestError(
      "Internal error: Failed to authenticate: OAuth session expired and could not be refreshed",
      { errorKind: "authentication_failed" },
    );
    expectKind(classifyClaudeError(err), "auth_expired", "claude");
  });

  it("produces rate_limit so the orchestrator's structured check is a live field", () => {
    const err = requestError(
      "Internal error: Server is temporarily limiting requests (not your usage limit) · Rate limited",
      { errorKind: "rate_limit" },
    );
    const result = classifyAndAttach(err, classifyClaudeError(err));
    expectKind(result, "rate_limit", "claude");
    expect((err as { data?: { errorKind?: string } }).data?.errorKind).toBe("rate_limit");
  });

  it("maps a 403 permission-denied payload with http_status, not the bare 'Internal error' message", () => {
    const err = requestError("Internal error", {
      type: "Object",
      message: "API error (status 403 Forbidden): permission-denied: I can't help with that request.",
      stack: "",
      http_status: 403,
    });
    expectKind(classifyClaudeError(err), "permission_denied", "claude");
  });

  it("does not classify a generic Internal error with null data — that is adapter under-reporting", () => {
    const err = requestError("Internal error", null);
    expectKind(classifyClaudeError(err), "unclassified", "claude");
  });

  it("classifies the production session/prompt -32000 Authentication required response", () => {
    // Production 2026-10-08 18:44Z / 18:49Z, claude@plex-server: claude-agent-acp
    // session/prompt, code -32000, data null; logged as unclassified and retried.
    const err = requestError("Authentication required", null, -32000);
    expectKind(classifyAndAttach(err, classifyClaudeError(err)), "auth_required", "claude");
    expect(err.message).toBe("Authentication required");
  });

  it.each([
    [-32603, "Authentication required"],
    [-32000, "Authentication required for another service"],
  ])("does not infer Claude authentication from code %s and message %s", (code, message) => {
    expectKind(classifyClaudeError(requestError(message as string, null, code as number)), "unclassified", "claude");
  });
});

describe("#440 journal corpus — Codex", () => {
  it("classifies the production session/load writer collision for same-session retry", () => {
    const details = "thread 01a0e0f0-6fe1-7f70-9c3f-db1325e4a455 already has an active writer";
    const err = requestError("Internal error", { details });
    expect(classifyAndAttach(err, classifyCodexError(err))).toMatchObject({
      agentId: "codex", errorKind: "overloaded", sourceKind: "active_writer", details,
    });
    expect(err.code).toBe(-32603);
    expect(err.message).toBe("Internal error");
  });

  it.each([
    [-32000, "Internal error", "thread saved-session already has an active writer"],
    [-32603, "Other error", "thread saved-session already has an active writer"],
    [-32603, "Internal error", "a tool mentioned already has an active writer"],
  ])("does not infer a writer collision from another response: %s, %s", (code, message, details) => {
    expectKind(classifyCodexError(requestError(message as string, { details }, code as number)), "unclassified", "codex");
  });

  it("classifies the production session/load -32000 Authentication required response", () => {
    // Production 2026-10-05 12:16Z: codex-acp session/load, data null.
    const err = requestError("Authentication required", null, -32000);
    expectKind(classifyAndAttach(err, classifyCodexError(err)), "auth_required", "codex");
    expect(err.code).toBe(-32000);
    expect(err.message).toBe("Authentication required");
  });

  it("classifies the production session/new workspace-routing 401 as auth_required with its real cause", () => {
    // Production 2026-10-05 (09:50 CDT x2 ingest, 14:14 CDT compaction seed), codex@local session/new.
    const err = requestError("Internal error", { details: "workspace routing discovery unauthorized (401)" });
    const result = classifyAndAttach(err, classifyCodexError(err));
    expectKind(result, "auth_required", "codex");
    expect(result.details).toBe("workspace routing discovery unauthorized (401)");
  });

  it.each([
    [-32603, "Internal error", "workspace routing discovery failed"],
    [-32603, "Internal error", "workspace routing discovery timed out"],
    [-32603, "Internal error", "workspace routing discovery unauthorized (401): retry later"],
    [-32603, "Internal error", "unauthorized (401)"],
    [-32000, "Internal error", "workspace routing discovery unauthorized (401)"],
    [-32603, "Something else", "workspace routing discovery unauthorized (401)"],
  ])("does not infer Codex authentication from code %s, message %s, details %s", (code, message, details) => {
    expectKind(classifyCodexError(requestError(message as string, { details }, code as number)), "unclassified", "codex");
  });

  it.each([
    [-32603, "Authentication required"],
    [-32000, "Authentication required for another service"],
    [-32000, "Internal error"],
  ])("does not infer Codex authentication from code %s and message %s", (code, message) => {
    expectKind(classifyCodexError(requestError(message as string, null, code as number)), "unclassified", "codex");
  });

  it("reads the usage-limit reason off DispatchTurnError.output, not the collapsed message", () => {
    // journal 2026-09-19: message "Internal error", data null, output held the quota text.
    const err = dispatchTurn("Internal error", {
      output:
        "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 19th, 2026 6:00 AM.\n",
      workerError: "Internal error",
    });
    expectKind(classifyCodexError(err), "quota_exhausted", "codex");
    expectKind(classifyCodexError(dispatchTurn("Internal error")), "unclassified", "codex");
  });

  it("classifies Codex 'no rollout found' details as session_gone", () => {
    const err = requestError("Internal error", { details: "no rollout found for thread id 01a078e2-dead-beef-cafe-000000000000" });
    expectKind(classifyCodexError(err), "session_gone", "codex");
  });

  it("does not treat a Claude OAuth failure as a Codex quota error", () => {
    const err = dispatchTurn(
      "Internal error: Failed to authenticate: OAuth session expired and could not be refreshed",
    );
    expectKind(classifyCodexError(err), "unclassified", "codex");
  });
});

describe("#440 journal corpus — Grok", () => {
  it("attaches exitCode and signal on SIGILL so it is not a clean exit", () => {
    // journal: grok exited before billing (code=null, signal=SIGILL) × 16
    const err = grokExitBeforeBillingError(null, "SIGILL");
    expect(err.data).toMatchObject({
      errorKind: "agent_exit",
      agentId: "grok",
      exitCode: null,
      signal: "SIGILL",
    });
    const result = classifyGrokError(err);
    expectKind(result, "agent_exit", "grok");
    expect(result.exitCode).toBeNull();
    expect(result.signal).toBe("SIGILL");
    expect(Object.prototype.hasOwnProperty.call(result, "exitCode")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(result, "signal")).toBe(true);
  });

  it("classifies Grok ACP initialize connection-closed ProbeError", () => {
    const err = Object.assign(new Error("protocol_error: Grok ACP initialize: ACP connection closed"), {
      name: "ProbeError",
      code: "protocol_error",
      detail: "Grok ACP initialize: ACP connection closed",
    });
    expectKind(classifyGrokError(err), "connection_closed", "grok");
  });

  it("classifies Grok ACP initialize SIGILL ProbeError as agent_exit with both fields", () => {
    const err = Object.assign(
      new Error("exited_early: Grok ACP initialize exited (code=null, signal=SIGILL)"),
      { name: "ProbeError", code: "exited_early" },
    );
    const result = classifyGrokError(err);
    expectKind(result, "agent_exit", "grok");
    expect(result.exitCode).toBeNull();
    expect(result.signal).toBe("SIGILL");
  });

  it("does not classify Claude contention as a Grok failure", () => {
    const err = dispatchTurn(
      "Internal error: Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh",
    );
    expectKind(classifyGrokError(err), "unclassified", "grok");
  });
});

describe("#440 journal corpus — Copilot and capability absence", () => {
  it("produces capability_absent on the observed copilot catalog refusal", () => {
    const err = copilotNoModelConfigError();
    expect(err.data).toMatchObject({ errorKind: "capability_absent", agentId: "copilot" });
    expectKind(classifyCopilotError(err), "capability_absent", "copilot");
    expectKind(classifyCopilotError(new Error("copilot ACP advertised no model config options")), "capability_absent", "copilot");
  });

  it("classifies unknown rpc method: describeModelCatalog as capability_absent", () => {
    const err = new Error("unknown rpc method: describeModelCatalog");
    expectKind(classifyCopilotError(err), "capability_absent", "copilot");
    expectKind(classifyGrokError(err), "capability_absent", "grok");
  });
});

describe("#440 journal corpus — agy", () => {
  it("keeps an unrecognised AGY diagnostic visible as unclassified", () => {
    expectKind(
      classifyAgyError(new Error("future AGY failure shape 481")),
      "unclassified",
      "agy",
    );
  });

  it("maps native AGY protocol_error data.code, not the Internal error prefix", () => {
    const err = requestError("Internal error: native AGY protocol_error", { code: "protocol_error" });
    expectKind(classifyAgyError(err), "protocol_error", "agy");
  });

  it("maps native AGY exited_early to agent_exit", () => {
    const err = requestError("Internal error: native AGY exited_early", { code: "exited_early" });
    expectKind(classifyAgyError(err), "agent_exit", "agy");
  });

  it("maps unknown session details to session_gone", () => {
    const err = RequestError.invalidParams(
      classifiedErrorData("agy", "session_gone", { details: "unknown session sess-1" }),
      "unknown session sess-1",
    );
    expect(err.data).toMatchObject({ errorKind: "session_gone", agentId: "agy", details: "unknown session sess-1" });
    expectKind(classifyAgyError(err), "session_gone", "agy");
  });

  it("agy RequestError throws produce classification or preserve classified probe data", () => {
    const src = readFileSync(path.join(adaptersRoot, "profiles/agy.ts"), "utf8");
    // Native probe errors are classified before ACP serialization.
    const naked = src.match(/RequestError\.(invalidParams|internalError)\(\s*\{(?!\s*\.\.\.errorData\()/g);
    expect(naked).toBeNull();
    expect(src.includes("this.errorData(")).toBe(true);
    expect(src.includes("classifiedErrorData")).toBe(true);
  });
});

describe("#440 shared runtime exits", () => {
  it("parses mid-turn exit code/signal out of the runtime message and always emits both fields", () => {
    const err = new Error("agent process exited mid-turn (code=1, signal=null)");
    const result = classifyClaudeError(err);
    expectKind(result, "agent_exit", "claude");
    expect(result.exitCode).toBe(1);
    expect(result.signal).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(result, "exitCode")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(result, "signal")).toBe(true);
  });

  it("does not treat JSON-RPC RequestError.code as a process exit code", () => {
    const err = requestError("Internal error", null, -32603);
    expect(parseExitCause(err)).toBeNull();
    expectKind(classifyClaudeError(err), "unclassified", "claude");
  });

  it("reads pino agent-exit records that have code/signal fields but a bare message", () => {
    const record = { msg: "agent process exited abnormally", code: null, signal: "SIGTERM" };
    const result = classifyGrokError(record);
    expectKind(result, "agent_exit", "grok");
    expect(result.exitCode).toBeNull();
    expect(result.signal).toBe("SIGTERM");
  });

  it("classifies session/load timeout by name/code, not by grepping 'timed out' alone", () => {
    const err = Object.assign(
      new Error("ACP session/load timed out after 60s for agent 'codex'; the session was not resumed and can be retried"),
      { name: "SessionLoadTimeoutError", code: "session_load_timeout" },
    );
    expectKind(classifyCodexError(err), "timeout", "codex");
    expectKind(classifyCodexError(new Error("the catalog refresh timed out waiting for lock")), "unclassified", "codex");
  });

  it("does not attribute unattributed HTTP 500 prose to an adapter", () => {
    expectKind(classifyClaudeError(new Error("Internal Server Error")), "unclassified", "claude");
    expectKind(classifyCodexError(new Error("Service Unavailable")), "unclassified", "codex");
  });
});

describe("#440 profile.classifyError is the producer on every factory", () => {
  it("attaches errorKind onto the error object for claude, zai, vertex, copilot, grok, codex, ollama-cloud", () => {
    const claude = makeClaudeProfile({ defaultModel: "default" });
    const zai = makeClaudeProfile({ id: "zai", defaultModel: "glm-5", effort: { mechanism: "none", levels: [] } });
    const vertex = makeClaudeProfile({ id: "claude-vertex", defaultModel: "default", provider: "vertex" });
    const copilot = makeCopilotProfile({ defaultModel: "gpt-5.2" });
    const grok = makeGrokProfile({ defaultModel: "grok-4.6" });
    const codex = makeCodexProfile({ defaultModel: "gpt-5.4" });
    const ollama = makeCodexProfile({ id: "ollama-cloud", provider: "ollama-cloud", defaultModel: "kimi-k2.5:cloud" });

    const oauth = dispatchTurn(
      "Internal error: Failed to authenticate: OAuth session expired and could not be refreshed",
    );
    expect(claude.classifyError?.(oauth)).toMatchObject({ errorKind: "auth_expired", agentId: "claude" });
    expect(oauth.data).toMatchObject({ errorKind: "auth_expired", agentId: "claude" });

    const zaiErr = dispatchTurn(
      "Internal error: Failed to authenticate: OAuth session expired and could not be refreshed",
    );
    expect(zai.classifyError?.(zaiErr)).toMatchObject({ errorKind: "auth_expired", agentId: "zai" });

    const vertexErr = new Error("agent process exited mid-turn (code=1, signal=null)");
    expect(vertex.classifyError?.(vertexErr)).toMatchObject({
      errorKind: "agent_exit", agentId: "claude-vertex", exitCode: 1, signal: null,
    });

    const copilotErr = new Error("copilot ACP advertised no model config options") as Error & { data?: unknown };
    expect(copilot.classifyError?.(copilotErr)).toMatchObject({
      errorKind: "capability_absent", agentId: "copilot",
    });
    expect(copilotErr.data).toMatchObject({ errorKind: "capability_absent" });

    const grokErr = grokExitBeforeBillingError(null, "SIGILL");
    expect(grok.classifyError?.(grokErr)).toMatchObject({
      errorKind: "agent_exit", agentId: "grok", signal: "SIGILL",
    });

    const quota = dispatchTurn("Internal error", {
      output: "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 19th, 2026 6:00 AM.",
    });
    expect(codex.classifyError?.(quota)).toMatchObject({ errorKind: "quota_exhausted", agentId: "codex" });

    const ollamaErr = new Error("unknown rpc method: describeModelCatalog");
    expect(ollama.classifyError?.(ollamaErr)).toMatchObject({
      errorKind: "capability_absent", agentId: "ollama-cloud",
    });
  });

  it("readErrorClassification ignores ACP errorKind that has no agentId — that is not yet produced here", () => {
    const err = requestError("Internal error", { errorKind: "authentication_failed" });
    expect(readErrorClassification(err)).toBeNull();
  });
});
