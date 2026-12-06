import { describe } from "vitest";
import { conformance } from "../conformance";
import { resend } from "./resend";

describe("the resend preset", () => {
  conformance(resend);
});
