import { createHash, randomUUID } from "node:crypto";
import {
  remoteRung1KindBackoff,
  remoteRung1Budget,
  providerRetryWindow,
  errorData,
  sessionFailureError,
  supportsSessionFailures,
  CodexReplyGate,
  CopilotReplyGate,
  isCopilotCliLine,
  type ReplyGate,
  isSessionRecoveryProgress,
  resolveError,
  GROK_SPENDING_LIMIT_RULE,
  redactProbeText,
  type AdapterErrorClassification,
  type AdapterErrorKind,
  type RemoteRecoveryResult,
  type RemoteRecoverySnapshot,
  type RemoteRung1Policy,
} from "@seam/adapters";

const MAX_RESULT_CHARS = 2 * 1024 * 1024;

interface JsonRpcRecord extends Record<string, unknown> {
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

interface ArmedRecovery {
  submissionId: string;
  acpSessionId: string;
  continuation: string;
  policy: RemoteRung1Policy;
  originalRequestId?: string | number;
  activeRequestId?: string | number;
  retry: number;
  /** Retries already spent per kind; indexes `backoffMsByKind` (#626). */
  kindRetries: Map<AdapterErrorKind, number>;
  text: string;
  /** A tool ran since the last reply text. */
  toolCalled?: boolean;
  result?: RemoteRecoveryResult;
  terminal: boolean;
  resultLimitExceeded: boolean;
  inputObserved: boolean;
  /** A hash of the first text block of the prompt that started this turn. */
  promptHash?: string;
  /** An earlier agent process had this turn; what it is sent now is the continuation. */
  resumed: boolean;
  /** The load replay has shown a prompt, or the interrupted one itself. */
  replayed?: "prompt" | "interrupted";
  /** A prompt may have gone to the agent. */
  promptMayBeWritten: boolean;
  replyGate?: ReplyGate;
  failureStartedMs?: number;
  snapshot: RemoteRecoverySnapshot;
  timer?: ReturnType<typeof setTimeout>;
}

export interface Rung1RecoveryHooks {
  agentId?: string;
  policyFor(slot: number): RemoteRung1Policy | undefined;
  classify(slot: number, error: unknown): AdapterErrorKind | AdapterErrorClassification;
  write(slot: number, line: string): boolean;
  publishSnapshot(slot: number, snapshot: RemoteRecoverySnapshot): void;
  publishResult(slot: number, result: RemoteRecoveryResult): void;
  publishOutput?(slot: number, line: string): void;
  now?: () => number;
}

export interface Rung1OutputDecision {
  /** Null means this terminal frame was consumed while bridge recovery continues. */
  forward: string | null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parseLine(line: string): JsonRpcRecord | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return record(value) as JsonRpcRecord | undefined;
  } catch {
    return undefined;
  }
}

function textChunk(message: JsonRpcRecord, sessionId: string): string | undefined {
  if (message.method !== "session/update") return undefined;
  const params = record(message.params);
  if (params?.sessionId !== sessionId) return undefined;
  const update = record(params.update);
  if (update?.sessionUpdate !== "agent_message_chunk") return undefined;
  const content = record(update.content);
  return content?.type === "text" && typeof content.text === "string"
    ? content.text
    : undefined;
}

/** Recognises a prompt in a replay without keeping its text: its length and a hash. */
function hashPrompt(text: string, length = text.trim().length): string {
  return `${length}:${createHash("sha256").update(text.trim().slice(0, length)).digest("hex")}`;
}

/** Copilot replays a resource link on a new line in the same chunk as the prompt. */
function isPrompt(replayed: string, hash: string): boolean {
  const length = Number.parseInt(hash, 10);
  const rest = replayed.trim().slice(length);
  return (!rest || /^[^\S\n]*\n/.test(rest)) && hashPrompt(replayed, length) === hash;
}

function firstTextHash(blocks: unknown): string | undefined {
  const text = Array.isArray(blocks) ? record(blocks.find(block => record(block)?.type === "text"))?.text : undefined;
  return typeof text === "string" ? hashPrompt(text) : undefined;
}

/** Copilot marks what a subagent sends in its parent's session. */
function fromCopilotSubagent(update: Record<string, unknown> | undefined): boolean {
  return !!record(record(update?._meta)?.["github.com/copilot"])?.agentId;
}

