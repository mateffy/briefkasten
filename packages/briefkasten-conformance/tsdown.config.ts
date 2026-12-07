import { defineConfig } from "tsdown";

/**
 * The fake gateway as one self-contained file, `dist/gateway.mjs`: briefkasten, its server and
 * zod are bundled in, so an SDK's test needs nothing but `node` on the PATH.
 */
export default defineConfig({
  entry: { gateway: "bin/gateway.ts" },
  format: "esm",
  platform: "node",
  dts: false,
  noExternal: [/.*/],
});
