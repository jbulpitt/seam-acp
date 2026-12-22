import { createHash } from "node:crypto";
import { z } from "zod";
import type { ChoiceSpec } from "./choice/types.js";
import type { TurnAttempt } from "./dispatch/attempt-store.js";

const PREFIX = "continuation-recovery:";
export const CONTINUATION_RECOVERY_RESULT_SEPARATOR = "\n\nRecovery action result:\n";
const binding = z.object({
  attemptId: z.string(), generation: z.number().int(), ownerBoot: z.string(),
  identityHash: z.string(), acpSessionId: z.string().nullable(),
  recordId: z.string(), recordAcpSessionId: z.string(),
});
const request = binding.extend({ action: z.enum(["resume", "rebuild", "stop"]) });
export type ContinuationRecoveryBinding = z.infer<typeof binding>;
export type ContinuationRecoveryAction = z.infer<typeof request>;

const identityHash = (identity: string) => createHash("sha256").update(identity).digest("hex");

export function continuationRecoveryBinding(attempt: TurnAttempt,
  record: { id: string; acpSessionId: string }): ContinuationRecoveryBinding {
  return { attemptId: attempt.id, generation: attempt.generation, ownerBoot: attempt.ownerBoot,
    identityHash: identityHash(attempt.identity), acpSessionId: attempt.acpSessionId,
    recordId: record.id, recordAcpSessionId: attempt.acpSessionId ?? record.acpSessionId };
}

function sameAttemptBinding(expected: ContinuationRecoveryBinding,
  attempt: TurnAttempt | null): attempt is TurnAttempt {
  return !!attempt && attempt.id === expected.attemptId
    && attempt.generation === expected.generation && attempt.ownerBoot === expected.ownerBoot
    && identityHash(attempt.identity) === expected.identityHash && attempt.acpSessionId === expected.acpSessionId;
}

export function continuationRecoveryMatches(expected: ContinuationRecoveryBinding,
  attempt: TurnAttempt | null): boolean {
  return sameAttemptBinding(expected, attempt) && attempt.state === "suspended";
}

export function continuationRecoveryObsolete(expected: ContinuationRecoveryBinding,
  attempt: TurnAttempt | null): boolean {
  return !sameAttemptBinding(expected, attempt) || attempt.state === "completed" || attempt.state === "cancelled";
}

export function continuationRecoveryAction(payload?: string): ContinuationRecoveryAction | null {
  if (!payload?.startsWith(PREFIX)) return null;
  try {
    const parsed = request.safeParse(JSON.parse(payload.slice(PREFIX.length)));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function continuationRecoveryCardId(attempt: TurnAttempt): string {
  return continuationRecoveryCardPrefix(attempt.id) + attempt.generation;
}

export function continuationRecoveryCardPrefix(attemptId: string): string {
  return `recovery-${identityHash(attemptId).slice(0, 24)}-`;
}

/** Persistent choice actions carry ownership, never a replacement prompt. */
export function continuationRecoveryChoice(expected: ContinuationRecoveryBinding, body: string): ChoiceSpec {
  return { title: "Interrupted work needs attention", body, maxClicks: 1,
    defaultTarget: { type: "live" }, options: (["resume", "rebuild", "stop"] as const).map(action => ({
      label: action[0]!.toUpperCase() + action.slice(1), kind: "prompt",
      payload: PREFIX + JSON.stringify({ ...expected, action }),
    })) };
}
