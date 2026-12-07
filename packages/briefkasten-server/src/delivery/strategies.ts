import type { Strategy } from "briefkasten";

/** An instance an event could go to, and how busy it is. */
export interface Candidate {
  readonly instance: string;
  readonly inFlight: number;
}

/**
 * Picks the instance for an event of a `one` group among the candidates that have room, in the
 * order they connected: round-robin from the group's index, the fewest in flight (ties by
 * round-robin), or uniformly at random. Sticky keys are rendezvous-hashed (`./rendezvous`)
 * before a strategy is asked. Answers the instance and the group's next round-robin index.
 */
export function pick(
  strategy: Strategy["kind"],
  candidates: readonly Candidate[],
  index: number,
  random: (size: number) => Uint8Array,
): { readonly instance: string | undefined; readonly next: number } {
  if (candidates.length === 0) {
    return { instance: undefined, next: index };
  }
  if (strategy === "random") {
    const [high = 0, low = 0] = random(2);
    const value = high * 256 + low;
    return { instance: candidates[value % candidates.length]?.instance, next: index };
  }
  const start = index % candidates.length;
  const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
  const chosen =
    strategy === "least-busy"
      ? rotated.reduce((best, each) => (each.inFlight < best.inFlight ? each : best))
      : rotated[0];
  return { instance: chosen?.instance, next: index + 1 };
}
