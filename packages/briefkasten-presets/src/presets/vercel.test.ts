import { describe } from "vitest";
import { conformance } from "../conformance";
import { vercel } from "./vercel";

describe("the vercel preset", () => {
  conformance(vercel);
});
