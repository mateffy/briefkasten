import { describe } from "vitest";
import { conformance } from "../conformance";
import { stripe } from "./stripe";

describe("the stripe preset", () => {
  conformance(stripe);
});
