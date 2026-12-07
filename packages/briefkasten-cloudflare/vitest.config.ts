import { coverage } from "@briefkasten/testing/coverage";
import { defineConfig } from "vitest/config";
import { fastTests } from "../../vitest.shared";

/** The unit tests, with fakes for the Workers runtime: 100% coverage per file. */
export default defineConfig({
  test: {
    ...fastTests,
    include: ["src/**/*.test.ts"],
    environment: "node",
    coverage: coverage(),
  },
});
