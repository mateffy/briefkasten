import { DatabaseSync } from "node:sqlite";
import { nodeSqlDriver } from "../node/sqlite";
import { describeDeliveryStore } from "../test/delivery-store-contract";
import { DELIVERY_SCHEMA, sqlDeliveryStore } from "./sql-store";

describeDeliveryStore("SQL", () => {
  const driver = nodeSqlDriver(new DatabaseSync(":memory:"));
  driver.script(DELIVERY_SCHEMA);
  return sqlDeliveryStore(driver);
});
