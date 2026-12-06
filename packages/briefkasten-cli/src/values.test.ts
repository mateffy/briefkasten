import { describe, expect, it } from "vitest";
import { countOf, durationOf, sinceOf } from "./values";

describe("durationOf", () => {
  it("reads milliseconds, seconds, minutes, hours and days", () => {
    expect(durationOf("500ms", "every")).toBe(500);
    expect(durationOf("1.5s", "every")).toBe(1500);
    expect(durationOf(" 2m ", "every")).toBe(120_000);
    expect(durationOf("1h", "every")).toBe(3_600_000);
    expect(durationOf("1d", "timeout")).toBe(86_400_000);
  });

  it("refuses anything else, naming the flag", () => {
    expect(() => durationOf("0s", "every")).toThrow("--every takes a duration");
    expect(() => durationOf("soon", "timeout")).toThrow("--timeout takes a duration");
  });
});

describe("countOf", () => {
  it("reads a whole number of at least one, or nothing", () => {
    expect(countOf(undefined, "count", "events")).toBeUndefined();
    expect(countOf("3", "count", "events")).toBe(3);
    expect(() => countOf("0", "count", "events")).toThrow(
      "--count takes a whole number of events, not 0",
    );
    expect(() => countOf("1.5", "count", "events")).toThrow("--count");
  });
});

describe("sinceOf", () => {
  const NOW = Date.parse("2026-12-04T12:00:00Z");

  it("reads a duration back from now, and a time", () => {
    expect(sinceOf("10m", NOW)).toEqual({ kind: "time", at: NOW - 600_000 });
    expect(sinceOf("2026-12-04T11:00:00Z", NOW)).toEqual({
      kind: "time",
      at: Date.parse("2026-12-04T11:00:00Z"),
    });
    expect(sinceOf("2026-12-04", NOW)).toEqual({ kind: "time", at: Date.parse("2026-12-04") });
  });

  it("reads anything else as an event id", () => {
    expect(sinceOf("evt_01", NOW)).toEqual({ kind: "id", id: "evt_01" });
  });

  it("refuses a date that is no date, and nothing", () => {
    expect(() => sinceOf("2026-13-45T99:00", NOW)).toThrow("--since takes an event id");
    expect(() => sinceOf("  ", NOW)).toThrow("--since needs a value");
  });
});
