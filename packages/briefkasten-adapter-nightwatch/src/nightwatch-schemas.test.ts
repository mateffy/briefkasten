import { describe, expect, it } from "vitest";
import {
  ACTIONS,
  deliverySchema,
  errorEventSchema,
  issuePayloadSchema,
} from "./nightwatch-schemas";

describe("the delivery schemas", () => {
  it("name the four documented issue actions", () => {
    expect(ACTIONS).toEqual(["opened", "reopened", "ignored", "resolved"]);
  });

  it("read the envelope, and keep fields Nightwatch adds later", () => {
    expect(
      deliverySchema.safeParse({ event: "issue.opened", timestamp: "t", payload: {} }).success,
    ).toBe(true);
    const payload = issuePayloadSchema.parse({
      application_id: "app",
      issue: { id: "i", ref: 1, details: { type: "slow-route" } },
      later: true,
    });
    expect(payload["later"]).toBe(true);
    expect(payload.issue["details"]).toEqual({ type: "slow-route" });
  });

  it("require what the event is addressed by", () => {
    expect(issuePayloadSchema.safeParse({ issue: { id: "i", ref: 1 } }).success).toBe(false);
    expect(issuePayloadSchema.safeParse({ application_id: "a", issue: { id: "i" } }).success).toBe(
      false,
    );
    expect(
      errorEventSchema.safeParse({
        action: "closed",
        application: "a",
        ref: 1,
        issue: "i",
        at: "t",
      }).success,
    ).toBe(false);
  });
});
