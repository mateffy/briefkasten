import { describe } from "vitest";
import { conformance } from "../conformance";
import { gitlab } from "./gitlab";

describe("the gitlab preset", () => {
  conformance(gitlab);
});
