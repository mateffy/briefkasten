import { describe, expect, it } from "vitest";
import { DELIVERY_API } from "./api-delivery";

describe("the delivery operations", () => {
  it("act on a tenant with a manage token, and take event ids or all", () => {
    expect(
      Object.values(DELIVERY_API).every((each) => each.access === "manage" && each.tenant),
    ).toBe(true);
    expect(
      DELIVERY_API["deadLetters.replay"].readInput({ subscriber: "workers", all: true }).success,
    ).toBe(true);
    expect(DELIVERY_API["deadLetters.list"].readInput({ limit: "500" }).success).toBe(false);
  });
});