function subagentText(message: JsonRpcRecord): boolean {
  if (message.method !== "session/update") return false;
  const update = record(record(message.params)?.update);
  return update?.sessionUpdate === "agent_message_chunk"
    && record(update.content)?.type === "text" && fromCopilotSubagent(update);
}

function textFrame(sessionId: string, text: string): string {
  return `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
    sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  } })}\n`;
}

/** The newlines still missing before text that follows a tool call. */
function toolBreak(state: ArmedRecovery, next: string): string {
  if (!state.toolCalled || !next) return "";
  state.toolCalled = false;
  return "\n\n".slice(/\n*$/.exec(state.text)![0].length + /^\n*/.exec(next)![0].length);
}

/** Adds reply text; returns the newlines put before it. */
function appendReply(state: ArmedRecovery, text: string): string {
  const gap = toolBreak(state, text);
  if (state.text.length + gap.length + text.length <= MAX_RESULT_CHARS) state.text += gap + text;
  else state.resultLimitExceeded = true;
  return gap;
}

/** A subagent's tools run while the main agent is still writing. Claude and Copilot mark its calls. */
function noteToolCall(state: ArmedRecovery, update: Record<string, unknown> | undefined): void {
  if (update?.sessionUpdate === "tool_call" && state.text
    && !record(record(update._meta)?.claudeCode)?.parentToolUseId
    && !fromCopilotSubagent(update)) state.toolCalled = true;
}

function terminalFor(message: JsonRpcRecord, id: string | number | undefined): boolean {
  return id !== undefined && message.id === id && ("result" in message || "error" in message);
}

function stopReason(message: JsonRpcRecord): string | undefined {
  const result = record(message.result);
  return typeof result?.stopReason === "string" ? result.stopReason : undefined;
}

function errorForClassification(message: JsonRpcRecord): Error {
  const raw = record(message.error);
  const err = Object.assign(new Error(typeof raw?.message === "string" ? raw.message : "ACP request failed"), {
    ...(raw && "code" in raw ? { code: raw.code } : {}),
    ...(raw && "data" in raw ? { data: raw.data } : {}),
  });
  return err;
}

function validOpaqueId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value);
}

/**
 * Narrow bridge-side rung-1 owner (#467).
 *
 * It observes only the armed `session/prompt`, retries only the same child and
 * session with caller-supplied continuation text, and rewrites its own terminal
 * response back to the original request id. It never persists or replays the
 * original prompt and never handles permissions, elicitation, cancellation,
 * model selection, or session replacement.
 */
