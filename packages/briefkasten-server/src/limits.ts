import type { EventStore } from "briefkasten";

/**
 * The limits a tenant's config sets (PLAN §7): a rate per source and a monthly budget. The
 * gateway only enforces and counts; a control plane decides the numbers.
 */

const MINUTE = 60_000;

/** Fixed one-minute windows, per key. */
export class RateLimiter {
  private readonly windows = new Map<string, { readonly minute: number; count: number }>();

  constructor(private readonly now: () => number) {}

  /** Takes one from the key's window; false when the window already has `perMinute`. */
  take(key: string, perMinute: number | null): boolean {
    if (perMinute === null) {
      return true;
    }
    const minute = Math.floor(this.now() / MINUTE);
    const window = this.windows.get(key);
    if (window === undefined || window.minute !== minute) {
      this.windows.set(key, { minute, count: 1 });
      return true;
    }
    if (window.count >= perMinute) {
      return false;
    }
    window.count += 1;
    return true;
  }
}

/** The first moment of the UTC month `at` is in. */
export function monthStart(at: number): number {
  const date = new Date(at);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

/** Events accepted this month, per tenant: read once from the meter, then counted along. */
export class Budget {
  private readonly counts = new Map<string, { readonly month: number; count: number }>();

  constructor(
    private readonly store: EventStore,
    private readonly now: () => number,
  ) {}

  /** This month's count of a tenant, read from the meter when the month is new to it. */
  private async entry(tenant: string): Promise<{ readonly month: number; count: number }> {
    const month = monthStart(this.now());
    const known = this.counts.get(tenant);
    if (known?.month === month) {
      return known;
    }
    const rows = await this.store.usage(tenant, { from: month, to: this.now(), by: [] });
    const entry = { month, count: rows.reduce((sum, row) => sum + row.events, 0) };
    this.counts.set(tenant, entry);
    return entry;
  }

  async used(tenant: string): Promise<number> {
    return (await this.entry(tenant)).count;
  }

  /** Whether one more event fits under `limit` (`null`: no limit). */
  async fits(tenant: string, limit: number | null): Promise<boolean> {
    return limit === null || (await this.used(tenant)) < limit;
  }

  async add(tenant: string, events: number): Promise<void> {
    (await this.entry(tenant)).count += events;
  }

  forget(tenant: string): void {
    this.counts.delete(tenant);
  }
}
