import { describe, expect, it } from "vitest";
import { numberField, recordOf, stringField } from "./object";

describe("recordOf", () => {
  it("converts objects to string-keyed records", () => {
    expect(recordOf({ a: 1, b: { c: 2 } })).toEqual({ a: 1, b: { c: 2 } });
  });

  it("returns an empty record for non-objects", () => {
    expect(recordOf(null)).toEqual({});
    expect(recordOf(undefined)).toEqual({});
    expect(recordOf("text")).toEqual({});
    expect(recordOf(42)).toEqual({});
  });
});

describe("stringField", () => {
  it("reads string fields and falls back to an empty string", () => {
    expect(stringField({ name: "alice" }, "name")).toBe("alice");
    expect(stringField({ name: 42 }, "name")).toBe("");
    expect(stringField({}, "missing")).toBe("");
  });
});

describe("numberField", () => {
  it("reads finite number fields and falls back to zero", () => {
    expect(numberField({ id: 7 }, "id")).toBe(7);
    expect(numberField({ id: 0 }, "id")).toBe(0);
    expect(numberField({ id: "7" }, "id")).toBe(0);
    expect(numberField({ id: Number.NaN }, "id")).toBe(0);
    expect(numberField({}, "missing")).toBe(0);
  });
});
