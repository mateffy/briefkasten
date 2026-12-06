import { describe, expect, it } from "vitest";
import * as library from "./index";

describe("the package's exports", () => {
  it("offers the handler and the objects", () => {
    expect(Object.keys(library).toSorted()).toEqual([
      "Directory",
      "INSTANCE",
      "OBJECT_HEADER",
      "TenantObject",
      "createWorker",
    ]);
  });
});
