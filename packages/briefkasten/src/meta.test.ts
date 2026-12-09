import { describe } from "vitest";
import { metaTest } from "@briefkasten/testing/meta";
import config from "../vitest.config";

describe("the package's coverage", () => {
  metaTest({
    root: new URL("..", import.meta.url),
    config,
    coveredBy: {
      // The SDK's test adapter, which the SDK's tests run on.
      "src/test/sdk.ts": [
        "src/embedded.test.ts",
        "src/inbox.test.ts",
        "src/patterns.test.ts",
        "src/send.test.ts",
      ],
    },
  });
});
