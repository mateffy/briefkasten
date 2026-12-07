/**
 * The dispatcher's timer on a runtime with `setTimeout` that stays up (Node): one timeout, to
 * the earliest deadline asked for, which calls `tick`. A Durable Object uses its alarm instead,
 * since a timeout does not survive hibernation.
 */

export interface DeliveryTimer {
  /** Asks for `tick` at this time, unless an earlier one is set. */
  wakeAt(at: number): void;
  stop(): void;
}

/** The longest a timeout waits: `setTimeout` takes at most a 32-bit delay. */
const MAX_DELAY_MS = 2_147_483_647;

export function nodeTimer(now: () => number, tick: () => Promise<void>): DeliveryTimer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Number.POSITIVE_INFINITY;
  return {
    wakeAt(at) {
      if (at >= due) {
        return;
      }
      clearTimeout(timer);
      due = at;
      timer = setTimeout(
        () => {
          timer = undefined;
          due = Number.POSITIVE_INFINITY;
          void tick();
        },
        Math.min(MAX_DELAY_MS, Math.max(0, at - now())),
      );
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
      due = Number.POSITIVE_INFINITY;
    },
  };
}
