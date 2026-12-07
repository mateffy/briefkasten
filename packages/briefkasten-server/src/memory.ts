import {
  COUNTERS,
  type Counter,
  type Delivery,
  type EventQuery,
  type EventStore,
  type KeyValueStore,
  type MeterEntry,
  type StoredEvent,
  type UsageDimension,
  type UsageRow,
} from "briefkasten";
import { memoryDeliveryStore } from "./delivery/memory-store";
import type { DeliveryStore } from "./delivery/store";

/**
 * The memory stores: a ring of the most recent events per tenant, their deliveries, the meter
 * and the key-value state, all in this process. Nothing survives a restart; the SQLite stores
 * are the default on Node. Runtime-agnostic, so a test or a Worker can use it too.
 */

export const DEFAULT_CAPACITY = 10_000;

const HOUR_LENGTH = 13;
const DAY_LENGTH = 10;
const FIELD_DIMENSIONS: readonly ("project" | "source" | "event" | "subscriber")[] = [
  "project",
  "source",
  "event",
  "subscriber",
];

/** The UTC hour a time falls in, e.g. `2026-12-03T14`. */
export function hourOf(at: number): string {
  return new Date(at).toISOString().slice(0, HOUR_LENGTH);
}

/** When an hour bucket starts, in epoch milliseconds. */
export function hourStart(hour: string): number {
  return Date.parse(`${hour}:00:00.000Z`);
}

/** One meter row: a tenant's counts in one hour for one project, source, event and subscriber. */
export interface MeterRow {
  readonly hour: string;
  readonly project: string;
  readonly source: string;
  readonly event: string;
  readonly subscriber: string;
  readonly counts: Readonly<Record<Counter, number>>;
}

function zeroCounts(): Record<Counter, number> {
  return {
    events: 0,
    verificationFailures: 0,
    deliveries: 0,
    deliveryFailures: 0,
    deliveriesDone: 0,
    redeliveries: 0,
    deadLetters: 0,
    rateLimited: 0,
    bytes: 0,
  };
}

/** Whether a meter hour falls between `from` (its hour included) and `to`. */
export function inRange(hour: string, from: number, to: number): boolean {
  const start = hourStart(hour);
  return start >= hourStart(hourOf(from)) && start < to;
}

/** Sums meter rows into usage rows grouped by the dimensions, sorted by their key. */
export function groupUsage(
  rows: readonly MeterRow[],
  by: readonly UsageDimension[],
): readonly UsageRow[] {
  const groups = new Map<
    string,
    { row: Record<string, string>; counts: Record<Counter, number> }
  >();
  for (const each of rows) {
    const row: Record<string, string> = {};
    if (by.includes("hour")) {
      row["bucket"] = each.hour;
    } else if (by.includes("day")) {
      row["bucket"] = each.hour.slice(0, DAY_LENGTH);
    }
    for (const dimension of FIELD_DIMENSIONS) {
      if (by.includes(dimension)) {
        row[dimension] = each[dimension];
      }
    }
    const key = JSON.stringify(row);
    const group = groups.get(key) ?? { row, counts: zeroCounts() };
    for (const counter of COUNTERS) {
      group.counts[counter] += each.counts[counter];
    }
    groups.set(key, group);
  }
  return [...groups.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([, group]) => ({ ...group.row, ...group.counts }));
}

/** The full counts of a meter entry: what it does not name is zero. */
export function countsOf(entry: MeterEntry): Record<Counter, number> {
  const counts = zeroCounts();
  for (const counter of COUNTERS) {
    counts[counter] = entry.counts[counter] ?? 0;
  }
  return counts;
}

/** Whether an event passes a history query's field filters (not its id bounds or limit). */
export function matchesQuery(event: StoredEvent, query: EventQuery): boolean {
  return (
    (query.project === undefined || event.project === query.project) &&
    (query.source === undefined || event.source === query.source) &&
    (query.event === undefined || event.event === query.event) &&
    (query.verified === undefined || event.verification.ok === query.verified)
  );
}

function deliverable(event: StoredEvent): boolean {
  return event.verification.ok && !event.held;
}

interface TenantState {
  events: StoredEvent[];
  readonly deliveries: Map<string, Delivery[]>;
  readonly meter: Map<string, MeterRow>;
}

export interface MemoryStores {
  readonly events: EventStore;
  readonly kv: KeyValueStore;
  readonly delivery: DeliveryStore;
}

/** Keeps only the events `keep` keeps, with their deliveries; answers how many it dropped. */
function drop(tenant: TenantState, keep: (event: StoredEvent) => boolean): number {
  const kept = tenant.events.filter(keep);
  for (const event of tenant.events) {
    if (!kept.includes(event)) {
      tenant.deliveries.delete(event.id);
    }
  }
  const dropped = tenant.events.length - kept.length;
  tenant.events = kept;
  return dropped;
}

