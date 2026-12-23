import { DispatchSuspendedError } from "./attempt-store.js";
import { ReauthParked } from "../reauth-negotiation.js";
import { providerRetryBackoff, readErrorClassification, type AdapterErrorClassification } from "@seam/adapters";

export function bootErrorClassification(err: unknown): AdapterErrorClassification | undefined {
  const seen = new Set<unknown>();
  for (let current = err; current && typeof current === "object" && !seen.has(current); current = (current as { cause?: unknown }).cause) {
    seen.add(current);
    const classification = readErrorClassification(current);
    if (classification) return classification;
  }
  return undefined;
}

export function bootRecoveryBackoff(err: unknown): readonly number[] {
  const provider = providerRetryBackoff(bootErrorClassification(err)?.errorKind ?? "unclassified");
  return provider ? provider.map(delay => Math.max(30_000, delay)) : DEFAULT_BOOT_RECOVERY_BACKOFF_MS;
}

export const DEFAULT_BOOT_RECOVERY_BACKOFF_MS = [30_000, 30_000] as const;

export function bootAcquisitionCause(err: unknown): string {
  const classification = bootErrorClassification(err);
  if (classification?.sourceKind === "active_writer") {
    const agent = classification.agentId === "codex" ? "Codex" : classification.agentId;
    return `${agent} was still attached to this session from the previous turn`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Outcome of the sole start/load owner, not another retryable transport error.
 * Keep the cause for inspection without letting an outer watcher replenish the
 * spent budget. Only this acquisition stops; its transcript and other work live. */
export class BootAcquisitionExhaustedError extends Error {
  readonly acquisitionRecoveryExhausted = true;

  constructor(readonly attempts: number, cause: unknown) {
    const kept = bootErrorClassification(cause)?.sourceKind === "session_kept";
    const message = cause instanceof Error ? cause.message : String(cause);
    // The thread shows a kept session's message, so the agent's stderr stays in `cause` and the log.
    const spent = `boot recovery exhausted ${attempts} pre-prompt acquisition attempts: ${kept ? message.split("\n", 1)[0] : message}`;
    super(kept
      ? `Claude couldn't open this thread's saved conversation. Seam has kept it. Try again, or reset the thread to start fresh. (${spent})`
      : spent, { cause });
    this.name = "BootAcquisitionExhaustedError";
  }
}

/**
 * Boot acquisition happens before a continuation prompt, so an unknown
 * transport/start failure is safe to retry with a bound. Named integrity and
 * capability refusals are permanent and must be surfaced immediately.
 */
export function isRetryableBootAcquisitionError(err: unknown): boolean {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    // #448: a timeout/transport cause may remain inside an exhausted outcome.
    // Refuse a second budget, not a later explicit recovery or another target.
    if ((current as { acquisitionRecoveryExhausted?: unknown }).acquisitionRecoveryExhausted === true) return false;
    const classification = readErrorClassification(current);
    if (classification && ["quota_exhausted", "auth_required", "auth_expired", "model_not_found",
      "invalid_request", "permission_denied", "context_length", "capability_absent", "cancelled", "session_gone", "output_overflow"].includes(classification.errorKind)) return false;
    const typed = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (typed.code === "session_load_timeout" || typed.name === "SessionLoadTimeoutError") return true;
    // #427: recognise the transport's own verdict structurally rather than by
    // its wording. This is NOT a new retry policy — it is the existing one
    // seeing a failure it already intends to cover: the regex below matches
    // "Remote bridge is offline" and "rpc 'spawn' timed out", which were the
    // only shapes a dead transport used to produce. A socket that closes
    // mid-call now says so directly, and would otherwise fall through to the
    // catch-all instead of being classified on purpose.
    if ((current as { bridgeUnreachable?: unknown }).bridgeUnreachable === true) return true;
    const message = typeof typed.message === "string" ? typed.message : "";
    if (/rpc 'spawn' timed out|ACP connection closed|Remote bridge is offline/i.test(message)) return true;
    current = typed.cause;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/Strict resume refused:|^Refused: agent /i.test(message) || /cwd does not exist/i.test(message)) return false;
  // Unknown pre-prompt transport failures get bounded retries. Exhaustion is
  // visible; this never permits prompt replay or an unbounded loop.
  return true;
}

/** Per-dispatch provenance, never a read of the orchestrator's ambient cutoff. */
export class DispatchAcquisitionPhase {
  private readonly pending = new Set<(error: DispatchSuspendedError) => void>();

  constructor(readonly dispatchId: string, readonly phase: "execution" | "boot-recovery") {}

  /** The shutdown event takes ownership of acquisitions that are still pending. */
  shutdown(): void {
    this.interrupt(DispatchSuspendedError.shutdown(this.dispatchId,
      "shutdown interrupted provider acquisition; the next boot owns the dispatch"));
  }

  interrupt(error: DispatchSuspendedError): void {
    for (const cancel of this.pending) cancel(error);
  }

  async acquire<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let cancel!: (error: DispatchSuspendedError) => void;
    const shutdown = new Promise<never>((_resolve, reject) => {
      cancel = error => { controller.abort(error); reject(error); };
    });
    this.pending.add(cancel);
    const work = Promise.resolve().then(() => operation(controller.signal));
    try {
      return await Promise.race([work, shutdown]);
    } catch (err) {
      // Refuse only this acquisition. Keep the recorded session recoverable;
      // explicit integrity/identity defects remain actionable in every phase.
      try { await work; }
      catch (cause) { if (cause instanceof DispatchSuspendedError) throw cause; }
      if (err instanceof DispatchSuspendedError) throw err;
      if (err instanceof ReauthParked) throw err;
      const cause = bootAcquisitionCause(err);
      const reason = bootErrorClassification(err)?.sourceKind === "active_writer"
        ? cause : `provider acquisition failed during ${this.phase}: ${cause}`;
      // #421: a boot-time spawn/load failure happens before prompt submission,
      // so retrying this recorded session cannot replay the original brief. It
      // refuses only this acquisition while other dispatches keep running. The
      // watcher owns isolated acquisition retry/backoff. Live continuations
      // arrive from their acquisition owner with exhaustion already marked, so
      // they cannot start a second budget here (#448). A real shutdown arrives
      // through DispatchSuspendedError above and is left for the next boot.
      throw this.phase === "boot-recovery" && isRetryableBootAcquisitionError(err)
        ? DispatchSuspendedError.retryable(this.dispatchId, reason, err)
        : DispatchSuspendedError.defect(this.dispatchId, reason);
    } finally {
      this.pending.delete(cancel);
      // Do not let a late start/load finish after injectTurn has disposed its
      // runtime. Shutdown tears down the transport; wait for its RPC to settle.
      await work.catch(() => {});
    }
  }
}
