import { describe, expect, it } from "vitest";
import { coverage, HELPER, SOURCES, TESTS } from "./coverage";

describe("coverage", () => {
  it("measures every source file at 100% of each metric, per file, leaving out the tests and this helper", () => {
    expect(coverage()).toEqual({
      provider: "v8",
      include: [SOURCES],
      exclude: [TESTS, HELPER],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100, perFile: true },
    });
  });

  it("leaves out the generated files it is given, after those", () => {
    expect(coverage(["src/presets/index.ts"]).exclude).toEqual([
      TESTS,
      HELPER,
      "src/presets/index.ts",
    ]);
  });
});
