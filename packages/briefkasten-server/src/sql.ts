import { z } from "zod";
import {
  BriefkastenEvent,
  COUNTERS,
  DELIVERY_STATUSES,
  ReceiptError,
  type Delivery,
  type EventStore,
  type KeyValueStore,
  type StoredEvent,
} from "briefkasten";
import { DELIVERY_SCHEMA, sqlDeliveryStore } from "./delivery/sql-store";
import type { DeliveryStore } from "./delivery/store";
import { countsOf, groupUsage, hourOf, inRange, type MeterRow } from "./memory";
import { migrateEvents, recordEventsSchema } from "./sql-migrations";

/**
 * The SQL stores: events (kept for the retention window, in arrival order), their deliveries,
 * the meter and the key-value state, in one SQLite database. A driver runs the statements: the
 * Node runtime's over `node:sqlite` (`@briefkasten/server/node`), the Cloudflare runtime's over a
 * Durable Object's SQLite.
 */

/** A value a statement binds. */
export type SqlValue = string | number | null;

/** A SQLite database, synchronous as both runtimes' are. */
export interface SqlDriver {
  /** Runs statements that bind nothing (the schema). */
  script(sql: string): void;
  /** The rows a query answers, as plain objects. */
  all(sql: string, ...values: SqlValue[]): unknown[];
  /** Runs one statement; answers how many rows it changed. */
  run(sql: string, ...values: SqlValue[]): number;
}

export interface SqlStores {
  readonly events: EventStore;
  readonly kv: KeyValueStore;
  readonly delivery: DeliveryStore;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant TEXT NOT NULL,
  id TEXT NOT NULL,
  project TEXT NOT NULL,
  source TEXT NOT NULL,
  event TEXT NOT NULL,
  verified INTEGER NOT NULL,
  held INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  json TEXT NOT NULL,
  UNIQUE (tenant, id)
);
CREATE INDEX IF NOT EXISTS events_at ON events (tenant, at_ms);
CREATE TABLE IF NOT EXISTS deliveries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant TEXT NOT NULL,
  event_id TEXT NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deliveries_event ON deliveries (tenant, event_id);
