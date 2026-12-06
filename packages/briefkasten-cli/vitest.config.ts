import { defineConfig } from "vitest/config";
import { fastTests } from "../../vitest.shared";

export default defineConfig({
  test: {
    ...fastTests,
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
