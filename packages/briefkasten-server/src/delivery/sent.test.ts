import { describe, expect, it } from "vitest";
import { storedEvent, T0 } from "../test/store-contract";
import { deliveredRow, sendCounts } from "./sent";

describe("a send", () => {
  it("counts a delivery, and a redelivery when asked again", () => {
    expect(sendCounts(false)).toEqual({ deliveries: 1 });
    expect(sendCounts(true)).toEqual({ deliveries: 1, redeliveries: 1 });
  });

  it("logs a send without receipts as delivered, with how long the event waited", () => {
    expect(
      deliveredRow({
        event: storedEvent(),
        subscriber: "server",
        instance: null,
        attempt: 2,
        now: T0 + 40,
        redelivery: true,
      }),
    ).toEqual({
      id: null,
      subscriber: "server",
      instance: null,
      attempt: 2,
      at: new Date(T0 + 40).toISOString(),
      status: "delivered",
      latencyMs: 40,
      durationMs: null,
      error: null,
      redelivery: true,
    });
  });
});
