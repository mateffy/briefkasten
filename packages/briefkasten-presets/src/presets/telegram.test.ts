import { describe } from "vitest";
import { conformance } from "../conformance";
import { telegram } from "./telegram";

describe("the telegram preset", () => {
  conformance(telegram);
});
