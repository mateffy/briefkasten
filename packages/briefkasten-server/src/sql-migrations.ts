import { recordOf } from "briefkasten";
import { z } from "zod";
import type { SqlDriver } from "./sql";

/**
 * The migrations of the SQL event store's tables (a Node gateway's SQLite file, a Durable
 * Object's database): numbered steps, each run once, with the schema the tables reached recorded
 * in the `kv` table (`schema:events`), as `./migrations` does for the stored tenants. The store's
 * readers only know the newest shape: an older row is migrated, never read as it was.
 */

export const EVENTS_SCHEMA_KEY = "schema:events";

/** The tables, from the schema before a step to the one after it. */
type Step = (driver: SqlDriver) => void;

const Row = z.object({ seq: z.number(), json: z.string() });

/**
 * 1 → 2: a delivery's error becomes an object (`{ message }`), and a delivery gets its id, its
 * instance and its duration (none, for what was sent before receipts existed); the meter gets
 * the `subscriber` dimension (`''` for the rows before it) and the delivery outcome counters.
 */
function receipts(driver: SqlDriver): void {
  for (const row of driver.all("SELECT seq, json FROM deliveries")) {
    const { seq, json } = Row.parse(row);
    const { error, ...rest } = recordOf(JSON.parse(json));
    const migrated = {
      id: null,
      instance: null,
      durationMs: null,
      ...rest,
      error: typeof error === "string" ? { message: error } : null,
    };
    driver.run("UPDATE deliveries SET json = ? WHERE seq = ?", JSON.stringify(migrated), seq);
  }
  driver.script(`
CREATE TABLE meter_next (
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
INSERT INTO meter_next SELECT tenant, hour, project, source, event, '', events,
  verificationFailures, deliveries, deliveryFailures, rateLimited, bytes, 0, 0, 0 FROM meter;
DROP TABLE meter;
ALTER TABLE meter_next RENAME TO meter;
`);
}

/** The steps, in order: `STEPS[n]` takes schema `n + 1` to `n + 2`. */
export const STEPS: readonly Step[] = [receipts];

/** The schema the tables have once every step ran: what a new database is made at. */
export const EVENTS_SCHEMA = STEPS.length + 1;

const Kv = z.object({ value: z.string() });

/**
 * Runs the steps an existing database has not had yet, before the store's schema is made. A
 * database without an events table is new: the schema is made at the newest, nothing to run.
 * Answers whether the database is new.
 */
export function migrateEvents(driver: SqlDriver): void {
  const existing =
    driver.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'").length >
    0;
  if (existing) {
    const [row] = driver.all("SELECT value FROM kv WHERE key = ?", EVENTS_SCHEMA_KEY);
    const from = row === undefined ? 1 : Number(Kv.parse(row).value);
    for (const step of STEPS.slice(from - 1)) {
      step(driver);
    }
  }
}

/** Records that the tables are at the newest schema (after the schema is made). */
export function recordEventsSchema(driver: SqlDriver): void {
  driver.run(
    "INSERT OR REPLACE INTO kv (key, value, expires_at) VALUES (?, ?, NULL)",
    EVENTS_SCHEMA_KEY,
    String(EVENTS_SCHEMA),
  );
}
