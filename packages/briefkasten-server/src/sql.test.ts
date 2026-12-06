import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { nodeSqlDriver } from "./node/sqlite";
import { sqlStores } from "./sql";
import { describeEventStore, storedEvent, type TestClock } from "./test/store-contract";

const clock: TestClock = { now: 0 };

describeEventStore(
  "sql",
  () =>
    Promise.resolve(
      sqlStores(nodeSqlDriver(new DatabaseSync(":memory:")), { now: () => clock.now }),
    ),
  clock,
);

describe("sqlStores", () => {
  it("creates its tables once and keeps what an earlier open wrote", async () => {
    const driver = nodeSqlDriver(new DatabaseSync(":memory:"));
    await sqlStores(driver).events.append(storedEvent({ id: "a" }));
    expect((await sqlStores(driver).events.get("acme", "a"))?.id).toBe("a");
  });

  it("reads the clock of the platform when none is given", async () => {
    const { kv } = sqlStores(nodeSqlDriver(new DatabaseSync(":memory:")));
    await kv.put("gone", "v", Date.now() - 1);
    await kv.put("kept", "v", Date.now() + 60_000);
    expect(await kv.get("gone")).toBeUndefined();
    expect(await kv.get("kept")).toBe("v");
  });
});
