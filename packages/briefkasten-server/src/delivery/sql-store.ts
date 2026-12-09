import { ReceiptError } from "briefkasten";
import { z } from "zod";
import type { SqlDriver, SqlValue } from "../sql";
import { OPEN_STATES, type DeliveryStore, type OpenDelivery, type OpenQuery } from "./store";

/**
 * The dispatcher's state in the event store's SQLite (the Node runtime's file, a Durable
 * Object's database): the group cursors and the open deliveries.
 */

export const DELIVERY_SCHEMA = `
CREATE TABLE IF NOT EXISTS delivery_groups (
  tenant TEXT NOT NULL,
  subscriber TEXT NOT NULL,
  cursor TEXT,
  PRIMARY KEY (tenant, subscriber)
);
CREATE TABLE IF NOT EXISTS delivery_open (
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  subscriber TEXT NOT NULL,
  event_id TEXT NOT NULL,
  instance TEXT,
  state TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  sticky_key TEXT,
  lease_until_ms INTEGER,
  not_before_ms INTEGER,
  gone_since_ms INTEGER,
  last_error TEXT,
  updated_ms INTEGER NOT NULL,
  past TEXT NOT NULL,
  redelivery INTEGER NOT NULL,
  UNIQUE (tenant, subscriber, event_id, instance)
);
CREATE TABLE IF NOT EXISTS delivery_endpoints (
  tenant TEXT NOT NULL,
  subscriber TEXT NOT NULL,
  url TEXT NOT NULL,
  disabled_ms INTEGER NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (tenant, subscriber)
);
CREATE INDEX IF NOT EXISTS delivery_open_due ON delivery_open (tenant, state, lease_until_ms, not_before_ms);
CREATE INDEX IF NOT EXISTS delivery_open_key ON delivery_open (tenant, subscriber, sticky_key);
`;

const Row = z.object({
  id: z.string(),
  tenant: z.string(),
  subscriber: z.string(),
  event_id: z.string(),
  instance: z.string().nullable(),
  state: z.enum(OPEN_STATES),
  attempt: z.number(),
  sticky_key: z.string().nullable(),
  lease_until_ms: z.number().nullable(),
  not_before_ms: z.number().nullable(),
  gone_since_ms: z.number().nullable(),
  last_error: z.string().nullable(),
  updated_ms: z.number(),
  past: z.string(),
  redelivery: z.number(),
});
const CursorRow = z.object({ cursor: z.string().nullable() });
const DisabledRow = z.object({ url: z.string(), disabled_ms: z.number(), reason: z.string() });
const TABLES = ["delivery_groups", "delivery_open", "delivery_endpoints"];

function openOf(row: unknown): OpenDelivery {
  const parsed = Row.parse(row);
  return {
    id: parsed.id,
    tenant: parsed.tenant,
    subscriber: parsed.subscriber,
    eventId: parsed.event_id,
    instance: parsed.instance,
    state: parsed.state,
    attempt: parsed.attempt,
    stickyKey: parsed.sticky_key,
    leaseUntil: parsed.lease_until_ms,
    notBefore: parsed.not_before_ms,
    goneSince: parsed.gone_since_ms,
    lastError:
      parsed.last_error === null ? null : ReceiptError.parse(JSON.parse(parsed.last_error)),
    updated: parsed.updated_ms,
    past: z.array(z.string()).parse(JSON.parse(parsed.past)),
    redelivery: parsed.redelivery === 1,
  };
}

function valuesOf(delivery: OpenDelivery): SqlValue[] {
  return [
    delivery.id,
    delivery.tenant,
    delivery.subscriber,
    delivery.eventId,
    delivery.instance,
    delivery.state,
    delivery.attempt,
    delivery.stickyKey,
    delivery.leaseUntil,
    delivery.notBefore,
    delivery.goneSince,
    delivery.lastError === null ? null : JSON.stringify(delivery.lastError),
    delivery.updated,
    JSON.stringify(delivery.past),
    delivery.redelivery ? 1 : 0,
  ];
}

