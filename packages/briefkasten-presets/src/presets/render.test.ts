import { describe } from "vitest";
import { conformance } from "../conformance";
import { render } from "./render";

describe("the render preset", () => {
  conformance(render);
});
