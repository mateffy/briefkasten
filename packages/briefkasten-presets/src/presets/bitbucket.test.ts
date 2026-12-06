import { describe } from "vitest";
import { conformance } from "../conformance";
import { bitbucket } from "./bitbucket";

describe("the bitbucket preset", () => {
  conformance(bitbucket);
});
