import { describe, expect, it } from "vitest";
import * as match from "./match";

describe("briefkasten/match", () => {
  it("exports the matching rules and the delivery shapes, for a browser", () => {
    expect(Object.keys(match).toSorted()).toEqual([
      "ALL_DELIVERY",
      "Backoff",
      "BriefkastenEvent",
      "DEFAULT_DELIVERY",
      "DeadLetterView",
      "DeadLettersPage",
      "DeliveryLimits",
      "DeliveryMode",
      "DeliveryPolicy",
      "DeliveryStatusView",
      "DeliveryView",
      "InstanceView",
      "ReceiptError",
      "Receipts",
      "Strategy",
      "addressPattern",
      "compileFilter",
      "compileFilters",
      "deliveryRefusal",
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
