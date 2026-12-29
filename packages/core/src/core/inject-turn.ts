/**
 * Types for `Orchestrator.injectTurn` — the single primitive for running an
 * agent turn **programmatically** (no Discord user message behind it).
 *
 * Three call paths grew independently — the scheduled-prompt runner, the
 * premium-compaction fan-out, and the normal live turn — and all bottom out at
 * `AgentRuntime.prompt()`. They differ only in (a) how the session is acquired,
 * (b) where output is routed, and (c) teardown. `injectTurn` owns that
 * lifecycle once so the seam-MCP work (handoff / forward / report-back) has one
 * entry point instead of three near-copies.
 *
 * The types live here rather than in `orchestrator.ts` so callers outside the
 * Discord platform layer can depend on the contract without importing the
 * 6.5k-line orchestrator.
 */

import type { AgentAdapter } from "@seam/adapters";
import type { RemoteSlotStartupRecovery } from "./remote-spawn.js";
import type { SubmissionEvidence } from "../agents/submission-evidence.js";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { AgentEventHandler, RemoteRecoveryDelegation } from "../agents/agent-runtime.js";
import type { ISessionManager } from "@seam/adapters";
import type { DispatchSpec } from "./dispatch/types.js";
import type { ChannelRef, MessageAttachment } from "../platforms/chat-adapter.js";
import type { SessionRecord } from "./types.js";

/** What the turn is being run *against*: a chat thread or a bound session. */
export type InjectTarget = ChannelRef | SessionRecord;

/** Discriminate the two `InjectTarget` shapes. `agentId` exists only on
 *  `SessionRecord`; `ChannelRef` is `{ platform, id, parentId? }`. */
export function isSessionRecord(target: InjectTarget): target is SessionRecord {
  return "agentId" in target;
}

export interface InjectTurnOptions {
  /** Live turns: who asked, for what the agent writes after the turn. */
  origin?: DispatchSpec;
  /** Live turns: sent alone, in place of the prompt, when the session's agent advertises it. */
  agentCommand?: string;
  /**
   * How the ACP session is acquired.
   * - `"live"` — reuse the target's persistent session via
   *   `SessionRouter.getOrStartRuntime`. Nothing is torn down.
   * - `"isolated"` — spin up a fresh throwaway `AgentRuntime`, create a new
   *   session, and guarantee teardown (dispose + delete the temp session) in a
   *   `finally`, so the run never shows up in `/seam sessions`.
   */
  session: "live" | "isolated";
  /** Owner thread for analysis that collects output without posting there. */
  bindingThread?: ChannelRef;

  /** Model for the turn. Isolated: passed to `newSession`. */
  model?: string;
  /**
   * Isolated ingest: if setModel fails, fail the session instead of
   * warning and continuing on the adapter default. Live threads omit this.
   */
  strictModel?: boolean;
  /** Reasoning effort for the turn (agent-specific scale). */
  effort?: string;
  /** Host catalog scope for isolated turns. Defaults to target binding/local. */
  location?: string;
  /** Working directory. Required for `"isolated"`; falls back to the target
   *  session's effective cwd (`describeConfig`) when the target is a session. */
  cwd?: string;

  /**
   * Where captured output routes. Today that means files the agent emits
   * (`agent-file` events) are uploaded here. Defaults to the target when the
   * target is a `ChannelRef`; when it resolves to nothing, agent files are
   * dropped (which is what the compaction fan-out wants — its analysis runs
   * have no thread).
   */
  outputTo?: ChannelRef;

  /**
   * Opaque id threaded through to the result and the log bindings. Unused for
   * routing today — report-back correlation (#20) is what needs it.
   */
  correlationId?: string;

  /** Agent profile to run. Required when `target` is `null`; otherwise
   *  resolved from the target's session record. */
  profile?: AgentAdapter;
  /** Owning Discord channel for a target-less isolated run. Required to enforce
   * an agent/channel restriction when the turn has no SessionRecord target. */
  restrictionChannelId?: string;
  /** Session manager used to delete the throwaway session on teardown.
   *  Defaults to `profile.sessionManager`. */
  sessionManager?: ISessionManager;

  /** Attachments to send with the prompt. Empty/omitted ⇒ none. */
  attachments?: ReadonlyArray<MessageAttachment>;

  /** Silence cap since the runtime's last output. Omitted ⇒ no timeout
   *  (the compaction fan-out deliberately runs unbounded). Not a wall clock
   *  from prompt start, and not a hang-probe verdict. */
  timeoutMs?: number;

