import { describe } from "vitest";
import { conformance } from "../conformance";
import { clerk } from "./clerk";

describe("the clerk preset", () => {
  conformance(clerk);
});
