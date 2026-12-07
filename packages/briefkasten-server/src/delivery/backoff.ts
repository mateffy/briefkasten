import type { Backoff } from "briefkasten";

const MS = 1000;

/**
 * How long a failed event waits before its next attempt: the receipt's own `retryIn` (seconds,
 * capped at the backoff's maximum), else the backoff for the attempt that failed (1 is the
 * first): `fixed` waits the initial time each time, `exponential` doubles it up to the maximum.
 */
export function retryDelayMs(backoff: Backoff, failedAttempt: number, retryIn?: number): number {
  if (retryIn !== undefined) {
    return Math.min(retryIn, backoff.maxSeconds) * MS;
  }
  const seconds =
    backoff.kind === "fixed"
      ? backoff.initialSeconds
      : backoff.initialSeconds * 2 ** Math.max(0, failedAttempt - 1);
  return Math.min(seconds, backoff.maxSeconds) * MS;
}
