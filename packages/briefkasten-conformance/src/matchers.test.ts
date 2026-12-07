import { describe, expect, it } from "vitest";
import { isRecord, match } from "./matchers";

const ok = (expected: unknown, got: unknown): boolean => match(expected, got).length === 0;

describe("match", () => {
  it("matches plain JSON exactly", () => {
    expect(ok(1, 1)).toBe(true);
    expect(ok("a", "a")).toBe(true);
    expect(ok(null, null)).toBe(true);
    expect(match(1, 2)).toEqual([{ path: "$", expected: 1, got: 2 }]);
    expect(ok(true, "true")).toBe(false);
  });

  it("matches objects by their listed keys and fails on unlisted ones", () => {
    expect(ok({ a: 1 }, { a: 1 })).toBe(true);
    expect(match({ a: 1 }, { a: 1, b: 2 })).toEqual([{ path: "$.b", expected: undefined, got: 2 }]);
    expect(match({ a: 1 }, {})).toEqual([{ path: "$.a", expected: 1, got: undefined }]);
    expect(ok({ a: 1 }, { a: 1, b: undefined })).toBe(true);
    expect(ok({ a: 1 }, [1])).toBe(false);
    expect(ok({ a: 1 }, null)).toBe(false);
    expect(ok({}, {})).toBe(true);
  });

  it("matches arrays item by item, as long", () => {
    expect(ok([1, { a: 2 }], [1, { a: 2 }])).toBe(true);
    expect(match([1, 2], [1, 3])).toEqual([{ path: "$[1]", expected: 2, got: 3 }]);
    expect(ok([1], [1, 2])).toBe(false);
    expect(ok([1], "1")).toBe(false);
  });

  it("matches a string that ends in … as a prefix", () => {
    expect(ok("Error: boom…", "Error: boom\n    at x")).toBe(true);
    expect(ok("Error: boom…", "TypeError: boom")).toBe(false);
    expect(ok("Error…", 1)).toBe(false);
  });

  it("$any matches anything, there or not", () => {
    expect(ok({ a: { $any: true } }, {})).toBe(true);
    expect(ok({ a: { $any: true } }, { a: [1] })).toBe(true);
  });

  it("$absent matches only what is not there", () => {
    expect(ok({ a: { $absent: true } }, {})).toBe(true);
    expect(ok({ a: { $absent: true } }, { a: null })).toBe(false);
  });

  it("$range matches a number between its bounds, both included", () => {
    expect(ok({ $range: [1, 3] }, 1)).toBe(true);
    expect(ok({ $range: [1, 3] }, 3)).toBe(true);
    expect(ok({ $range: [1, 3] }, 4)).toBe(false);
    expect(ok({ $range: [1, 3] }, 0)).toBe(false);
    expect(ok({ $range: [1, 3] }, "2")).toBe(false);
    expect(() => match({ $range: [1] }, 1)).toThrow("$range takes [low, high]");
    expect(() => match({ $range: 1 }, 1)).toThrow("$range takes [low, high]");
  });

  it("$len matches the length of an array or a string, and $head its first items", () => {
    expect(ok({ $len: 2 }, [1, 2])).toBe(true);
    expect(ok({ $len: 2 }, "ab")).toBe(true);
    expect(ok({ $len: 2 }, [1])).toBe(false);
    expect(ok({ $len: 2 }, 2)).toBe(false);
    expect(ok({ $len: 3, $head: [1, 2] }, [1, 2, 3])).toBe(true);
    expect(match({ $len: 3, $head: [1, 9] }, [1, 2, 3])).toEqual([
      { path: "$[1]", expected: 9, got: 2 },
    ]);
    expect(ok({ $head: [1, 2] }, [1])).toBe(false);
    expect(ok({ $head: [1] }, "1")).toBe(false);
    expect(() => match({ $head: 1 }, [1])).toThrow("$head takes an array");
  });

  it("$unordered matches the items in any order, each once", () => {
    expect(ok({ $unordered: [1, 2] }, [2, 1])).toBe(true);
    expect(ok({ $unordered: [{ a: { $any: true } }, { a: 1 }] }, [{ a: 1 }, { a: 2 }])).toBe(true);
    expect(ok({ $unordered: [1, 1] }, [1, 2])).toBe(false);
    expect(ok({ $unordered: [1] }, [1, 2])).toBe(false);
    expect(ok({ $unordered: [1] }, 1)).toBe(false);
    expect(() => match({ $unordered: 1 }, [1])).toThrow("$unordered takes an array");
  });

  it("$oneOf matches whatever matches one of its options", () => {
    expect(ok({ $oneOf: [[1], [1, 2]] }, [1, 2])).toBe(true);
    expect(ok({ $oneOf: [[1], [1, 2]] }, [1])).toBe(true);
    expect(ok({ $oneOf: [[1], [1, 2]] }, [2])).toBe(false);
    expect(() => match({ $oneOf: 1 }, 1)).toThrow("$oneOf takes an array");
  });

  it("refuses an operator it does not know, and reads other $ keys beside plain ones as data", () => {
    expect(() => match({ $regex: "a" }, "a")).toThrow("unknown matcher operator $regex");
    expect(ok({ $event: "e1", id: "x" }, { $event: "e1", id: "x" })).toBe(true);
  });
});

describe("isRecord", () => {
  it("is true of objects only", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
  });
});