  /** Bumps the caller's silence clock. The prompt deadline and the watchdog
   *  read that clock; this does not decide the turn is dead. */
  noteActivity?: () => void;

  /** Drain the runtime's session-update queue before returning, so trailing
   *  text that arrived after the prompt RPC resolved is included in `text`. */
  awaitIdle?: boolean;

  /** Additional per-event handling, called after the primitive's own text
   *  capture and file routing. */
  onEvent?: AgentEventHandler;
  /** Text still in the pipe at the restart cutoff, for the next controller. */
  onCutoffText?: (event: { text: string; fromLink?: true }) => void;

  /** Extra bindings for this turn's child logger (e.g. `{ scheduled: "run" }`). */
  logContext?: Record<string, unknown>;

  /**
   * Fired as soon as the ACP session id is known — after `newSession()` for
   * isolated runs, or once the live runtime is acquired. Dispatch uses this
   * to persist the id on the ledger at the `running` transition so a crash
   * mid-turn is recoverable (#75). Must not be used for teardown.
   */
  onSession?: (sessionId: string) => void | Promise<void>;

  /** Durable owner hooks (#250). No best-effort writes: a failure prevents
   * prompt submission/settlement. Outcome is captured before isolated cleanup.
   * An obsolete/suspended owner may neither forward files nor delete history. */
  lifecycle?: {
    isCurrent(): boolean;
    startupRecovery?: RemoteSlotStartupRecovery;
    /** Attribute only runtime/session acquisition to this dispatch's phase. */
    acquire?<T>(operation: () => Promise<T>): Promise<T>;
    onResumeLoadFailure?(error: unknown): void;
    onRuntime?(pid: number | undefined, providerIdentity?: string): void;
    /** Observational only: a telemetry failure must not fail a successful turn. */
    onStdoutFallback?(code: string): void;
    onSubmissionEvidence?(evidence: SubmissionEvidence): void;
    /** Must durably bind the slot/submission before bridge ownership activates. */
    onRemoteRecovery?(binding: RemoteRecoveryDelegation): void | Promise<void>;
    /** Exact pre-write handback. A false/ambiguous bridge response must retain
     * ownership instead, so this may only remove the supplied binding. */
    onRemoteRecoveryReleased?(binding: RemoteRecoveryDelegation): void | Promise<void>;
    beforePrompt(): SubmissionEvidence | void;
    onOutcome(result: InjectTurnResult): void;
    /** Read-only attribution hook before isolated disposal, including failures. */
    onCleanup?(): void;
    mayDeleteSession(): boolean;
  };

  /**
   * Isolated-run resume (#76): `loadSession(resumeSessionId)` instead of
   * `newSession()`. The id is the one persisted on the ledger at the
   * `running` transition. Absent ⇒ today's fresh session.
   */
  resumeSessionId?: string;

  /** Live only: called once the agent is acquired; returns text to append to the prompt. */
  stageFiles?: (host: string, waitForHost: () => Promise<void>) => Promise<string>;

  /** Explicit bridge-slot launch used by isolated turns. */
  spawnFn?: (
    model?: string,
    effort?: string
  ) => ReturnType<AgentAdapter["spawn"]> | Promise<ReturnType<AgentAdapter["spawn"]>>;
  /** MCP servers injected into an isolated bridge spawn (token + reachable URL). */
  mcpServers?: McpServer[];
  /** Whom the spawn's Seam tools authenticate as, when not the binding thread's session. */
  toolSessionId?: string;

  /**
   * Isolated AGY print-mode structured output. When set, the AGY adapter
   * passes `--output-format json` + `--json-schema` and consumes stdout
   * `structured_output`. Other agents ignore this. Interactive turns omit it.
   */
  jsonSchema?: Record<string, unknown>;
}

export interface InjectTurnResult {
  /** Everything the agent emitted as `agent-text`, concatenated. Populated
   *  even on error/timeout — partial output is still output. */
  text: string;
  /** The agent already delivered an audio file to the output channel. */
  audioSent?: boolean;
  /** ACP stop reason, when the turn completed. */
  stopReason?: string;
  cancelled?: boolean;
  /** True when `timeoutMs` elapsed before the prompt resolved. */
  timedOut?: boolean;
  /** Human-readable failure reason. Absent on success. */
  error?: string;
  /** The original thrown value behind `error`, so callers that need to
   *  propagate the *same* error (not a re-wrapped one) can rethrow it. */
  cause?: unknown;
  /** ACP session id the turn ran in (the throwaway one, for isolated runs). */
  sessionId?: string;
  /** Echoed back from options. */
  correlationId?: string;
}
