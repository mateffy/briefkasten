import { describe, expect, it } from "vitest";
import { COUNTERS, USAGE_DIMENSIONS } from "./ports";

describe("the meter's names", () => {
  it("lists the counters and the usage dimensions", () => {
    expect(COUNTERS).toContain("events");
    expect(COUNTERS).toContain("bytes");
    expect(USAGE_DIMENSIONS).toEqual(["hour", "day", "project", "source", "event", "subscriber"]);
  });
});