export function createRung1Recovery(hooks: Rung1RecoveryHooks) {
  const armed = new Map<number, ArmedRecovery>();
  const typedFailures = new Set<number>();
  const now = hooks.now ?? Date.now;
  /** `retry` lets the card drop the line once the retry is over. */
  const notice = (slot: number, sessionId: string, title: string, description: string, retry = false) =>
    hooks.publishOutput?.(slot, `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId,
      update: { sessionUpdate: "notice", severity: "warning", title, description,
        ...(retry ? { _meta: { seam: { retry: true } } } : {}) } } })}\n`);

  const publish = (slot: number, state: ArmedRecovery, patch: Partial<RemoteRecoverySnapshot>): void => {
    const kind = patch.errorKind ?? state.snapshot.errorKind;
    const schedule = kind ? remoteRung1KindBackoff(state.policy, kind) ?? state.policy.backoffMs : undefined;
    const window = kind && remoteRung1KindBackoff(state.policy, kind) ? providerRetryWindow(kind) : undefined;
    const remaining = patch.phase === "exhausted" ? 0 : schedule
      ? Math.max(window !== undefined ? 1 : 0, schedule.length - (state.kindRetries.get(kind!) ?? 0))
      : Math.max(0, remoteRung1Budget(state.policy) - state.retry);
    state.snapshot = {
      ...state.snapshot,
      ...patch,
      retry: state.retry,
      budget: state.retry + remaining,
      remaining,
      updatedUtc: new Date(now()).toISOString(),
    };
    hooks.publishSnapshot(slot, { ...state.snapshot });
  };

  const resetEpisode = (state: ArmedRecovery): void => {
    state.retry = 0;
    state.kindRetries.clear();
    state.failureStartedMs = undefined;
    state.snapshot.errorKind = undefined;
  };

  const progress = (slot: number, state: ArmedRecovery, update: unknown): void => {
    if (state.snapshot.phase !== "retrying" || !isSessionRecoveryProgress(update)) return;
    // Copilot's retry notices would otherwise refill the budget on every attempt.
    if (hooks.agentId === "copilot" && isCopilotCliLine(update)) return;
    resetEpisode(state);
    publish(slot, state, { phase: "executing", disposition: "none" });
  };

  const finish = (
    slot: number,
    state: ArmedRecovery,
    status: RemoteRecoveryResult["status"],
    patch: Pick<RemoteRecoverySnapshot, "phase" | "terminalReason"> &
      Partial<Pick<RemoteRecoverySnapshot, "errorKind" | "promptNotReceived">>,
    reason?: string,
    error?: string,
  ): void => {
    if (state.timer) clearTimeout(state.timer);
    if (status === "completed") resetEpisode(state);
    publish(slot, state, { ...patch, disposition: "none" });
    state.result = {
      version: 1,
      submissionId: state.submissionId,
      acpSessionId: state.acpSessionId,
      status,
      text: state.text,
      ...(reason ? { stopReason: reason } : {}),
      ...(patch.errorKind ? { errorKind: patch.errorKind } : {}),
      ...(error ? { error } : {}),
      finishedUtc: new Date(now()).toISOString(),
    };
    state.terminal = true;
    hooks.publishResult(slot, { ...state.result });
  };

  /** False when this episode or finite schedule is exhausted; forward its cause. */
  const scheduleContinuation = (
    slot: number,
    state: ArmedRecovery,
    kind: AdapterErrorKind,
    error: Error,
    terminal: JsonRpcRecord,
  ): boolean => {
    const override = remoteRung1KindBackoff(state.policy, kind);
    const kindSchedule = override ?? state.policy.backoffMs;
    const window = override ? providerRetryWindow(kind) : undefined;
    const kindRetry = state.kindRetries.get(kind) ?? 0;
    let delay = kindSchedule[window === undefined ? kindRetry : Math.min(kindRetry, kindSchedule.length - 1)];
    if (delay === undefined || !state.policy.retryableErrorKinds.includes(kind)) return false;
    if (window !== undefined) {
      state.failureStartedMs ??= now();
      const remaining = window - (now() - state.failureStartedMs);
      if (remaining <= 0) return false;
      delay = Math.min(delay, remaining);
    }
    state.retry += 1;
    state.kindRetries.set(kind, kindRetry + 1);
    if (state.replyGate) state.replyGate = hooks.agentId === "copilot" ? new CopilotReplyGate() : new CodexReplyGate();
    publish(slot, state, {
      phase: "backoff",
      disposition: "continue_same_session",
      errorKind: kind,
    });
    notice(slot, state.acpSessionId, `Retrying provider failure — attempt ${state.retry} in ${delay / 1000}s`, error.message, true);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (window !== undefined && now() - state.failureStartedMs! >= window) {
        finish(slot, state, "failed", { phase: "exhausted", terminalReason: "budget_exhausted", errorKind: kind }, undefined, error.message);
        hooks.publishOutput?.(slot, `${JSON.stringify({ ...terminal, id: state.originalRequestId })}\n`);
        return;
      }
      const requestId = `seam-r1-${randomUUID()}`;
      state.activeRequestId = requestId;
      publish(slot, state, {
        phase: "retrying",
        disposition: "continue_same_session",
        errorKind: kind,
      });
      const line = `${JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method: "session/prompt",
        params: {
          sessionId: state.acpSessionId,
          prompt: [{ type: "text", text: state.continuation }],
        },
      })}\n`;
      try {
        if (hooks.write(slot, line)) return;
        throw new Error("agent stdin is not writable");
      } catch (writeError) {
        const cause = writeError instanceof Error ? writeError.message : String(writeError);
        finish(slot, state, "failed", {
          phase: "exhausted",
          errorKind: "connection_closed",
        }, undefined, cause);
        hooks.publishOutput?.(slot, `${JSON.stringify({ jsonrpc: "2.0", id: state.originalRequestId,
          error: { code: -32603, message: cause, data: { errorKind: "connection_closed" } },
        })}\n`);
      }
    }, delay);
    state.timer.unref?.();
    return true;
  };

  return {
    /** `resumed`: an earlier child already had this submission's prompt. */
    arm(slot: number, input: {
      submissionId: unknown;
      acpSessionId: unknown;
      continuation: unknown;
      /** From the resume record; older records have none. */
      promptHash?: string;
    }, resumed = false): RemoteRecoverySnapshot {
      const policy = hooks.policyFor(slot);
      if (!policy) throw new Error("rung-1 recovery is not configured for this slot");
      if (!validOpaqueId(input.submissionId)) throw new Error("rung-1 recovery requires an opaque submission id");
      if (typeof input.acpSessionId !== "string" || !input.acpSessionId) {
        throw new Error("rung-1 recovery requires an ACP session id");
      }
      if (typeof input.continuation !== "string" || !input.continuation.trim() || input.continuation.length > 8_192) {
        throw new Error("rung-1 recovery requires bounded continuation text");
      }
      const previous = armed.get(slot);
      if (previous && !previous.terminal) {
        throw new Error("rung-1 recovery already owns this slot submission");
      }
      const snapshot: RemoteRecoverySnapshot = {
        version: 1,
        owner: "bridge",
        submissionId: input.submissionId,
        acpSessionId: input.acpSessionId,
        rung: 1,
        phase: "armed",
        retry: 0,
        budget: remoteRung1Budget(policy),
        remaining: remoteRung1Budget(policy),
        disposition: "none",
        reconcileSupported: true,
        updatedUtc: new Date(now()).toISOString(),
      };
      const state: ArmedRecovery = {
        submissionId: input.submissionId,
        acpSessionId: input.acpSessionId,
        continuation: input.continuation,
        policy,
        retry: 0,
        kindRetries: new Map(),
        text: "",
        terminal: false,
        resultLimitExceeded: false,
        inputObserved: false,
        promptMayBeWritten: resumed,
        resumed,
        ...(input.promptHash ? { promptHash: input.promptHash } : {}),
        ...(hooks.agentId === "copilot" ? { replyGate: new CopilotReplyGate() }
          : hooks.agentId === "codex" && !typedFailures.has(slot) ? { replyGate: new CodexReplyGate() } : {}),
        snapshot,
      };
      armed.set(slot, state);
      hooks.publishSnapshot(slot, { ...snapshot });
      return snapshot;
    },

    observeInputBytes(slot: number): void {
      const state = armed.get(slot);
      if (state && !state.terminal) state.inputObserved = true;
    },

    observeInput(slot: number, line: string): void {
      const state = armed.get(slot);
      if (!state || state.terminal) return;
      state.inputObserved = true;
      const message = parseLine(line);
      // Noted before the write. A line that cannot be read may be part of the prompt.
      if (!message || message.method === "session/prompt") state.promptMayBeWritten = true;
      const params = message && record(message.params);
      if (message?.method === "session/cancel" && params?.sessionId === state.acpSessionId) {
        finish(slot, state, "failed", {
          phase: "exhausted",
          terminalReason: "cancelled",
          errorKind: "cancelled",
        });
        return;
      }
      if (state.originalRequestId !== undefined) return;
      if (message?.method !== "session/prompt" || params?.sessionId !== state.acpSessionId
        || (typeof message.id !== "string" && typeof message.id !== "number")) return;
      state.originalRequestId = message.id;
      state.activeRequestId = message.id;
      if (!state.resumed) state.promptHash = firstTextHash(params.prompt);
      publish(slot, state, { phase: "executing", disposition: "none" });
    },

    observeOutput(slot: number, line: string): Rung1OutputDecision {
      let message = parseLine(line);
      if (message && record(message.result)?.protocolVersion !== undefined && supportsSessionFailures(message.result)) {
        typedFailures.add(slot);
        const state = armed.get(slot);
        if (state) state.replyGate = undefined;
      }
      // A subagent's text is not part of the reply, armed or not.
      if (message && subagentText(message)) return { forward: null };
      const state = armed.get(slot);
      if (!state || state.terminal) return { forward: line };
      if (!message) return { forward: line };

      const chunk = textChunk(message, state.acpSessionId);
      if (chunk !== undefined) {
        const text = state.replyGate
          ? state.replyGate.push(chunk, record(record(message.params)?.update)?.messageId) : chunk;
        const gap = appendReply(state, text);
        // Its own frame, so the agent's chunk reaches the controller unchanged.
        const before = gap ? textFrame(state.acpSessionId, gap) : "";
        if (state.replyGate) {
          if (!text) return { forward: null };
          const params = record(message.params)!;
          const update = record(params.update)!;
          progress(slot, state, { ...update, content: { ...record(update.content), text } });
          return { forward: `${before}${JSON.stringify({ ...message, params: { ...params,
            update: { ...update, content: { ...record(update.content), text } } } })}\n` };
        }
        progress(slot, state, record(message.params)?.update);
        return { forward: before + line };
      }

      const params = record(message.params);
      if (message.method === "session/update" && params?.sessionId === state.acpSessionId) {
        const update = record(params.update);
        noteToolCall(state, update);
        progress(slot, state, params.update);
      }

      if (!terminalFor(message, state.activeRequestId)) return { forward: line };
      const wasRetry = state.activeRequestId !== state.originalRequestId;
      const failure = "result" in message
        ? sessionFailureError(message.result) ?? state.replyGate?.failure() : undefined;
      if (failure) {
        message = { jsonrpc: "2.0", id: message.id, error: {
          code: -32603, message: failure.message, ...("data" in failure ? { data: failure.data } : {}),
        } };
        line = `${JSON.stringify(message)}\n`;
      }
      if ("result" in message) {
        const held = state.replyGate?.flush() ?? "";
        const tail = toolBreak(state, held) + held;
        state.text += tail;
        const prefix = tail ? textFrame(state.acpSessionId, tail) : "";
        if (state.resultLimitExceeded) {
          finish(slot, state, "failed", {
            phase: "exhausted",
            terminalReason: "result_limit_exceeded",
            errorKind: "protocol_error",
          });
        } else {
          finish(slot, state, "completed", {
            phase: "succeeded",
            terminalReason: "completed",
          }, stopReason(message));
        }
        return {
          forward: prefix + (wasRetry
            ? `${JSON.stringify({ ...message, id: state.originalRequestId })}\n`
            : line),
        };
      }

      const error = errorForClassification(message);
      const classified = hooks.classify(slot, error);
      const classification = typeof classified === "string"
        ? { errorKind: classified, agentId: hooks.agentId ?? "unknown" } : classified;
      const kind = classification.errorKind;
      const stopped = resolveError(classification, [GROK_SPENDING_LIMIT_RULE]).action === "stop";
      if (stopped && error.message === "Internal error" && classification.details) {
        error.message = `Internal error: ${redactProbeText(classification.details, process.env)}`;
      }
      const shouldRetry = !stopped && state.policy.retryableErrorKinds.includes(kind)
        && !errorData(error)?.continuationUnavailable;
      if (shouldRetry && scheduleContinuation(slot, state, kind, error, message)) return { forward: null };
      if (kind === "quota_exhausted") notice(slot, state.acpSessionId,
        "Paused — quota or balance exhausted", `${error.message}\nRetry after the reset or top-up; no further automatic retries.`);
      finish(slot, state, "failed", {
        phase: "exhausted",
        terminalReason: "budget_exhausted",
        errorKind: kind,
      }, undefined, error.message);
      return {
        forward: wasRetry
          ? `${JSON.stringify({ ...message, id: state.originalRequestId })}\n`
          : line,
      };
    },

    /**
     * `session/load` replays the whole conversation. The turn being resumed starts
     * at its own prompt; a continuation or compaction summary after it is inside it.
     */
    observeReplay(slot: number, line: string): void {
      const state = armed.get(slot);
      const message = parseLine(line);
      if (!state || state.terminal || !message) return;
      const params = record(message.params);
      if (message.method !== "session/update" || params?.sessionId !== state.acpSessionId) return;
      const update = record(params.update);
      if (update?.sessionUpdate === "user_message_chunk") {
        const text = record(update.content)?.text;
        const interrupted = typeof text === "string" && !!state.promptHash && isPrompt(text, state.promptHash);
        // The last match wins. Without one, only what follows the last replayed prompt is
        // kept; that is an earlier turn's if the interrupted prompt was not replayed.
        if (interrupted || state.replayed !== "interrupted") {
          state.text = "";
          state.toolCalled = false;
          state.resultLimitExceeded = false;
          state.replayed = interrupted ? "interrupted" : "prompt";
        }
        return;
      }
      // With no prompt replayed there is no telling whose text this is.
      if (!state.replayed || subagentText(message)) return;
      const chunk = textChunk(message, state.acpSessionId);
      if (chunk !== undefined) appendReply(state, chunk);
      else noteToolCall(state, update);
    },

    snapshot(slot: number): RemoteRecoverySnapshot | undefined {
      const value = armed.get(slot)?.snapshot;
      return value ? { ...value } : undefined;
    },

    reconcile(slot: number, input: { submissionId: unknown; acpSessionId: unknown }, restoring: boolean):
      { state: "owned" } | { state: "missing"; cause: string } {
      const state = armed.get(slot);
      if (!state || state.submissionId !== input.submissionId || state.acpSessionId !== input.acpSessionId) {
        return { state: "missing", cause: `bridge slot ${slot} no longer owns the recorded submission` };
      }
      if (!state.terminal && state.snapshot.phase === "armed" && !restoring && state.originalRequestId === undefined) {
        finish(slot, state, "failed", {
          phase: "exhausted", terminalReason: "prompt_not_received", errorKind: "protocol_error",
        }, "prompt_not_received", `bridge slot ${slot} armed recovery but never received a complete session/prompt for this submission`);
      }
      return { state: "owned" };
    },

    /** What a relaunched child needs to continue this turn after a host restart. */
    resumable(slot: number): {
      submissionId: string;
      acpSessionId: string;
      continuation: string;
      originalRequestId: string | number;
      promptHash?: string;
    } | undefined {
      const state = armed.get(slot);
      if (!state || state.terminal || state.originalRequestId === undefined) return undefined;
      return {
        submissionId: state.submissionId,
        acpSessionId: state.acpSessionId,
        continuation: state.continuation,
        originalRequestId: state.originalRequestId,
        ...(state.promptHash ? { promptHash: state.promptHash } : {}),
      };
    },

    terminalResult(slot: number): RemoteRecoveryResult | undefined {
      const value = armed.get(slot)?.result;
      return value ? { ...value } : undefined;
    },

    snapshots(): Array<{ slot: number; recovery: RemoteRecoverySnapshot }> {
      return [...armed.entries()].map(([slot, state]) => ({
        slot,
        recovery: { ...state.snapshot },
      }));
    },

    childExited(slot: number, how: string): void {
      const state = armed.get(slot);
      if (!state || state.terminal) return;
      const unsent = !state.promptMayBeWritten;
      // The snapshot's reason stays `child_exited`: a controller watching a live
      // child would take `prompt_not_received` to mean it can send to it again.
      finish(slot, state, "failed", {
        phase: "exhausted",
        terminalReason: "child_exited",
        errorKind: "connection_closed",
        ...(unsent ? { promptNotReceived: true } : {}),
      }, unsent ? "prompt_not_received" : undefined,
      `the agent process exited (${how}) before ${unsent ? "it was sent this prompt" : "the turn finished"}`);
    },

    disarm(slot: number, submissionId: unknown): boolean {
      const state = armed.get(slot);
      if (!state || state.submissionId !== submissionId) return false;
      // A terminal auth rejection hands ownership back for the durable park.
      const authFailed = state.terminal && state.result?.status === "failed"
        && (state.result.errorKind === "auth_required" || state.result.errorKind === "auth_expired");
      if (!authFailed && (state.terminal || state.inputObserved)) return false;
      if (state.timer) clearTimeout(state.timer);
      armed.delete(slot);
      return true;
    },

    drop(slot: number): void {
      const state = armed.get(slot);
      if (state?.timer) clearTimeout(state.timer);
      armed.delete(slot);
      typedFailures.delete(slot);
    },
  };
}
