import { coverage } from "@briefkasten/testing/coverage";
import { defineConfig } from "vitest/config";
import { fastTests } from "../../vitest.shared";

export default defineConfig({
  test: {
    ...fastTests,
    include: ["src/**/*.test.ts"],
    environment: "node",
    // The reference runs every scenario against a gateway in this process, many at once.
    testTimeout: 120_000,
    maxConcurrency: 8,
    hookTimeout: 60_000,
    coverage: coverage(),
  },
});
