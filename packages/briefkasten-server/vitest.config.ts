import { defineConfig } from "vitest/config";
import { fastTests } from "../../vitest.shared";

/** The gateway is held to 100% coverage, per file, like fabrik's own packages. */
export default defineConfig({
  test: {
    ...fastTests,
    include: ["src/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      thresholds: { 100: true, perFile: true },
    },
  },
});
