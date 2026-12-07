import { describe, expect, it } from "vitest";
import { DEFAULT_PREFETCH, DeliveryDocument, ReceiptsDocument } from "./delivery-document";

describe("a delivery policy as written", () => {
  it("fills receipts and a one subscriber's prefetch with the authoring defaults", () => {
    const receipts = ReceiptsDocument.parse({});
    expect(receipts).toEqual({
      timeoutSeconds: 30,
      attempts: 5,
      backoff: { kind: "exponential", initialSeconds: 5, maxSeconds: 600 },
      errors: true,
    });
    expect(DeliveryDocument.parse({ mode: "all" })).toEqual({ mode: "all", receipts: null });
    expect(DeliveryDocument.parse({ mode: "one", receipts: true })).toEqual({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: DEFAULT_PREFETCH,
      receipts,
    });
    expect(DeliveryDocument.parse({ mode: "one" })).toMatchObject({
      prefetch: null,
      receipts: null,
    });
  });
});
