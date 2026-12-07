import { DatabaseSync } from "node:sqlite";
import type { EventStore, KeyValueStore } from "briefkasten";
import type { DeliveryStore } from "../delivery/store";
import { sqlStores, type SqlDriver } from "../sql";

/** The SQL stores (`../sql`) in a `node:sqlite` database file: the default event store on Node. */

export interface SqliteStores {
  readonly events: EventStore;
  readonly kv: KeyValueStore;
  readonly delivery: DeliveryStore;
  close(): void;
}

/** A `node:sqlite` database as the SQL stores' driver. */
export function nodeSqlDriver(db: DatabaseSync): SqlDriver {
  return {
    script: (sql) => {
      db.exec(sql);
    },
    all: (sql, ...values) => db.prepare(sql).all(...values),
    run: (sql, ...values) => Number(db.prepare(sql).run(...values).changes),
  };
}

export function sqliteStores(
  path: string,
  options: { readonly now?: () => number } = {},
): SqliteStores {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  return {
    ...sqlStores(nodeSqlDriver(db), options),
    close: () => {
      db.close();
    },
  };
}
