import { defineConfig } from "vitest/config";

/** The delivery scenarios against a real gateway (`src/e2e`): one file at a time, slow on purpose. */
export default defineConfig({
  test: {
    include: ["src/e2e/**/*.e2e.test.ts"],
    environment: "node",
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
