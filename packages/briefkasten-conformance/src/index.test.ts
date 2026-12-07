import { describe, expect, it } from "vitest";
import * as conformance from "./index";

describe("@briefkasten/conformance", () => {
  it("exposes the gateway, the scenarios, the TypeScript runner and the versions", () => {
    expect(Object.keys(conformance).toSorted()).toEqual([
      "PROTOCOL_VERSION",
      "SCENARIOS_DIR",
      "loadScenarios",
      "runScenario",
      "runsFor",
      "spawnGateway",
      "startGateway",
      "versionProblems",
    ]);
  });
});
