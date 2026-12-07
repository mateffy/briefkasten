import { describe, expect, it } from "vitest";
import { DEFAULT_CAPACITY, hourOf, hourStart, memoryStores } from "./memory";
import { describeEventStore, storedEvent, type TestClock } from "./test/store-contract";

const clock: TestClock = { now: 0 };

describeEventStore("memory", () => Promise.resolve(memoryStores({ now: () => clock.now })), clock);

describe("memoryStores", () => {
  it("keeps only the most recent events of a tenant, with their deliveries", async () => {
    const { events } = memoryStores({ capacity: 2 });
    await events.append(storedEvent({ id: "a" }));
    await events.recordDelivery("acme", "a", {
      id: null,
      instance: null,
      durationMs: null,
      subscriber: "s",
      attempt: 1,
      at: "",
      status: "delivered",
      latencyMs: 1,
      error: null,
      redelivery: false,
    });
    await events.append(storedEvent({ id: "b" }));
    await events.append(storedEvent({ id: "c" }));
    expect((await events.list("acme", { limit: 10 })).map((event) => event.id)).toEqual(["c", "b"]);
    expect(await events.deliveries("acme", "a")).toEqual([]);
    const resumed = await events.after("acme", "a", 10);
    expect(resumed.found).toBe(false);
  });

  it("defaults to the real clock and a large ring", async () => {
    const { kv } = memoryStores();
    await kv.put("a", "1", Date.now() + 60_000);
    expect(await kv.get("a")).toBe("1");
    expect(DEFAULT_CAPACITY).toBe(10_000);
  });

  it("names hours in UTC", () => {
    expect(hourOf(Date.parse("2026-12-03T14:59:59.999Z"))).toBe("2026-12-03T14");
    expect(hourStart("2026-12-03T14")).toBe(Date.parse("2026-12-03T14:00:00.000Z"));
  });
});
