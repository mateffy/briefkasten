import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "briefkasten";
import type { Scenario } from "./scenario";

/**
 * The protocol versions in the tree: the one `briefkasten` speaks (`PROTOCOL_VERSION`), the one
 * each scenario was written for, and the one each SDK claims. An SDK claims the version whose
 * scenarios it passes; the meta test fails while one claims less than the current version, so
 * the tree never ships an SDK that is behind.
 */

export { PROTOCOL_VERSION };

/** An SDK in the tree: in the monorepo `packages/briefkasten-sdk-<lang>`, mirrored `sdks/<lang>`. */
export interface Sdk {
  readonly lang: string;
  readonly dir: string;
}

/** The SDKs below a repository's root, in either layout. */
export function sdksIn(root: string): Sdk[] {
  const found: Sdk[] = [];
  const packages = join(root, "packages");
  if (existsSync(packages)) {
    for (const name of readdirSync(packages).toSorted()) {
      const lang = /^briefkasten-sdk-([a-z]+)$/.exec(name)?.[1];
      if (lang !== undefined) {
        found.push({ lang, dir: join(packages, name) });
      }
    }
  }
  const sdks = join(root, "sdks");
  if (existsSync(sdks)) {
    for (const lang of readdirSync(sdks).toSorted()) {
      found.push({ lang, dir: join(sdks, lang) });
    }
  }
  return found;
}

/**
 * How each language states the version it claims, once, in its sources: Python and Rust a
 * `PROTOCOL_VERSION` constant, Go a `ProtocolVersion` one.
 */
const CLAIM = /\b(?:PROTOCOL_VERSION|ProtocolVersion)\b[^=\n]*=\s*"(\d+\.\d+)"/;
const SOURCE = /\.(py|go|rs)$/;
const TEST = /(_test\.(py|go)|\/tests\/)/;
const SKIPPED = new Set(["node_modules", "target", ".venv", "dist", ".git"]);

function sourcesOf(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !SKIPPED.has(entry.name))
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        return sourcesOf(path);
      }
      return SOURCE.test(entry.name) && !TEST.test(path) ? [path] : [];
    })
    .toSorted();
}

/** The version an SDK claims, from the first of its sources that states one. */
export function claimedVersion(dir: string): string | undefined {
  for (const file of sourcesOf(dir)) {
    const claim = CLAIM.exec(readFileSync(file, "utf8"))?.[1];
    if (claim !== undefined) {
      return claim;
    }
  }
  return undefined;
}

/** -1, 0 or 1 as version `a` is before, the same as, or after `b`. */
export function compareVersions(a: string, b: string): number {
  const [majorA = 0, minorA = 0] = a.split(".").map(Number);
  const [majorB = 0, minorB = 0] = b.split(".").map(Number);
  return Math.sign(majorA - majorB || minorA - minorB);
}

/** What is wrong with the versions in a tree: SDKs behind or ahead, scenarios ahead. */
export function versionProblems(
  root: string,
  scenarios: readonly Scenario[],
  current: string = PROTOCOL_VERSION,
): string[] {
  const problems: string[] = [];
  for (const sdk of sdksIn(root)) {
    const claimed = claimedVersion(sdk.dir);
    if (claimed === undefined) {
      problems.push(`${sdk.lang}: no PROTOCOL_VERSION (or ProtocolVersion) in ${sdk.dir}`);
    } else if (compareVersions(claimed, current) < 0) {
      problems.push(
        `${sdk.lang} claims protocol ${claimed}, the current one is ${current}: it must pass the scenarios of ${current} and claim it`,
      );
    } else if (compareVersions(claimed, current) > 0) {
      problems.push(`${sdk.lang} claims protocol ${claimed}, which is newer than ${current}`);
    }
  }
  for (const scenario of scenarios) {
    if (compareVersions(scenario.protocol, current) > 0) {
      problems.push(`${scenario.name} is for protocol ${scenario.protocol}, newer than ${current}`);
    }
  }
  return problems;
}

/** Whether a scenario written for `scenario` runs for a client that claims `client`. */
export function runsFor(scenario: string, client: string): boolean {
  return scenario.split(".")[0] === client.split(".")[0] && compareVersions(scenario, client) <= 0;
}
