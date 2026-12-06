import type { SqlDriver } from "@briefkasten/server";
import { z } from "zod";
import type { SqlStorage } from "./runtime";

/**
 * A Durable Object's SQLite as the driver of briefkasten's SQL stores: the same events, meter and
 * key-value tables the Node runtime keeps in `node:sqlite`, private to one tenant's object.
 */

const Changes = z.object({ changes: z.number() });

export function objectSqlDriver(sql: SqlStorage): SqlDriver {
  return {
    script: (query) => {
      sql.exec(query);
    },
    all: (query, ...values) => sql.exec(query, ...values).toArray(),
    run: (query, ...values) => {
      sql.exec(query, ...values);
      return Changes.parse(sql.exec("SELECT changes() AS changes").toArray()[0]).changes;
    },
  };
}

/** Whether the object has kept anything yet: an unknown tenant's object stays empty. */
export function hasTables(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'").toArray()
      .length > 0
  );
}