export function memoryStores(
  options: { readonly now?: () => number; readonly capacity?: number } = {},
): MemoryStores {
  const now = options.now ?? Date.now;
  const capacity = options.capacity ?? DEFAULT_CAPACITY;
  const tenants = new Map<string, TenantState>();

  function state(tenant: string): TenantState {
    const found = tenants.get(tenant);
    if (found !== undefined) {
      return found;
    }
    const created: TenantState = { events: [], deliveries: new Map(), meter: new Map() };
    tenants.set(tenant, created);
    return created;
  }

  const events: EventStore = {
    append(event) {
      const tenant = state(event.tenant);
      tenant.events.push(event);
      if (tenant.events.length > capacity) {
        const oldest = new Set(tenant.events.slice(0, tenant.events.length - capacity));
        drop(tenant, (each) => !oldest.has(each));
      }
      return Promise.resolve();
    },
    after(tenant, since, limit) {
      const list = state(tenant).events;
      const index = since === undefined ? -1 : list.findIndex((each) => each.id === since);
      return Promise.resolve({
        events: list
          .slice(index + 1)
          .filter(deliverable)
          .slice(0, limit),
        found: since === undefined || index !== -1,
      });
    },
    list(tenant, query) {
      const list = state(tenant).events;
      const since = query.since === undefined ? -1 : list.findIndex((e) => e.id === query.since);
      const before = query.before === undefined ? -1 : list.findIndex((e) => e.id === query.before);
      return Promise.resolve(
        list
          .slice(since + 1, before === -1 ? list.length : before)
          .filter((event) => matchesQuery(event, query))
          .toReversed()
          .slice(0, query.limit),
      );
    },
    newest(tenant) {
      return Promise.resolve(state(tenant).events.findLast(deliverable)?.id);
    },
    get(tenant, id) {
      return Promise.resolve(state(tenant).events.find((event) => event.id === id));
    },
    held(tenant, limit) {
      return Promise.resolve(
        state(tenant)
          .events.filter((event) => event.held)
          .slice(0, limit),
      );
    },
    release(tenant, id) {
      const found = state(tenant);
      found.events = found.events.map((event) =>
        event.id === id ? { ...event, held: false } : event,
      );
      return Promise.resolve();
    },
    recordDelivery(tenant, eventId, delivery) {
      const deliveries = state(tenant).deliveries;
      deliveries.set(eventId, [...(deliveries.get(eventId) ?? []), delivery]);
      return Promise.resolve();
    },
    updateDelivery(tenant, eventId, deliveryId, patch) {
      const deliveries = state(tenant).deliveries;
      const log = deliveries.get(eventId) ?? [];
      deliveries.set(
        eventId,
        log.map((each) => (each.id === deliveryId ? { ...each, ...patch } : each)),
      );
      return Promise.resolve();
    },
    deliveries(tenant, eventId) {
      return Promise.resolve(state(tenant).deliveries.get(eventId) ?? []);
    },
    meter(entry) {
      const meter = state(entry.tenant).meter;
      const hour = hourOf(entry.at);
      const key = JSON.stringify([
        hour,
        entry.project,
        entry.source,
        entry.event,
        entry.subscriber,
      ]);
      const counts = countsOf(entry);
      const previous = meter.get(key);
      if (previous !== undefined) {
        for (const counter of COUNTERS) {
          counts[counter] += previous.counts[counter];
        }
      }
      meter.set(key, {
        hour,
        project: entry.project,
        source: entry.source,
        event: entry.event,
        subscriber: entry.subscriber,
        counts,
      });
      return Promise.resolve();
    },
    usage(tenant, query) {
      const rows = [...state(tenant).meter.values()].filter((row) =>
        inRange(row.hour, query.from, query.to),
      );
      return Promise.resolve(groupUsage(rows, query.by));
    },
    prune(tenant, before, keep = new Set()) {
      return Promise.resolve(
        drop(state(tenant), (event) => Date.parse(event.at) >= before || keep.has(event.id)),
      );
    },
    dropTenant(tenant) {
      tenants.delete(tenant);
      return Promise.resolve();
    },
  };

  const values = new Map<string, { readonly value: string; readonly expiresAt?: number }>();
  const live = (entry: { readonly expiresAt?: number }): boolean =>
    entry.expiresAt === undefined || entry.expiresAt > now();

  const kv: KeyValueStore = {
    get(key) {
      const entry = values.get(key);
      return Promise.resolve(entry !== undefined && live(entry) ? entry.value : undefined);
    },
    put(key, value, expiresAt) {
      values.set(key, expiresAt === undefined ? { value } : { value, expiresAt });
      return Promise.resolve();
    },
    delete(key) {
      values.delete(key);
      return Promise.resolve();
    },
    list(prefix) {
      return Promise.resolve(
        [...values.entries()]
          .filter(([key, entry]) => key.startsWith(prefix) && live(entry))
          .toSorted(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, entry]) => ({ key, value: entry.value })),
      );
    },
  };

  return { events, kv, delivery: memoryDeliveryStore() };
}
