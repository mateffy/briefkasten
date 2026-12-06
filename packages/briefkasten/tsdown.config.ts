import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/match.ts", "src/spec.ts"],
  format: "esm",
  dts: true,
});
