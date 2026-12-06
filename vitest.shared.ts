import { fileURLToPath } from "node:url";
import type { TestUserConfig } from "vitest/config";

/**
 * How every package's suite runs. Spread it into a package's `test` block.
 *
 * - `isolate: false`: a worker keeps its modules from one test file to the next, which makes a
 *   suite several times faster. `vitest.isolation.ts` puts spies, timers, globals and environment
 *   variables back after every file. `BRIEFKASTEN_TEST_ISOLATE=1` runs the suites isolated.
 * - `pool: "threads"`: worker threads start faster than forked processes.
 */
export const fastTests = {
  pool: "threads",
  isolate: process.env["BRIEFKASTEN_TEST_ISOLATE"] === "1",
  setupFiles: [fileURLToPath(new URL("vitest.isolation.ts", import.meta.url))],
  unstubEnvs: true,
  unstubGlobals: true,
} satisfies TestUserConfig;
