import { coverage } from "@briefkasten/testing/coverage";
import { defineConfig } from "vitest/config";
import { fastTests } from "../../vitest.shared";

/** The gateway is held to 100% coverage, per file, like fabrik's own packages. */
export default defineConfig({
  test: {
    ...fastTests,
    include: ["src/**/*.test.ts"],
    // The end-to-end scenarios run in the e2e job (`vitest.e2e.config.ts`), not the unit gate.
    exclude: ["src/e2e/**"],
    environment: "node",
    coverage: coverage(),
  },
});
