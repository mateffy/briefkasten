/**
 * How many scenario runs a runner starts at once: `BRIEFKASTEN_CONFORMANCE_JOBS`, else
 * {@link DEFAULT_JOBS}. The runs wait on timers and the network, not the CPU, so many fit; the
 * few that cannot share the machine are `serial` and run alone (README, "The runner contract").
 */
export const DEFAULT_JOBS = 32;

export function conformanceJobs(given: string | undefined): number {
  if (given === undefined || given === "") {
    return DEFAULT_JOBS;
  }
  const jobs = Number(given);
  if (!Number.isInteger(jobs) || jobs < 1) {
    throw new Error(`BRIEFKASTEN_CONFORMANCE_JOBS is a positive whole number, not ${given}`);
  }
  return jobs;
}

/**
 * The two lanes of a run: the `serial` scenarios (big ones whose bursts would delay everyone,
 * and which a busy machine delays) run together with no other run, the rest together with no
 * serial one. A serial run that waits keeps new parallel ones from starting, so it never waits
 * long; a runner that starts the serial scenarios first runs them as one small batch.
 */
export class Lanes {
  private running = 0;
  private serial = false;
  private serialWaiting = 0;
  private readonly waiters: (() => void)[] = [];

  async run<T>(serial: boolean, work: () => Promise<T>): Promise<T> {
    if (serial) {
      this.serialWaiting += 1;
    }
    while (!this.admits(serial)) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (serial) {
      this.serialWaiting -= 1;
    }
    this.serial = serial;
    this.running += 1;
    try {
      return await work();
    } finally {
      this.running -= 1;
      for (const wake of this.waiters.splice(0)) {
        wake();
      }
    }
  }

  private admits(serial: boolean): boolean {
    if (this.running === 0) {
      return true;
    }
    return serial ? this.serial : !this.serial && this.serialWaiting === 0;
  }
}
