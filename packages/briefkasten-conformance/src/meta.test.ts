import { describe } from "vitest";
import { metaTest } from "@briefkasten/testing/meta";
import config from "../vitest.config";

describe("the package's coverage", () => {
  metaTest({
    root: new URL("..", import.meta.url),
    config,
  });
});
