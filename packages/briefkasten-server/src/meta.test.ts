import { metaTest } from "@briefkasten/testing/meta";
import config from "../vitest.config";

metaTest({
  root: new URL("..", import.meta.url),
  config,
  coveredBy: {
    // The contracts every store and meter implementation runs, and the delivery tests' kit.
    "src/test/delivery-store-contract.ts": [
      "src/delivery/memory-store.test.ts",
      "src/delivery/sql-store.test.ts",
    ],
    "src/test/dispatch-kit.ts": ["src/delivery/dispatcher.test.ts", "src/gateway-delivery.test.ts"],
    "src/test/meter-contract.ts": ["src/memory.test.ts", "src/sql.test.ts"],
    "src/test/store-contract.ts": ["src/memory.test.ts", "src/sql.test.ts"],
  },
});
