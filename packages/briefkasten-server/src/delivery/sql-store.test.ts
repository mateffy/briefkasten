import { DatabaseSync } from "node:sqlite";
import { describe } from "vitest";
import { nodeSqlDriver } from "../node/sqlite";
import { deliveryStoreContract } from "../test/delivery-store-contract";
import { DELIVERY_SCHEMA, sqlDeliveryStore } from "./sql-store";

describe("the SQL delivery store", () => {
  deliveryStoreContract(() => {
    const driver = nodeSqlDriver(new DatabaseSync(":memory:"));
    driver.script(DELIVERY_SCHEMA);
    return sqlDeliveryStore(driver);
  });
});
