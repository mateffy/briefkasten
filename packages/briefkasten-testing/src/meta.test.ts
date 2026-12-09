import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config from "../vitest.config";
import { metaProblems } from "./audit";
import { metaTest } from "./meta";

// This package's own meta test, which also covers `metaTest`.
describe("the package's coverage", () => {
  metaTest({ root: new URL("..", import.meta.url), config });
});

describe("the briefkasten packages", () => {
  it("each run the meta test", () => {
    const packages = fileURLToPath(new URL("../..", import.meta.url));
    expect(metaProblems(packages, (name) => /^briefkasten(-.+)?$/.test(name))).toEqual([]);
  });
});
