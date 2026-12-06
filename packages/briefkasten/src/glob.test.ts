import { describe, expect, it } from "vitest";
import { compileFilter, compileFilters, matchesAny } from "./glob";

describe("compileFilter", () => {
  it("matches ** across segments", () => {
    const filter = compileFilter("github:**");
    expect(filter.test("github:acme:octo/repo:refs/heads/main")).toBe(true);
    expect(filter.test("github:acme:a:b:c:d")).toBe(true);
  });

  it("matches * within a single segment only", () => {
    const filter = compileFilter("generic:acme:*");
    expect(filter.test("generic:acme:ci")).toBe(true);
    expect(filter.test("generic:acme:ci/run")).toBe(true);
    expect(filter.test("generic:acme:ci:run")).toBe(false);
  });

  it("treats all other characters as literal", () => {
    const filter = compileFilter("a.b[c]");
    expect(filter.test("a.b[c]")).toBe(true);
    expect(filter.test("axb")).toBe(false);
    expect(filter.test("a.b[")).toBe(false);
  });

  it("anchors both ends", () => {
    const filter = compileFilter("github:acme:x");
    expect(filter.test("github:acme:x")).toBe(true);
    expect(filter.test("github:acme:x:extra")).toBe(false);
    expect(filter.test("beforegithub:acme:x")).toBe(false);
  });
});

describe("matchesAny", () => {
  it("returns true when any filter matches", () => {
    expect(matchesAny([compileFilter("a:**"), compileFilter("b:**")], "b:1:2")).toBe(true);
    expect(matchesAny([compileFilter("a:**")], "b:1:2")).toBe(false);
  });
});

describe("compileFilters", () => {
  it("compiles a list of globs", () => {
    const filters = compileFilters(["a:**", "b:*"]);
    expect(filters).toHaveLength(2);
    expect(filters[0]?.test("a:x")).toBe(true);
    expect(filters[1]?.test("b:x")).toBe(true);
  });
});
