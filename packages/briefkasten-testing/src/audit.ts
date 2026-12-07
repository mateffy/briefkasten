import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { COVERAGE_COMMAND, NOT_SOURCES, SOURCES, TESTS } from "./coverage";

/**
 * The checks of the meta test: each answers the problems it finds in one package, as sentences,
 * and an empty list when there are none.
 */

/** The part of a package's `vitest.config.ts` the checks read. */
export interface PackageConfig {
  readonly test?: {
    readonly coverage?: {
      readonly provider?: string;
      readonly include?: readonly string[];
      readonly exclude?: readonly string[];
      readonly thresholds?: {
        readonly statements?: number;
        readonly branches?: number;
        readonly functions?: number;
        readonly lines?: number;
        readonly perFile?: boolean;
      };
    };
  };
}

/** Source files covered by tests that are not their colocated `*.test.ts`, each by the tests' paths. */
export type CoveredBy = Readonly<Record<string, readonly string[]>>;

const METRICS = ["statements", "branches", "functions", "lines"] as const;

/** How many of a file's first lines may carry its "generated" mark. */
const MARK_LINES = 3;

/** Whether coverage is measured over every source file, at 100% of each metric, per file. */
export function thresholdProblems(config: PackageConfig): string[] {
  const coverage = config.test?.coverage;
  if (coverage === undefined) return ["the vitest config sets no coverage"];
  const problems: string[] = [];
  if (coverage.provider !== "v8")
    problems.push(`the coverage provider is ${String(coverage.provider)}, not v8`);
  if (JSON.stringify(coverage.include) !== JSON.stringify([SOURCES])) {
    problems.push(`coverage includes ${JSON.stringify(coverage.include)}, not ["${SOURCES}"]`);
  }
  for (const metric of METRICS) {
    const value = coverage.thresholds?.[metric];
    if (value !== 100) problems.push(`the ${metric} threshold is ${String(value)}, not 100`);
  }
  if (coverage.thresholds?.perFile !== true) problems.push("the thresholds are not per file");
  return problems;
}

/** Whether a file says in its first lines that it is generated. */
export function isMarkedGenerated(text: string): boolean {
  return text
    .split("\n")
    .slice(0, MARK_LINES)
    .some((line) => /^\s*(\/\/|\/\*|\*).*\bgenerated\b/i.test(line));
}

/** The generated files a config leaves out: every entry of its exclude list but the test files. */
export function excludedFiles(config: PackageConfig): string[] {
  return (config.test?.coverage?.exclude ?? []).filter((entry) => !NOT_SOURCES.includes(entry));
}

/**
 * Whether the exclude list holds the test files and generated files only: each other entry a
 * path (no pattern) to a file under `src/` that says it is generated.
 */
export function excludeProblems(root: string, config: PackageConfig): string[] {
  const exclude = config.test?.coverage?.exclude ?? [];
  const problems = exclude.includes(TESTS) ? [] : [`the exclude list does not hold ${TESTS}`];
  for (const entry of excludedFiles(config)) {
    if (!entry.startsWith("src/") || /[*?{}[\]!]/.test(entry)) {
      problems.push(`${entry} is excluded, but only a generated file under src/ may be`);
      continue;
    }
    const file = join(root, entry);
    if (!existsSync(file)) problems.push(`${entry} is excluded, but does not exist`);
    else if (!isMarkedGenerated(readFileSync(file, "utf8"))) {
      problems.push(
        `${entry} is excluded, but does not say in its first lines that it is generated`,
      );
    }
  }
  return problems;
}

/** Every `.ts` file under a folder, as a path from `root` with `/` separators, sorted. */
export function typeScriptFiles(root: string, folder: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts")) found.push(relative(root, path).split(sep).join("/"));
    }
  };
  walk(join(root, folder));
  return found.toSorted();
}

/**
 * The files a test imports by a relative path (static, dynamic or `export … from`), as paths
 * from `root`. A specifier is resolved as a file, a `.js` name for its `.ts` file, or a folder's
 * `index.ts`; one that matches nothing is left out.
 */