CREATE TABLE IF NOT EXISTS meter (
  tenant TEXT NOT NULL,
  hour TEXT NOT NULL,
  project TEXT NOT NULL,
  source TEXT NOT NULL,
  event TEXT NOT NULL,
  subscriber TEXT NOT NULL,
  events INTEGER NOT NULL,
  verificationFailures INTEGER NOT NULL,
  deliveries INTEGER NOT NULL,
  deliveryFailures INTEGER NOT NULL,
  rateLimited INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  deliveriesDone INTEGER NOT NULL,
  redeliveries INTEGER NOT NULL,
  deadLetters INTEGER NOT NULL,
  PRIMARY KEY (tenant, hour, project, source, event, subscriber)
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER
);
`;

const StoredEventSchema = BriefkastenEvent.extend({
  /** Empty for a refused delivery, which has none; the API answers it as null. */
  target: z.string(),
  verification: z.object({ ok: z.boolean(), method: z.string(), reason: z.string().nullable() }),
  held: z.boolean(),
  sizeBytes: z.number(),
  headers: z.record(z.string(), z.string()),
});

const DeliverySchema = z.object({
  id: z.string().nullable(),
  subscriber: z.string(),
  instance: z.string().nullable(),
  attempt: z.number(),
  at: z.string(),
  status: z.enum(DELIVERY_STATUSES),
  latencyMs: z.number().nullable(),
  durationMs: z.number().nullable(),
  error: ReceiptError.nullable(),
  redelivery: z.boolean(),
});
const DeliveryRow = z.object({ seq: z.number(), json: z.string() });
const IdRow = z.object({ id: z.string() });

const EventRow = z.object({ json: z.string() });
const SeqRow = z.object({ seq: z.number() });
const KvRow = z.object({ key: z.string(), value: z.string() });
const MeterSchema = z.object({
  hour: z.string(),
  project: z.string(),
  source: z.string(),
  event: z.string(),
  subscriber: z.string(),
  events: z.number(),
  verificationFailures: z.number(),
  deliveries: z.number(),
  deliveryFailures: z.number(),
  rateLimited: z.number(),
  bytes: z.number(),
  deliveriesDone: z.number(),
  redeliveries: z.number(),
  deadLetters: z.number(),
});

const FIELDS: readonly ("project" | "source" | "event")[] = ["project", "source", "event"];
const NO_KEEP: ReadonlySet<string> = new Set();

/** Runs synchronous database work as the port's promise: a throw becomes a rejection. */
function attempt<T>(work: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(work());
  });
}

function storedEvents(rows: readonly unknown[]): StoredEvent[] {
  return rows.map((row) => StoredEventSchema.parse(JSON.parse(EventRow.parse(row).json)));
}

const json = (event: StoredEvent): string => JSON.stringify(event);

export function sqlStores(
  driver: SqlDriver,
  options: { readonly now?: () => number } = {},
): SqlStores {
  const now = options.now ?? Date.now;
  migrateEvents(driver);
  driver.script(SCHEMA);
  driver.script(DELIVERY_SCHEMA);
  recordEventsSchema(driver);

  const all = (sql: string, ...values: SqlValue[]): unknown[] => driver.all(sql, ...values);
  const run = (sql: string, ...values: SqlValue[]): number => driver.run(sql, ...values);
  /** The arrival position of an event, or `undefined` when it is not kept. */
  const seqOf = (tenant: string, id: string | undefined): number | undefined => {
    if (id === undefined) {
      return undefined;
    }
    const row = all("SELECT seq FROM events WHERE tenant = ? AND id = ?", tenant, id)[0];
    return row === undefined ? undefined : SeqRow.parse(row).seq;
  };

  const events: EventStore = {
    append: (event) =>
      attempt(() => {
        run(
          `INSERT INTO events (tenant, id, project, source, event, verified, held, at_ms, json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          event.tenant,
          event.id,
          event.project,
          event.source,
          event.event,
          event.verification.ok ? 1 : 0,
          event.held ? 1 : 0,
          Date.parse(event.at),
          json(event),
        );
      }),
    after: (tenant, since, limit) =>
      attempt(() => {
        const start = seqOf(tenant, since);
        return {
          events: storedEvents(
            all(
              `SELECT json FROM events WHERE tenant = ? AND seq > ? AND verified = 1 AND held = 0
               ORDER BY seq LIMIT ?`,
              tenant,
              start ?? 0,
              limit,
            ),
          ),
          found: since === undefined || start !== undefined,
        };
      }),
    list: (tenant, query) =>
      attempt(() => {
        const conditions = ["tenant = ?", "seq > ?", "seq < ?"];
        const values: SqlValue[] = [
          tenant,
          seqOf(tenant, query.since) ?? 0,
          seqOf(tenant, query.before) ?? Number.MAX_SAFE_INTEGER,
        ];
        for (const field of FIELDS) {
          const value = query[field];
          if (value !== undefined) {
            conditions.push(`${field} = ?`);
            values.push(value);
          }
        }
        if (query.verified !== undefined) {
          conditions.push("verified = ?");
          values.push(query.verified ? 1 : 0);
        }
        return storedEvents(
          all(
            `SELECT json FROM events WHERE ${conditions.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
            ...values,
            query.limit,
          ),
        );
      }),
    newest: (tenant) =>
      attempt(() => {
        const [row] = all(
          `SELECT id FROM events WHERE tenant = ? AND verified = 1 AND held = 0
           ORDER BY seq DESC LIMIT 1`,
          tenant,
        );
        return row === undefined ? undefined : IdRow.parse(row).id;
      }),
    get: (tenant, id) =>
      attempt(
        () =>
          storedEvents(all("SELECT json FROM events WHERE tenant = ? AND id = ?", tenant, id))[0],
      ),
    held: (tenant, limit) =>
      attempt(() =>
        storedEvents(
          all(
            "SELECT json FROM events WHERE tenant = ? AND held = 1 ORDER BY seq LIMIT ?",
            tenant,
            limit,
          ),
        ),
      ),
    release: (tenant, id) =>
      attempt(() => {
        for (const event of storedEvents(
          all("SELECT json FROM events WHERE tenant = ? AND id = ?", tenant, id),
        )) {
          run(
            "UPDATE events SET held = 0, json = ? WHERE tenant = ? AND id = ?",
            json({ ...event, held: false }),
            tenant,
            id,
          );
        }
      }),
    recordDelivery: (tenant, eventId, delivery) =>
      attempt(() => {
        run(
          "INSERT INTO deliveries (tenant, event_id, json) VALUES (?, ?, ?)",
          tenant,
          eventId,
          JSON.stringify(delivery),
        );
      }),
    updateDelivery: (tenant, eventId, deliveryId, patch) =>
      attempt(() => {
        for (const row of all(
          "SELECT seq, json FROM deliveries WHERE tenant = ? AND event_id = ?",
          tenant,
          eventId,
        )) {
          const { seq, json: text } = DeliveryRow.parse(row);
          const delivery = DeliverySchema.parse(JSON.parse(text));
          if (delivery.id === deliveryId) {
            run(
              "UPDATE deliveries SET json = ? WHERE seq = ?",
              JSON.stringify({ ...delivery, ...patch }),
              seq,
            );
          }
        }
      }),
    deliveries: (tenant, eventId) =>
      attempt(() =>
        all(
          "SELECT json FROM deliveries WHERE tenant = ? AND event_id = ? ORDER BY seq",
          tenant,
          eventId,
        ).map((row): Delivery => DeliverySchema.parse(JSON.parse(EventRow.parse(row).json))),
      ),
    meter: (entry) =>
      attempt(() => {
        const counts = countsOf(entry);
        const updates = COUNTERS.map((counter) => `${counter} = ${counter} + excluded.${counter}`);
        run(
          `INSERT INTO meter (tenant, hour, project, source, event, subscriber, ${COUNTERS.join(", ")})
           VALUES (?, ?, ?, ?, ?, ?, ${COUNTERS.map(() => "?").join(", ")})
           ON CONFLICT (tenant, hour, project, source, event, subscriber)
           DO UPDATE SET ${updates.join(", ")}`,
          entry.tenant,
          hourOf(entry.at),
          entry.project,
          entry.source,
          entry.event,
          entry.subscriber,
          ...COUNTERS.map((counter) => counts[counter]),
        );
      }),
    usage: (tenant, query) =>
      attempt(() => {
        const rows = all("SELECT * FROM meter WHERE tenant = ?", tenant)
          .map((row): MeterRow => {
            const parsed = MeterSchema.parse(row);
            return {
              hour: parsed.hour,
              project: parsed.project,
              source: parsed.source,
              event: parsed.event,
              subscriber: parsed.subscriber,
              counts: parsed,
            };
          })
          .filter((row) => inRange(row.hour, query.from, query.to));
        return groupUsage(rows, query.by);
      }),
    prune: (tenant, before, keep = NO_KEEP) =>
      attempt(() => {
        const kept = JSON.stringify([...keep]);
        run(
          `DELETE FROM deliveries WHERE tenant = ? AND event_id IN
             (SELECT id FROM events WHERE tenant = ? AND at_ms < ?
                AND id NOT IN (SELECT value FROM json_each(?)))`,
          tenant,
          tenant,
          before,
          kept,
        );
        return run(
          `DELETE FROM events WHERE tenant = ? AND at_ms < ?
             AND id NOT IN (SELECT value FROM json_each(?))`,
          tenant,
          before,
          kept,
        );
      }),
    dropTenant: (tenant) =>
      attempt(() => {
        for (const table of ["events", "deliveries", "meter"]) {
          run(`DELETE FROM ${table} WHERE tenant = ?`, tenant);
        }
      }),
  };

  const kv: KeyValueStore = {
    get: (key) =>
      attempt(
        () =>
          all(
            "SELECT key, value FROM kv WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)",
            key,
            now(),
          ).map((row) => KvRow.parse(row).value)[0],
      ),
    put: (key, value, expiresAt) =>
      attempt(() => {
        run(
          "INSERT OR REPLACE INTO kv (key, value, expires_at) VALUES (?, ?, ?)",
          key,
          value,
          expiresAt ?? null,
        );
      }),
    delete: (key) =>
      attempt(() => {
        run("DELETE FROM kv WHERE key = ?", key);
      }),
    list: (prefix) =>
      attempt(() =>
        all(
          `SELECT key, value FROM kv WHERE substr(key, 1, ?) = ?
             AND (expires_at IS NULL OR expires_at > ?) ORDER BY key`,
          prefix.length,
          prefix,
          now(),
        ).map((row) => KvRow.parse(row)),
      ),
  };

  return { events, kv, delivery: sqlDeliveryStore(driver) };
}
