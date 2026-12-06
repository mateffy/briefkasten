/**
 * Flag values that are more than text, read one way for every command: a duration (`--every`,
 * `--timeout`), a count (`--count`), and where a stream starts (`--since`).
 */

const UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** `500ms`, `5s`, `2m`, `1h`, `3d`: milliseconds; anything else is refused, naming the flag. */
export function durationOf(given: string, flag: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(given.trim());
  const unit = match === null ? undefined : UNITS[String(match[2])];
  if (match === null || unit === undefined || Number(match[1]) <= 0) {
    throw new Error(`--${flag} takes a duration such as 30s, 500ms, 10m, 2h or 1d, not ${given}`);
  }
  return Number(match[1]) * unit;
}

/** A whole number of at least one, when given. */
export function countOf(given: string | undefined, flag: string, what: string): number | undefined {
  if (given === undefined) {
    return undefined;
  }
  const count = Number(given);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`--${flag} takes a whole number of ${what}, not ${given}`);
  }
  return count;
}

/** Where a stream starts: after an event id, or at a moment (epoch milliseconds). */
export type Since =
  | { readonly kind: "id"; readonly id: string }
  | { readonly kind: "time"; readonly at: number };

/** An ISO 8601 date, with or without the time. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

/**
 * `--since`: a duration back from now (`10m`), a time (`2026-12-04T12:00:00Z`), or else an
 * event id (`evt_…`).
 */
export function sinceOf(given: string, now: number): Since {
  const value = given.trim();
  if (/^\d+(?:\.\d+)?(ms|s|m|h|d)$/.test(value)) {
    return { kind: "time", at: now - durationOf(value, "since") };
  }
  if (ISO_DATE.test(value)) {
    const at = Date.parse(value);
    if (Number.isNaN(at)) {
      throw new Error(
        `--since takes an event id, a duration (10m) or a time (ISO 8601), not ${given}`,
      );
    }
    return { kind: "time", at };
  }
  if (value === "") {
    throw new Error("--since needs a value: an event id, a duration (10m) or a time (ISO 8601)");
  }
  return { kind: "id", id: value };
}
