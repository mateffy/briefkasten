/**
 * A Durable Object has one alarm; the tenant's object has two kinds of work for it: the hourly
 * prune of what is past the retention, and the dispatcher's deadlines (leases, retries, graces).
 * `Alarms` multiplexes them: the alarm is set to the earliest of the two, and when it fires the
 * object runs whichever are due. A deadline survives hibernation: the alarm wakes the object.
 */

export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

/** How often the object prunes, once it keeps something. */
export const PRUNE_MS = 60 * 60 * 1000;

export class Alarms {
  /** When the next prune is due; nothing until the object keeps an event. */
  private pruneAt: number | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly storage: AlarmStorage,
    private readonly now: () => number,
  ) {}

  /** Asks for the alarm at this time, unless an earlier one is set. */
  wakeAt(at: number): Promise<void> {
    this.queue = this.queue.then(() => this.earliest(at));
    return this.queue;
  }

  private async earliest(at: number): Promise<void> {
    const set = await this.storage.getAlarm();
    if (set === null || set > at) {
      await this.storage.setAlarm(at);
    }
  }

  /** The object keeps events now: prune within the hour. */
  pruneLater(): Promise<void> {
    this.pruneAt ??= this.now() + PRUNE_MS;
    return this.wakeAt(this.pruneAt);
  }

  /**
   * The alarm fired: runs the dispatcher's due work, then the prune when it is due (a woken
   * object does not know when it pruned last, so it prunes and sets the next one an hour on).
   */
  async fired(work: {
    readonly tick: () => Promise<void>;
    readonly prune: () => Promise<void>;
  }): Promise<void> {
    await work.tick();
    if (this.pruneAt === undefined || this.pruneAt <= this.now()) {
      await work.prune();
      this.pruneAt = this.now() + PRUNE_MS;
    }
    await this.wakeAt(this.pruneAt);
  }
}
