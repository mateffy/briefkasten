import { memoryStores } from "@briefkasten/server";
import { describe, expect, it } from "vitest";
import { analyticsMeter } from "./meter";

const entry = {
  tenant: "acme",
  at: Date.parse("2026-12-03T14:00:00Z"),
  project: "acme-shop",
  source: "github",
  event: "pull_request",
  subscriber: "",
  counts: { events: 1, bytes: 120 },
};

describe("analyticsMeter", () => {
  it("is the store itself without a dataset", () => {
    const { events } = memoryStores();
    expect(analyticsMeter(events, undefined)).toBe(events);
  });

  it("counts in the store and writes one data point per entry", async () => {
    const { events } = memoryStores();
    const points: unknown[] = [];
    const store = analyticsMeter(events, { writeDataPoint: (point) => points.push(point) });
    await store.meter(entry);
    expect(points).toEqual([
      {
        indexes: ["acme"],
        blobs: ["acme-shop", "github", "pull_request", ""],
        doubles: [1, 0, 0, 0, 0, 120, 0, 0, 0],
      },
    ]);
    const rows = await events.usage("acme", {
      from: 0,
      to: Date.parse("2026-12-04T00:00:00Z"),
      by: [],
    });
    expect(rows[0]?.events).toBe(1);
  });
});
