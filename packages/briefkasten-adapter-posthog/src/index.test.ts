import { describe, expect, it } from "vitest";
import { adapter, events, posthog, posthogPreset, samples } from "./index";

describe("the package surface", () => {
  it("exposes the definition, the builder, the event table, the samples and the pieces a caller needs", () => {
    expect(adapter.id).toBe("posthog");
    expect(adapter.samples).toBe(samples);
    expect(posthog({ secrets: ["s"] }).definition).toBe(adapter);
    expect(adapter.preset).toBe(posthogPreset);
    expect(Object.keys(events)).toEqual(["error"]);
  });
});
