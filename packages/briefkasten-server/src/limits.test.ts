import { describe, expect, it } from "vitest";
import { memoryStores } from "./memory";
import { Budget, RateLimiter, monthStart } from "./limits";

describe("RateLimiter", () => {
  it("allows so many per key in each minute, and any number without a limit", () => {
    const clock = { now: 60_000 * 10 };
    const limiter = new RateLimiter(() => clock.now);
    expect(limiter.take("a", 2)).toBe(true);
    expect(limiter.take("a", 2)).toBe(true);
    expect(limiter.take("a", 2)).toBe(false);
    expect(limiter.take("b", 2)).toBe(true);
    expect(limiter.take("a", null)).toBe(true);
    clock.now += 60_000;
    expect(limiter.take("a", 2)).toBe(true);
  });
});

describe("Budget", () => {
  it("reads a month's events from the meter once, counts along, and starts again each month", async () => {
    const { events } = memoryStores();
    const clock = { now: Date.parse("2026-12-03T10:00:30Z") };
    await events.meter({
      tenant: "t",
      at: Date.parse("2026-12-02T10:00:00Z"),
      project: "p",
      source: "s",
      event: "e",
      subscriber: "",
      counts: { events: 2 },
    });
    await events.meter({
      tenant: "t",
      at: Date.parse("2026-11-30T10:00:00Z"),
      project: "p",
      source: "s",
      event: "e",
      subscriber: "",
      counts: { events: 9 },
    });
    const budget = new Budget(events, () => clock.now);
    expect(await budget.used("t")).toBe(2);
    expect(await budget.fits("t", 3)).toBe(true);
    await budget.add("t", 1);
    expect(await budget.fits("t", 3)).toBe(false);
    expect(await budget.fits("t", null)).toBe(true);
    budget.forget("t");
    expect(await budget.used("t")).toBe(2);
    clock.now = Date.parse("2027-01-01T00:30:00Z");
    expect(await budget.used("t")).toBe(0);
  });

  it("starts a month at its first UTC moment", () => {
    expect(new Date(monthStart(Date.parse("2026-12-31T23:59:59Z"))).toISOString()).toBe(
      "2026-12-01T00:00:00.000Z",
    );
  });
});
