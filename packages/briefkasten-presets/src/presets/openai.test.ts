import { describe } from "vitest";
import { conformance } from "../conformance";
import { openai } from "./openai";

describe("the openai preset", () => {
  conformance(openai);
});
