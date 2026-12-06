import { describe, expect, it } from "vitest";
import * as match from "./match";

describe("briefkasten/match", () => {
  it("exports the matching rules alone", () => {
    expect(Object.keys(match).toSorted()).toEqual([
      "BriefkastenEvent",
      "compileFilter",
      "compileFilters",
      "eventAddress",
      "matchesAny",
      "matchesFilters",
      "routeMatches",
      "routesSend",
      "tokenAllows",
    ]);
  });
});
