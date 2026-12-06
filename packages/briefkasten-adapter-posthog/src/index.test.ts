import { describe, expect, it } from "vitest";
import { adapter, events, keyOf, posthog, samples, signatureOf, toErrorEvent } from "./index";

describe("the package surface", () => {
  it("exposes the definition, the builder, the event table, the samples and the pieces a caller needs", () => {
    expect(adapter.id).toBe("posthog");
    expect(adapter.samples).toBe(samples);
    expect(posthog({ secret: "s" }).definition).toBe(adapter);
    expect(typeof signatureOf).toBe("function");
    expect(typeof keyOf).toBe("function");
    expect(typeof toErrorEvent).toBe("function");
    expect(Object.keys(events)).toEqual(["error"]);
  });
});
