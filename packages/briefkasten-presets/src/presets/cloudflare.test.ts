import { describe } from "vitest";
import { conformance } from "../conformance";
import { cloudflare } from "./cloudflare";

describe("the cloudflare preset", () => {
  conformance(cloudflare);
});
