import { describe } from "vitest";
import { conformance } from "../conformance";
import { teams } from "./teams";

describe("the teams preset", () => {
  conformance(teams);
});
