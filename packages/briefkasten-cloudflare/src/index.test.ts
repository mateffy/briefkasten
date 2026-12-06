import { describe, expect, it } from "vitest";
import * as library from "./index";

describe("the package's exports", () => {
  it("offers the handler, the objects and the bundled adapters", () => {
    expect(Object.keys(library).toSorted()).toEqual([
      "BUNDLED",
      "Directory",
      "INSTANCE",
      "OBJECT_HEADER",
      "TenantObject",
      "bundledAdapters",
      "createWorker",
    ]);
  });
});
