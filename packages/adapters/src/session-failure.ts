import type { AdapterErrorKind, ClassifyContext } from "./error-classification.js";

export const SESSION_FAILURE_CAPABILITIES = Object.freeze({
  jetbrains: Object.freeze({ air: Object.freeze({ version: 1, capabilities: Object.freeze(["sessionFailure"]) }) }),
});

export interface SessionFailure {
  id: string;
  category: string;
  severity: "error" | "warning";
  title: string;
  details?: string;
  reason?: string;
  actions: string[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function supportsSessionFailures(value: unknown): boolean {
  const air = record(record(record(record(value)?._meta)?.jetbrains)?.air);
  return Array.isArray(air?.capabilities) && air.capabilities.includes("sessionFailure");
}

export function readSessionFailure(value: unknown): SessionFailure | undefined {
  const meta = record(record(value)?._meta);
  const air = record(record(meta?.jetbrains)?.air);
  const failure = record(air?.sessionFailure);
  if (!failure || typeof failure.id !== "string" || typeof failure.category !== "string"
    || typeof failure.title !== "string" || !Array.isArray(failure.actions)
    || !failure.actions.every(action => typeof action === "string")
    || (failure.severity !== "error" && failure.severity !== "warning")) return undefined;
  return failure as unknown as SessionFailure;
}

export function providerResponse(text: string): Record<string, unknown> | undefined {
  try {
    const response = record(JSON.parse(text));
    const error = record(response?.error);
    return response?.type === "error" && typeof response.status === "number"
      && typeof error?.message === "string" && typeof error.type === "string" ? response : undefined;
  } catch { return undefined; }
}

export function sessionFailureError(value: unknown): (Error & { data: Record<string, unknown> }) | undefined {
  const failure = readSessionFailure(value);
  if (failure?.severity !== "error") return undefined;
  const response = providerResponse(failure.title) ?? providerResponse(failure.details ?? "");
  const provider = record(response?.error);
  const message = failure.details ? `${failure.title}\n${failure.details}` : failure.title;
  return Object.assign(new Error(message), { data: {
    sessionFailure: failure,
    ...(response ? { providerResponse: response, status: response.status, code: provider?.code } : {}),
  } });
}

export function classifySessionFailure(ctx: ClassifyContext): AdapterErrorKind | null {
  const failure = record(ctx.data?.sessionFailure);
  const actions = Array.isArray(failure?.actions) ? failure.actions : [];
  switch (failure?.category) {
    case "service": return actions.includes("retry") ? "server_error" : "unclassified";
    case "limit": return actions.includes("retry") ? "rate_limit"
      : actions.includes("new_session") && failure.reason !== "budget_exhausted" ? "context_length" : "quota_exhausted";
    case "access": return actions.includes("login") ? "auth_required" : "permission_denied";
    case "connection": return "connection_closed";
    case "request": return "invalid_request";
    default: return null;
  }
}

/** Actual continuation output, not user echoes, failure notices or usage meters. */
export function isSessionRecoveryProgress(value: unknown): boolean {
  const update = record(value);
  if (!update || readSessionFailure(value)?.severity === "error") return false;
  if (update.sessionUpdate === "tool_call") return update.status !== "failed";
  if (update.sessionUpdate === "tool_call_update") return update.status === "completed";
  if (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") return false;
  const content = record(update.content);
  return content?.type === "text" && typeof content.text === "string" && content.text.trim().length > 0;
}

const CODEX_CAPACITY = "Selected model is at capacity. Please try a different model.";
const CODEX_ERROR_PREFIX = '{"type":"error"';

/** Legacy Codex emits these provider responses as the entire answer. */
export function codexReplyFailure(text: string): Error | undefined {
  const reply = text.trim();
  if (reply === CODEX_CAPACITY) return new Error(reply);
  const response = providerResponse(reply);
  if (!response) return undefined;
  return Object.assign(new Error(reply), { data: { providerResponse: response, status: response.status,
    code: record(response.error)?.code } });
}

/** Holds back reply text that is really a failure, until the turn's result says which it was. */
export interface ReplyGate {
  push(text: string, messageId?: unknown): string;
  failure(): Error | undefined;
  flush(): string;
}

/** The unnamed Copilot agent or a `COPILOT_PROFILES` one. */
export function isCopilotAgentId(id: string | undefined): boolean {
  return id === "copilot" || !!id?.startsWith("copilot-");
}

/** Copilot writes its own `Info:` and `Error:` lines into the reply, without the `messageId` every
 *  chunk of a model's reply carries. */
export function isCopilotCliLine(value: unknown): boolean {
  const update = record(value);
  return update?.sessionUpdate === "agent_message_chunk" && !update.messageId;
}

/** A Copilot `Error:` line that no reply follows is how the turn failed. */
export class CopilotReplyGate implements ReplyGate {
  private held = "";

  push(text: string, messageId?: unknown): string {
    if (messageId) return this.flush() + text;
    if (!text.startsWith("Error: ")) return text;
    this.held += (this.held ? "\n" : "") + text;
    return "";
  }

  failure(): Error | undefined {
    if (!this.held) return undefined;
    const status = /(?:^Error: |Last error: |\(HTTP )(\d{3})\b/.exec(this.held)?.[1];
    return Object.assign(new Error(this.held), {
      data: { copilotCliError: true, ...(status ? { status: Number(status) } : {}) },
    });
  }

  flush(): string { const text = this.held; this.held = ""; return text; }
}

/** Hold only a leading legacy error candidate; ordinary replies still stream. */
export class CodexReplyGate implements ReplyGate {
  private held = "";
  private streaming = false;

  push(text: string): string {
    if (this.streaming) return text;
    this.held += text;
    const prefix = this.held.trimStart();
    const jsonPrefix = prefix.replace(/\s/g, "");
    if (CODEX_CAPACITY.startsWith(prefix) || prefix.trimEnd() === CODEX_CAPACITY
      || CODEX_ERROR_PREFIX.startsWith(jsonPrefix) || jsonPrefix.startsWith(CODEX_ERROR_PREFIX)) return "";
    this.streaming = true;
    return this.flush();
  }

  failure(): Error | undefined { return this.streaming ? undefined : codexReplyFailure(this.held); }
  flush(): string { const text = this.held; this.held = ""; return text; }
}
