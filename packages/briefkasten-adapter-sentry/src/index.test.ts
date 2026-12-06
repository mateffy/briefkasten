import { describe, expect, it } from "vitest";
import { adapter, events, samples, sentry, signatureOf, toSentryEvent } from "./index";

describe("the package surface", () => {
  it("exposes the definition, the builder, the event table, the samples and the pieces a caller needs", () => {
    expect(adapter.id).toBe("sentry");
    expect(adapter.samples).toBe(samples);
    expect(typeof signatureOf).toBe("function");
    expect(typeof toSentryEvent).toBe("function");
    expect(Object.keys(events)).toEqual(["issue", "error", "event_alert", "metric_alert"]);
    expect(sentry({ secret: "s" }).definition).toBe(adapter);
  });
});
