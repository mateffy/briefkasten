import { describe } from "vitest";
import { conformance } from "../conformance";
import { jira } from "./jira";

describe("the jira preset", () => {
  conformance(jira);
});
