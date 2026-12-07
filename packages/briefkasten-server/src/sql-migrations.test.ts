import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { nodeSqlDriver } from "./node/sqlite";
import { sqlStores } from "./sql";
import { EVENTS_SCHEMA, EVENTS_SCHEMA_KEY } from "./sql-migrations";

/** The tables as a build before receipts made them (schema 1). */
const V1 = `
CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL, id TEXT NOT NULL,
  project TEXT NOT NULL, source TEXT NOT NULL, event TEXT NOT NULL, verified INTEGER NOT NULL,
  held INTEGER NOT NULL, at_ms INTEGER NOT NULL, json TEXT NOT NULL, UNIQUE (tenant, id));
CREATE TABLE deliveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL,
  event_id TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE meter (tenant TEXT NOT NULL, hour TEXT NOT NULL, project TEXT NOT NULL,
  source TEXT NOT NULL, event TEXT NOT NULL, events INTEGER NOT NULL,
  verificationFailures INTEGER NOT NULL, deliveries INTEGER NOT NULL,
  deliveryFailures INTEGER NOT NULL, rateLimited INTEGER NOT NULL, bytes INTEGER NOT NULL,
  PRIMARY KEY (tenant, hour, project, source, event));
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER);
`;

describe("the SQL store's migrations", () => {
  it("rewrite a delivery's error as an object and give the meter its subscriber, once", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(V1);
    const old = { subscriber: "s", attempt: 1, at: "t", latencyMs: 1, redelivery: false };
    db.prepare("INSERT INTO deliveries (tenant, event_id, json) VALUES ('acme', 'e1', ?)").run(
      JSON.stringify({ ...old, status: "failed", error: "gone" }),
    );
    db.prepare("INSERT INTO deliveries (tenant, event_id, json) VALUES ('acme', 'e1', ?)").run(
      JSON.stringify({ ...old, status: "delivered", error: null }),
    );
    db.exec("INSERT INTO meter VALUES ('acme', '2026-12-03T14', 'p', 's', 'e', 2, 0, 1, 0, 0, 9)");
    const stores = sqlStores(nodeSqlDriver(db));
    expect(
      (await stores.events.deliveries("acme", "e1")).map((each) => [
        each.error,
        each.id,
        each.instance,
      ]),
    ).toEqual([
      [{ message: "gone" }, null, null],
      [null, null, null],
    ]);
    const [row] = await stores.events.usage("acme", {
      from: 0,
      to: Date.parse("2027-01-01"),
      by: ["subscriber"],
    });
    expect(row).toMatchObject({
      subscriber: "",
      events: 2,
      deliveries: 1,
      bytes: 9,
      deliveriesDone: 0,
    });
    expect(await stores.kv.get(EVENTS_SCHEMA_KEY)).toBe(String(EVENTS_SCHEMA));
    // Again: nothing to run.
    sqlStores(nodeSqlDriver(db));
    expect((await stores.events.deliveries("acme", "e1"))[0]?.error).toEqual({ message: "gone" });
  });

  it("makes a new database at the newest schema", async () => {
    const stores = sqlStores(nodeSqlDriver(new DatabaseSync(":memory:")));
    expect(await stores.kv.get(EVENTS_SCHEMA_KEY)).toBe(String(EVENTS_SCHEMA));
  });
});
