import { describe, expect, it } from "vitest";
import * as match from "./match";

describe("briefkasten/match", () => {
  it("exports the matching rules alone", () => {
    expect(Object.keys(match).toSorted()).toEqual([
      "BriefkastenEvent",
      "addressPattern",
      "compileFilter",
      "compileFilters",
      "eventAddress",
      "matchesAny",
      "matchesFilters",
      "matchesPattern",
      "routeMatches",
      "routesSend",
      "tokenAllows",
    ]);
  });
});
