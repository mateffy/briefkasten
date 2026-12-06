import { describe, expect, it } from "vitest";
import { adapter, events, nightwatch, samples, signatureOf, toErrorEvent } from "./index";

describe("the package surface", () => {
  it("exposes the definition, the builder, the event table, the samples and the pieces a caller needs", () => {
    expect(adapter.id).toBe("nightwatch");
    expect(adapter.samples).toBe(samples);
    expect(typeof signatureOf).toBe("function");
    expect(typeof toErrorEvent).toBe("function");
    expect(Object.keys(events)).toEqual(["error"]);
    expect(nightwatch({ secret: "s" }).definition).toBe(adapter);
  });
});
