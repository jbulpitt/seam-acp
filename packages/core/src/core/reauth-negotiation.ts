/**
 * Provider re-authentication (#454).
 *
 * The attempt row is the record. An auth failure suspends it
 * with a `reauth-waiting:` reason instead of being completed failed. Boot
 * and operator continuation stay refused until `acceptReauthWait` swaps that
 * prefix. Resume text is the existing recovery story, so the original prompt
 * is not sent again.
 *
 * A sign-in confirmation or the schedule's next tick permits one retry.
 * Timers, boot recovery and bridge hellos do not confirm authentication.
 */
import { isCopilotAgentId, readErrorClassification } from "@seam/adapters";
import type { SubmissionEvidence } from "../agents/submission-evidence.js";
import { DispatchSuspendedError } from "./dispatch/attempt-store.js";
import {
  REAUTH_COMPLETED_PREFIX,
  REAUTH_COMPLETED_TEXT,
  REAUTH_WAITING_PREFIX,
  REAUTH_SCHEDULE_RETRY_TEXT,
  REAUTH_PROVEN_REPLY_TEXT,
  isAwaitingReauth,
  recoveryFactsFromAttempt,
  recoveryStory,
  type RecoveryAttemptSource,
  type RecoveryRender,
} from "./dispatch/recovery-story.js";
import {
  classifyClaudeAuthFailure,
  type ClaudeCredentialFacts,
} from "./claude-oauth-contention.js";

const REASON_MAX = 500;
export const REAUTH_WAITING_TEXT = `${REAUTH_WAITING_PREFIX} provider authentication expired`;
export const SHARED_REAUTH_TASK_REFUSAL =
  "This shared session has multiple recorded tasks. Sign-in confirmation cannot identify which submitted task to continue; the work and receipts remain parked. Use ‘Cancel parked turn’ for this run, then send the intended task as a new message.";
export { isAwaitingReauth, REAUTH_CHECKING_TEXT, REAUTH_COMPLETED_TEXT } from "./dispatch/recovery-story.js";

export type ReauthDecision =
  | { action: "retry"; reason: string }
  | { action: "park"; reason: string; park: ReauthPark }
  | { action: "inconclusive"; reason: string }
  | { action: "bridge_rejected"; reason: string }
  | { action: "not_reauth"; reason: string };

export interface ReauthPark {
  errorKind: "auth_expired" | "auth_required";
  /** HTTPS, no embedded credentials. Absent when the failure offered none. */
  url?: string;
  /** Short device code copied from the message. Never invented. */
  userCode?: string;
  /** The message offered a loopback callback. That URL is not `url`. */
  loopbackRejected?: boolean;
}

export interface NegotiateReauthInput {
  errorKind?: string | null;
  agentId?: string | null;
  message?: string | null;
  /** WebSocket close 4001. A rejected bridge token is not a provider credential. */
  bridgeCloseCode?: number | null;
  /**
   * Present only when this process read the Claude refresh-token expiry.
   * `refreshTokenExpiresAt: null` means the store was unreadable, which is
   * not the same as expired. Omit the field when the store was not consulted.
   */
  claudeCredentials?: ClaudeCredentialFacts;
  now?: number;
}

const AUTH_KINDS = new Set(["auth_expired", "auth_required", "auth_contention"]);

export function negotiateReauth(input: NegotiateReauthInput): ReauthDecision {
  if (input.bridgeCloseCode === 4001) {
    return {
      action: "bridge_rejected",
      reason: "bridge token was rejected (close 4001); this is not a provider credential",
    };
  }
  const message = input.message ?? "";
  const kind = input.errorKind || "unclassified";
  if (input.claudeCredentials && AUTH_KINDS.has(kind)) {
    return fromClaudeCredentials(kind, message, input.claudeCredentials, input.now ?? Date.now());
  }
  if (kind === "auth_contention") {
    return { action: "retry", reason: "refresh contention stays with the prompt owner's existing retry" };
  }
  if (kind === "auth_expired" || kind === "auth_required") {
    return park(kind, message, `provider authentication failed (${kind})`);
  }
  return { action: "inconclusive", reason: `error kind ${kind} is not a provider authentication failure` };
}

function fromClaudeCredentials(
  kind: string,
  message: string,
  credentials: ClaudeCredentialFacts,
  now: number,
): ReauthDecision {
  const classified = classifyClaudeAuthFailure(message, credentials, now);
  if (classified.retryable) return { action: "retry", reason: classified.reason };
  if (credentials.refreshTokenExpiresAt === null) {
    return { action: "inconclusive", reason: classified.reason };
  }
  if (!classified.requiresReauth) return { action: "not_reauth", reason: classified.reason };
  return park(kind === "auth_required" ? "auth_required" : "auth_expired", message, classified.reason);
}

function park(kind: string, message: string, reason: string): ReauthDecision {
  const errorKind = kind === "auth_required" ? "auth_required" : "auth_expired";
  return { action: "park", reason, park: { errorKind, ...parseOffer(message) } };
}

