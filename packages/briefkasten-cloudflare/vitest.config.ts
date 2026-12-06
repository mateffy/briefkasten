import { defineConfig } from "vitest/config";
import { fastTests } from "../../vitest.shared";

/** The unit tests, with fakes for the Workers runtime: 100% coverage per file. */
export default defineConfig({
  test: {
    ...fastTests,
    include: ["src/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/test/**"],
      thresholds: { 100: true, perFile: true },
    },
  },
});
