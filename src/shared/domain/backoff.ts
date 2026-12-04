export interface BackoffPolicy {
  readonly baseMs: number;
  readonly maxMs: number;
  /** Fraction of the computed delay added as random jitter (0 disables jitter). */
  readonly jitterRatio: number;
}

/**
 * Exponential backoff: min(base × 2^attempt, max) plus up to `jitterRatio` of
 * that delay. `random` is injectable to keep tests deterministic.
 */
export function backoffDelayMs(attempt: number, policy: BackoffPolicy, random: () => number = Math.random): number {
  const exponent = Math.min(Math.max(attempt, 0), 30);
  const delay = Math.min(policy.baseMs * 2 ** exponent, policy.maxMs);
  return Math.floor(delay + delay * policy.jitterRatio * random());
}