export class ReauthParked extends Error {
  readonly park: ReauthPark;
  constructor(decision: Extract<ReauthDecision, { action: "park" }>, cause: unknown) {
    // Keep the provider message and classification. The park is additional.
    const message = cause instanceof Error && cause.message ? cause.message : decision.reason;
    super(message, cause instanceof Error ? { cause } : undefined);
    this.name = "ReauthParked";
    this.park = decision.park;
    if (cause && typeof cause === "object" && "data" in cause) {
      (this as { data?: unknown }).data = (cause as { data?: unknown }).data;
    }
  }
}

/** The park for a sign-in failure: raised as one by a prompt, only classified by session/new. */
export function signInPark(cause: unknown, agentId: string): ReauthPark | null {
  if (cause instanceof ReauthParked) return cause.park;
  const decision = negotiateReauth({ errorKind: readErrorClassification(cause)?.errorKind, agentId,
    message: cause instanceof Error ? cause.message : String(cause) });
  return decision.action === "park" ? decision.park : null;
}

export function reauthWaitingSince(attempt: { stalledReason?: string | null; stalledUtc?: string | null; updatedUtc: string }): string {
  return attempt.stalledReason?.match(/(?:^|\s)since=(\S+)/)?.[1] ?? attempt.stalledUtc ?? attempt.updatedUtc;
}

export function reauthWaitingStatus(attempt: { stalledReason?: string | null; stalledUtc?: string | null; updatedUtc: string }, timezone: string): string {
  const time = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    timeZoneName: "short" }).format(new Date(reauthWaitingSince(attempt)));
  return `waiting for provider sign-in since ${time}`;
}

/** Facts #450 can read off the stalled reason. Null when this is not a wait. */
export function parseReauthWait(reason: string | null | undefined): {
  url?: string;
  userCode?: string;
  loopbackRejected: boolean;
} | null {
  if (!isAwaitingReauth(reason)) return null;
  const url = reason.match(/(?:^|\s)url=(\S+)/)?.[1];
  const userCode = reason.match(/(?:^|\s)code=([A-Z0-9-]{4,17})(?:\s|$)/)?.[1];
  return {
    ...(url ? { url } : {}),
    ...(userCode ? { userCode } : {}),
    loopbackRejected: /(?:^|\s)loopback=1(?:\s|$)/.test(reason),
  };
}

export function reauthStalledReason(park: ReauthPark): string {
  const extras: string[] = [];
  if (park.loopbackRejected) extras.push("loopback=1");
  if (park.url && !/\s/.test(park.url)) extras.push(`url=${park.url}`);
  if (park.userCode && /^[A-Z0-9-]{4,17}$/.test(park.userCode)) extras.push(`code=${park.userCode}`);
  let text = [REAUTH_WAITING_TEXT, ...extras].join(" ");
  while (text.length > REASON_MAX && extras.length > 0) {
    extras.pop();
    text = [REAUTH_WAITING_TEXT, ...extras].join(" ");
  }
  return text.length > REASON_MAX ? text.slice(0, REASON_MAX) : text;
}

/** Plain notice. Not a card, and not a second prompt. */
export interface ReauthNoticeContext {
  agentId: string;
  host: string;
  cause?: string;
  promptStarted?: boolean;
  scheduled?: boolean;
  sharedSession?: boolean;
}

