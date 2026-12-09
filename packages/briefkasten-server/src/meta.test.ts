import { describe } from "vitest";
import { metaTest } from "@briefkasten/testing/meta";
import config from "../vitest.config";

describe("the package's coverage", () => {
  metaTest({
    root: new URL("..", import.meta.url),
    config,
    coveredBy: {
      // The contracts every store and meter implementation runs.
      "src/test/delivery-store-contract.ts": [
        "src/delivery/memory-store.test.ts",
        "src/delivery/sql-store.test.ts",
      ],
      "src/test/meter-contract.ts": ["src/memory.test.ts", "src/sql.test.ts"],
      "src/test/store-contract.ts": ["src/memory.test.ts", "src/sql.test.ts"],
    },
  });
});
