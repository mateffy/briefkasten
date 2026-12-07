import { defineConfig } from "vitest/config";
import { fastTests } from "../../vitest.shared";
import { coverage, TESTS } from "./src/coverage";

export default defineConfig({
  test: {
    ...fastTests,
    include: ["src/**/*.test.ts"],
    environment: "node",
    // The helper's own files are its sources here: it leaves out its tests only.
    coverage: { ...coverage(), exclude: [TESTS] },
  },
});
