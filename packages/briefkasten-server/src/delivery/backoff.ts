import type { Backoff } from "briefkasten";

const MS = 1000;
const UNIT_BYTES = 4;
const BYTE = 256;
const UNIT_RANGE = 2 ** 32;

/** The longest a backoff waits: a receipt's own `retryIn` is capped at it. */
function longestSeconds(backoff: Backoff): number {
  return backoff.kind === "schedule" ? Math.max(...backoff.seconds) : backoff.maxSeconds;
}

/** A number in [0, 1) from four random bytes. */
function unit(random: (size: number) => Uint8Array): number {
  return random(UNIT_BYTES).reduce((sum, byte) => sum * BYTE + byte, 0) / UNIT_RANGE;
}

/**
 * How long a failed event waits before its next attempt: the receipt's own `retryIn` (seconds,
 * capped at the backoff's longest wait), else the backoff for the attempt that failed (1 is the
 * first): `fixed` waits the initial time each time, `exponential` doubles it up to the maximum,
 * `schedule` waits its listed times in turn (the last one again after them), each moved by up to
 * its jitter either way when `random` is given.
 */
export function retryDelayMs(
  backoff: Backoff,
  failedAttempt: number,
  retryIn?: number,
  random?: (size: number) => Uint8Array,
): number {
  if (retryIn !== undefined) {
    return Math.min(retryIn, longestSeconds(backoff)) * MS;
  }
  if (backoff.kind === "schedule") {
    const { seconds } = backoff;
    // The wait after the attempt that failed: the last one listed once they are used up.
    const base =
      seconds.reduce((wait, each, index) => (index < Math.max(1, failedAttempt) ? each : wait)) *
      MS;
    const spread = random === undefined ? 0 : backoff.jitter * (2 * unit(random) - 1);
    return Math.round(base * (1 + spread));
  }
  const seconds =
    backoff.kind === "fixed"
      ? backoff.initialSeconds
      : backoff.initialSeconds * 2 ** Math.max(0, failedAttempt - 1);
  return Math.min(seconds, backoff.maxSeconds) * MS;
}
