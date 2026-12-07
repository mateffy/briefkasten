import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  excludeProblems,
  scriptProblems,
  testProblems,
  thresholdProblems,
  type CoveredBy,
  type PackageConfig,
} from "./audit";

export interface MetaTestOptions {
  /** The package's folder, as a URL: `new URL("..", import.meta.url)` from `src/meta.test.ts`. */
  readonly root: URL;
  /** The package's `vitest.config.ts`, imported. */
  readonly config: PackageConfig;
  /** The source files that have no colocated test, each with the tests that cover it. */
  readonly coveredBy?: CoveredBy;
}

/**
 * The meta test, which every briefkasten package runs from its `src/meta.test.ts`: its coverage
 * is held to 100% of each metric per file, it leaves out generated files only, every source file
 * has a test, and `test:coverage` runs it.
 */
export function metaTest({ root, config, coveredBy = {} }: MetaTestOptions): void {
  const dir = fileURLToPath(root);
  describe("the package's coverage", () => {
    it("is held to 100% of statements, branches, functions and lines, per file", () => {
      expect(thresholdProblems(config)).toEqual([]);
    });
    it("leaves out the tests and generated files only", () => {
      expect(excludeProblems(dir, config)).toEqual([]);
    });
    it("has a test for every source file", () => {
      expect(testProblems(dir, config, coveredBy)).toEqual([]);
    });
    it("is measured by the test:coverage script", () => {
      expect(scriptProblems(dir)).toEqual([]);
    });
  });
}
