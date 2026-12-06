import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/match.ts"],
  format: "esm",
  dts: true,
});
