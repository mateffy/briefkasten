import { describe } from "vitest";
import { deliveryStoreContract } from "../test/delivery-store-contract";
import { memoryDeliveryStore } from "./memory-store";

describe("the memory delivery store", () => {
  deliveryStoreContract(memoryDeliveryStore);
});
