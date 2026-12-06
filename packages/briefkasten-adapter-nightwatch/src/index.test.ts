import { describe, expect, it } from "vitest";
import { adapter, events, nightwatch, nightwatchPreset, samples } from "./index";

describe("the package surface", () => {
  it("exposes the definition, the builder, the event table, the samples and the pieces a caller needs", () => {
    expect(adapter.id).toBe("nightwatch");
    expect(adapter.samples).toBe(samples);
    expect(adapter.preset).toBe(nightwatchPreset);
    expect(Object.keys(events)).toEqual(["error"]);
    expect(nightwatch({ secrets: ["s"] }).definition).toBe(adapter);
  });
});