export function reauthWaitNotice(park: ReauthPark, context?: ReauthNoticeContext): string {
  const signIn = context?.agentId === "codex" ? "codex login"
    : isCopilotAgentId(context?.agentId) ? "copilot login" : undefined;
  const lines = [
    context
      ? `${context.agentId === "codex" ? "Codex" : context.agentId} on ${context.host} needs to sign in again${signIn ? ` (\`${signIn}\`)` : ""}; this turn is parked.`
      : "Provider authentication expired while this turn was in flight. The turn is parked and its prompt will not be replayed.",
  ];
  if (context?.cause) lines.push(`Cause: ${context.cause}`);
  if (park.url) lines.push(`Authenticate at ${park.url}`);
  if (park.userCode) lines.push(`Device code: ${park.userCode}`);
  if (park.loopbackRejected) {
    lines.push("The failure offered a loopback callback on the wrong host. That address is not the link to open.");
  }
  if (context?.sharedSession) {
    lines.push(SHARED_REAUTH_TASK_REFUSAL);
    return lines.join("\n");
  }
  if (context?.scheduled) lines.push("Its next schedule tick will try this parked run once. If sign-in still fails, it waits for the following tick or a click.");
  lines.push(context
    ? `After signing in, use ‘Authentication is done — continue’. ${context.promptStarted === false
      ? "No tool ran. The request will be sent after sign-in."
      : "The original prompt will not be replayed."}`
    : "After signing in, use ‘Authentication is done — continue’. The parked attempt stays recorded.");
  return lines.join("\n");
}

type SendRecords = { generation: number; stdoutFallback?: unknown;
  submissions?: Array<SubmissionEvidence & { generation: number }> };

const signInFailed = (send: SubmissionEvidence): boolean => send.outcome === "failed"
  && (send.failure?.kind === "auth_required" || send.failure?.kind === "auth_expired");

/** True only when every recorded send proves no tool ran. Missing or unfinished
 * records, lost output, and stdout fallback (no tool updates) count as work done. */
function neverRanTool(attempt: SendRecords | null, previouslySubmitted: boolean): boolean {
  const sends = attempt?.submissions;
  if (!attempt || attempt.stdoutFallback || !sends?.length) return false;
  if (previouslySubmitted && !sends.some(send => send.generation < attempt.generation)) return false;
  return sends.every(send => !send.outputGap && (send.outcome === "not_sent"
    || (signInFailed(send) && !send.observedUpdateTypes.some(type => type.startsWith("tool_call")))));
}

/** A continuation already failed on sign-in, so a tick must not add another. */
export function continueFailedOnSignIn(attempt: { promptStarted?: boolean; submissions?: SubmissionEvidence[] } | null): boolean {
  const sent = attempt?.submissions?.filter(send => send.outcome !== "not_sent") ?? [];
  return attempt?.promptStarted === true && sent.length > 1 && signInFailed(sent.at(-1)!);
}

/**
 * Suspend the attempt with the waiting reason. Returns the defect whose
 * reason IS that string, so a later quarantine notice does not replace it.
 * Null when the row could not be suspended.
 */
export function parkReauthAttempt(
  store: { get(id: string): SendRecords | null; markStalled(id: string, reason: string): boolean; unstartPrompt(id: string): boolean },
  attemptId: string,
  park: ReauthPark,
  previouslySubmitted = false,
): DispatchSuspendedError | null {
  const reason = reauthStalledReason(park);
  if (!store.markStalled(attemptId, reason)) return null;
  // A request that did no work is still pending: accept sends it whole, once.
  if (neverRanTool(store.get(attemptId), previouslySubmitted)) store.unstartPrompt(attemptId);
  return DispatchSuspendedError.defect(attemptId, reason);
}

export interface ReauthAttemptStore {
  get(id: string): (RecoveryAttemptSource & { state?: string }) | null;
  markStalled(id: string, reason: string, now?: string): boolean;
  canConfirmReauth?(id: string): boolean;
}

/**
 * Record confirmation or a genuine scheduled retry and return its continue
 * story. Does not prompt. Null when the attempt is not waiting:
 * that is "could not tell", not a resume and not a failure.
 */
export function acceptReauthWait(
  store: ReauthAttemptStore,
  attemptId: string,
  now: Date = new Date(),
  trigger?: "schedule-tick" | "provider-reply",
): RecoveryRender | null {
  const before = store.get(attemptId);
  const proofAccepted = before?.stalledReason?.startsWith(REAUTH_PROVEN_REPLY_TEXT) === true;
  if (!before || before.state !== "suspended" || !(isAwaitingReauth(before.stalledReason)
    || (!trigger && proofAccepted))) return null;
  if (store.canConfirmReauth?.(attemptId) === false) return null;
  store.markStalled(attemptId, trigger === "schedule-tick" ? REAUTH_SCHEDULE_RETRY_TEXT
    : trigger === "provider-reply" ? REAUTH_PROVEN_REPLY_TEXT : REAUTH_COMPLETED_TEXT);
  const after = store.get(attemptId);
  if (!after?.stalledReason?.startsWith(REAUTH_COMPLETED_PREFIX)) return null;
  const facts = recoveryFactsFromAttempt(after, now);
  if (facts.cause !== "reauthentication") return null;
  return recoveryStory(facts);
}

function parseOffer(message: string): Pick<ReauthPark, "url" | "userCode" | "loopbackRejected"> {
  let url: string | undefined;
  let loopbackRejected = false;
  for (const raw of message.match(/https?:\/\/[^\s<>"')]+/gi) ?? []) {
    let parsed: URL;
    try { parsed = new URL(raw.replace(/[.,);]+$/, "")); }
    catch { continue; }
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0") {
      loopbackRejected = true;
      continue;
    }
    if (!url && parsed.protocol === "https:" && !parsed.username && !parsed.password) url = parsed.toString();
  }
  const bare = message.replace(/https?:\/\/[^\s<>"')]+/gi, " ");
  const labeled = bare.match(/\b(?:user[_\s-]?code|device[_\s-]?code)\s*[:=]\s*([A-Za-z0-9]{4,8}(?:-[A-Za-z0-9]{4,8})?)\b/);
  const dashed = bare.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
  const userCode = (labeled?.[1] ?? dashed?.[1])?.toUpperCase();
  return {
    ...(url ? { url } : {}),
    ...(userCode ? { userCode } : {}),
    ...(loopbackRejected ? { loopbackRejected: true } : {}),
  };
}