export function importsOf(root: string, test: string): string[] {
  const text = readFileSync(join(root, test), "utf8");
  // Each match's one group: the specifier.
  const specifiers = [
    ...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.\.?(?:\/[^"']*)?)["']/g),
  ].flatMap((match) => match.slice(1, 2));
  const imported = new Set<string>();
  for (const specifier of specifiers) {
    const base = join(dirname(test), specifier.replace(/\.js$/, ".ts"));
    const hit = [base, `${base}.ts`, join(base, "index.ts")].find(
      (candidate) => candidate.endsWith(".ts") && existsSync(join(root, candidate)),
    );
    if (hit !== undefined) imported.add(hit.split(sep).join("/"));
  }
  return [...imported].toSorted();
}

/** Whether a test reaches a file through its imports, directly or through the files it imports. */
export function reaches(root: string, test: string, source: string): boolean {
  const seen = new Set<string>([test]);
  const queue = [test];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    for (const imported of importsOf(root, file)) {
      if (imported === source) return true;
      if (!seen.has(imported)) {
        seen.add(imported);
        queue.push(imported);
      }
    }
  }
  return false;
}

/**
 * Whether every source file under `src/` (not a test, not an excluded generated file) has a
 * colocated `*.test.ts` that reaches it through its imports, or is listed in `coveredBy` with tests
 * that exist and reach it so. An entry of `coveredBy` for a file that has its colocated test, or
 * that is no source file, is a problem too: the map lists exactly the exceptions.
 */
export function testProblems(
  root: string,
  config: PackageConfig,
  coveredBy: CoveredBy = {},
): string[] {
  const excluded = new Set(excludedFiles(config));
  const files = typeScriptFiles(root, "src");
  const sources = files.filter((file) => !file.endsWith(".test.ts") && !excluded.has(file));
  const tests = new Set(files.filter((file) => file.endsWith(".test.ts")));
  const problems: string[] = [];
  for (const source of sources) {
    const colocated = source.replace(/\.ts$/, ".test.ts");
    const listed = coveredBy[source];
    if (tests.has(colocated)) {
      if (!reaches(root, colocated, source)) {
        problems.push(`${colocated} does not reach ${source} through its imports`);
      }
      if (listed !== undefined)
        problems.push(`${source} has its colocated test, and needs no COVERED_BY entry`);
      continue;
    }
    if (listed === undefined || listed.length === 0) {
      problems.push(`${source} has no colocated ${colocated}, and no COVERED_BY entry`);
      continue;
    }
    for (const test of listed) {
      if (!tests.has(test))
        problems.push(`COVERED_BY names ${test} for ${source}, but it is no test file`);
      else if (!reaches(root, test, source))
        problems.push(
          `COVERED_BY names ${test} for ${source}, but it does not reach it through its imports`,
        );
    }
  }
  const known = new Set(sources);
  for (const source of Object.keys(coveredBy)) {
    if (!known.has(source)) problems.push(`COVERED_BY lists ${source}, which is no source file`);
  }
  return problems;
}

/** Whether the package's `test:coverage` script runs its suite with coverage. */
export function scriptProblems(root: string): string[] {
  const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const scripts =
    typeof manifest === "object" && manifest !== null && "scripts" in manifest
      ? manifest.scripts
      : undefined;
  const command =
    typeof scripts === "object" && scripts !== null && "test:coverage" in scripts
      ? scripts["test:coverage"]
      : undefined;
  return command === COVERAGE_COMMAND
    ? []
    : [`the test:coverage script is ${JSON.stringify(command)}, not "${COVERAGE_COMMAND}"`];
}

/** The meta test every package has, and the call it makes. */
export const META_TEST = "src/meta.test.ts";
const META_CALL = /\bmetaTest\(/;

/**
 * Whether every package in a `packages/` folder runs the meta test. A package is a folder whose
 * name `isPackage` accepts and that has a `package.json`.
 */
export function metaProblems(packages: string, isPackage: (name: string) => boolean): string[] {
  const problems: string[] = [];
  for (const name of readdirSync(packages).toSorted()) {
    if (!isPackage(name) || !existsSync(join(packages, name, "package.json"))) continue;
    const meta = join(packages, name, META_TEST);
    if (!existsSync(meta)) problems.push(`${name} has no ${META_TEST}`);
    else if (!META_CALL.test(readFileSync(meta, "utf8")))
      problems.push(`${name}'s ${META_TEST} does not call metaTest`);
  }
  return problems;
}
