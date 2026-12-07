import { describe, expect, it } from "vitest";
import { openDelivery } from "../test/delivery-store-contract";
import { byLogOrder, matchesOpen } from "./store";

describe("open deliveries", () => {
  it("match a query field by field", () => {
    const row = openDelivery();
    expect(matchesOpen(row, {})).toBe(true);
    expect(matchesOpen(row, { tenant: "x" })).toBe(false);
    expect(matchesOpen(row, { states: ["dead"] })).toBe(false);
  });

  it("sort by event, then by id", () => {
    const a = openDelivery({ id: "dl_a" });
    expect(byLogOrder(a, a)).toBe(0);
    expect(byLogOrder(openDelivery({ id: "dl_b" }), a)).toBe(1);
    expect(byLogOrder(a, openDelivery({ id: "dl_b" }))).toBe(-1);
    expect(byLogOrder(openDelivery({ eventId: "e0" }), a)).toBe(-1);
  });
});
