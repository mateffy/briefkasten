import { ALL_DELIVERY, BriefkastenError } from "briefkasten";
import { describe, expect, it } from "vitest";
import { ONE_RECEIPTS, subscriber } from "./test/dispatch-kit";
import { tenant, UNLIMITED } from "./test-kit";
import { checkDelivery, subscriberOf } from "./management-delivery";

describe("the delivery handlers' checks", () => {
  it("refuse a policy the plan does not allow, naming its field", () => {
    const free = tenant("acme", {
      limits: { ...UNLIMITED, delivery: { ...ALL_DELIVERY, modes: ["all"] } },
    });
    expect(() => {
      checkDelivery(free, ONE_RECEIPTS);
    }).toThrow("delivery.mode");
    expect(() => {
      checkDelivery(tenant("acme"), ONE_RECEIPTS);
    }).not.toThrow();
  });

  it("find a subscriber with its policy, and nothing else", () => {
    const acme = tenant("acme", { tokens: { workers: subscriber(ONE_RECEIPTS) } });
    expect(subscriberOf(acme, "workers").delivery).toEqual(ONE_RECEIPTS);
    expect(() => subscriberOf(acme, "nobody")).toThrow(BriefkastenError);
  });
});
