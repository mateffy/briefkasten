/**
 * The coverage every briefkasten package is held to: each source file under `src/` at 100% of its
 * statements, branches, functions and lines. A package's `vitest.config.ts` sets
 * `coverage: coverage()`; `vitest run --coverage` (the `test:coverage` script) fails below it,
 * and the meta test (`./meta`) fails when a config sets anything else.
 */

/** The files coverage is measured over. */
export const SOURCES = "src/**/*.ts";

/** The test files, which coverage leaves out. */
export const TESTS = "src/**/*.test.ts";

/**
 * This helper's own files, which every package's meta test loads. vitest takes a file for one of
 * the package when its path starts with the package's folder, and matches `include` anywhere in a
 * path: `packages/briefkasten-testing/src/audit.ts` passes both for `packages/briefkasten`. The
 * helper is held to its coverage in its own package, which leaves this out of its list.
 */
export const HELPER = "**/briefkasten-testing/**";

/** What a package may leave out besides generated files: none of them is a source file of its. */
export const NOT_SOURCES: readonly string[] = [TESTS, HELPER];

/** The command of a package's `test:coverage` script. */
export const COVERAGE_COMMAND = "vitest run --coverage";

export interface Coverage {
  readonly provider: "v8";
  readonly include: string[];
  readonly exclude: string[];
  readonly thresholds: {
    readonly statements: number;
    readonly branches: number;
    readonly functions: number;
    readonly lines: number;
    readonly perFile: boolean;
  };
}

/**
 * The coverage options of a package. `generated` lists the generated files it leaves out, by
 * their path from the package (`src/presets/index.ts`); each one must say in its first lines that
 * it is generated. Nothing else may be left out: code no test reaches is deleted, not excluded.
 */
export function coverage(generated: readonly string[] = []): Coverage {
  return {
    provider: "v8",
    include: [SOURCES],
    exclude: [...NOT_SOURCES, ...generated],
    thresholds: { statements: 100, branches: 100, functions: 100, lines: 100, perFile: true },
  };
}
