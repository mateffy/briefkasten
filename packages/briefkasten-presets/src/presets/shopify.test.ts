import { describe } from "vitest";
import { conformance } from "../conformance";
import { shopify } from "./shopify";

describe("the shopify preset", () => {
  conformance(shopify);
});