const INSERT = `INSERT OR REPLACE INTO delivery_open (id, tenant, subscriber, event_id, instance,
  state, attempt, sticky_key, lease_until_ms, not_before_ms, gone_since_ms, last_error,
  updated_ms, past, redelivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Runs synchronous database work as the port's promise: a throw becomes a rejection. */
function attempt<T>(work: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(work());
  });
}

/** The WHERE clause of a query over open deliveries. */
function where(query: OpenQuery): { readonly sql: string; readonly values: SqlValue[] } {
  const conditions: string[] = [];
  const values: SqlValue[] = [];
  const fields = [
    ["tenant", query.tenant],
    ["subscriber", query.subscriber],
    ["event_id", query.eventId],
    ["instance", query.instance],
  ] as const;
  for (const [column, value] of fields) {
    if (value !== undefined) {
      conditions.push(`${column} = ?`);
      values.push(value);
    }
  }
  if (query.states !== undefined) {
    conditions.push(`state IN (${query.states.map(() => "?").join(", ") || "NULL"})`);
    values.push(...query.states);
  }
  return { sql: conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`, values };
}

/** The delivery store over a SQL driver; the tables are made by the event store's schema. */
export function sqlDeliveryStore(driver: SqlDriver): DeliveryStore {
  return {
    cursor: (tenant, subscriber) =>
      attempt(() => {
        const [row] = driver.all(
          "SELECT cursor FROM delivery_groups WHERE tenant = ? AND subscriber = ?",
          tenant,
          subscriber,
        );
        return row === undefined ? undefined : CursorRow.parse(row).cursor;
      }),
    setCursor: (tenant, subscriber, cursor) =>
      attempt(() => {
        driver.run(
          "INSERT OR REPLACE INTO delivery_groups (tenant, subscriber, cursor) VALUES (?, ?, ?)",
          tenant,
          subscriber,
          cursor,
        );
      }),
    dropCursor: (tenant, subscriber) =>
      attempt(() => {
        driver.run(
          "DELETE FROM delivery_groups WHERE tenant = ? AND subscriber = ?",
          tenant,
          subscriber,
        );
      }),
    put: (delivery) =>
      attempt(() => {
        driver.run(INSERT, ...valuesOf(delivery));
      }),
    replace: (oldId, delivery) =>
      attempt(() => {
        driver.run("DELETE FROM delivery_open WHERE id = ?", oldId);
        driver.run(INSERT, ...valuesOf(delivery));
      }),
    delete: (tenant, id) =>
      attempt(() => {
        driver.run("DELETE FROM delivery_open WHERE tenant = ? AND id = ?", tenant, id);
      }),
    find: (tenant, deliveryId) =>
      attempt(() => {
        const [row] = driver.all(
          `SELECT * FROM delivery_open WHERE tenant = ? AND (id = ? OR
             EXISTS (SELECT 1 FROM json_each(past) WHERE value = ?))`,
          tenant,
          deliveryId,
          deliveryId,
        );
        return row === undefined ? undefined : openOf(row);
      }),
    list: (query) =>
      attempt(() => {
        const { sql, values } = where(query);
        return driver
          .all(`SELECT * FROM delivery_open ${sql} ORDER BY event_id, id`, ...values)
          .map(openOf);
      }),
    disabled: (tenant, subscriber) =>
      attempt(() => {
        const [row] = driver.all(
          "SELECT url, disabled_ms, reason FROM delivery_endpoints WHERE tenant = ? AND subscriber = ?",
          tenant,
          subscriber,
        );
        if (row === undefined) {
          return undefined;
        }
        const parsed = DisabledRow.parse(row);
        return { url: parsed.url, at: parsed.disabled_ms, reason: parsed.reason };
      }),
    setDisabled: (tenant, subscriber, state) =>
      attempt(() => {
        if (state === undefined) {
          driver.run(
            "DELETE FROM delivery_endpoints WHERE tenant = ? AND subscriber = ?",
            tenant,
            subscriber,
          );
        } else {
          driver.run(
            "INSERT OR REPLACE INTO delivery_endpoints (tenant, subscriber, url, disabled_ms, reason) VALUES (?, ?, ?, ?, ?)",
            tenant,
            subscriber,
            state.url,
            state.at,
            state.reason,
          );
        }
      }),
    dropSubscriber: (tenant, subscriber) =>
      attempt(() => {
        for (const table of TABLES) {
          driver.run(
            `DELETE FROM ${table} WHERE tenant = ? AND subscriber = ?`,
            tenant,
            subscriber,
          );
        }
      }),
    dropTenant: (tenant) =>
      attempt(() => {
        for (const table of TABLES) {
          driver.run(`DELETE FROM ${table} WHERE tenant = ?`, tenant);
        }
      }),
  };
}
