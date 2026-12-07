import { metaTest } from "@briefkasten/testing/meta";
import config from "../vitest.config";

metaTest({
  root: new URL("..", import.meta.url),
  config,
  coveredBy: {
    // The generated index of the presets, which the package's index gathers.
    "src/presets/index.ts": ["src/index.test.ts"],
  },
});
