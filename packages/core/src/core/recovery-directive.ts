import type { ErrorVerdict, RecoveryRung } from "@seam/adapters";
import { providerRetryBackoff, readErrorClassification } from "@seam/adapters";

/** Versioned wire DATA, not closures, Error objects, or provider wording. #467
 * will attach this to a daemon slot; until then execution is process-local.
 * Counts are additional attempts, never counts per nested caller. Rung 5 is a
 * report, not a provider call. Targets at rung 2 must be precomputed upstream. */
export interface RecoveryDirective {
  version: 1;
  scope: "conversation" | "ephemeral";
  startRung: RecoveryRung;
  surface: true;
  tier: ErrorVerdict["tier"];
  optionCount: number;
  steps: Array<{
    rung: RecoveryRung;
    retryCount: number;
    backoffMs: number[];
    optionIds: string[];
  }>;
}

export function buildRecoveryDirective(
  verdict: ErrorVerdict,
  scope: RecoveryDirective["scope"],
  permittedRungs: readonly RecoveryRung[] = [1, 5],
): RecoveryDirective {
  const rungs = verdict.action === "stop"
    ? [5] as const
    : ([1, 2, 3, 4, 5] as const).filter(rung =>
      rung === 5 || (rung >= verdict.startRung && permittedRungs.includes(rung)));
  const backoff = providerRetryBackoff(verdict.errorKind) ?? [2_000, 5_000, 10_000];
  return {
    version: 1, scope, startRung: verdict.startRung, surface: true,
    tier: verdict.tier, optionCount: verdict.optionCount,
    steps: rungs.map(rung => ({
      rung,
      retryCount: rung === 1 ? backoff.length : rung === 5 ? 0 : 1,
      backoffMs: rung === 1 ? [...backoff] : rung === 5 ? [] : [0],
      optionIds: verdict.options.filter(option => option.rung === rung).map(option => option.id),
    })),
  };
}

/** One mechanical owner, with per-kind schedules inside each failure episode.
 * Policy is supplied by the caller, not inferred here.
 * Only settled operations enter backoff: this introduces no silence timer and
 * cannot race #460's deadline or turnHealth's later staleness threshold. */
export async function runBoundedRecovery<T>(opts: {
  run: () => Promise<T>;
  delays: (error: unknown) => readonly number[];
  /** Which schedule position an error advances; its classified kind by default. */
  kind?: (error: unknown) => string;
  onRetry?: (error: unknown, retry: number, delayMs: number) => void | Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  windowMs?: (error: unknown) => number | undefined;
  now?: () => number;
  onProgress?: (reset: () => void) => () => void;
}): Promise<T> {
  let retry = 0;
  const kindRetries = new Map<string, number>();
  let started: number | undefined;
  let continuing = false;
  const now = opts.now ?? Date.now;
  const off = opts.onProgress?.(() => {
    if (!continuing) return;
    retry = 0;
    kindRetries.clear();
    started = undefined;
    continuing = false;
  });
  try {
    for (;;) {
      try { continuing = retry > 0; return await opts.run(); }
      catch (error) {
        continuing = false;
        const delays = opts.delays(error);
        const kind = opts.kind?.(error) ?? readErrorClassification(error)?.errorKind ?? "unclassified";
        const kindRetry = kindRetries.get(kind) ?? 0;
        const windowMs = opts.windowMs?.(error);
        if (windowMs !== undefined) started ??= now();
        // Cancel stops recovery, not the retained session or its completed work.
        if (!delays.length || (windowMs === undefined && kindRetry >= delays.length) || opts.signal?.aborted) throw error;
        let delay = delays[Math.min(kindRetry, delays.length - 1)]!;
        if (windowMs !== undefined) {
          const remaining = windowMs - (now() - started!);
          if (remaining <= 0) throw error;
          delay = Math.min(delay, remaining);
        }
        retry += 1;
        kindRetries.set(kind, kindRetry + 1);
        await opts.onRetry?.(error, retry, delay);
        if (opts.sleep) await opts.sleep(delay);
        else await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, delay);
          opts.signal?.addEventListener("abort", finish, { once: true });
          if (opts.signal?.aborted) finish();
        });
        if (opts.signal?.aborted) throw error;
        if (windowMs !== undefined && now() - started! >= windowMs) throw error;
      }
    }
  } finally { off?.(); }
}
