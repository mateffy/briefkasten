import { describeDeliveryStore } from "../test/delivery-store-contract";
import { memoryDeliveryStore } from "./memory-store";

describeDeliveryStore("memory", memoryDeliveryStore);
