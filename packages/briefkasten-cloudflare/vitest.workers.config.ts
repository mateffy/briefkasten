import { defineConfig } from "vitest/config";

/**
 * The Worker under `wrangler dev` (workerd, Miniflare): the integration tests in `test/`. Each
 * file starts the Worker once; they run one after another.
 */
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 120_000,
  },
});
