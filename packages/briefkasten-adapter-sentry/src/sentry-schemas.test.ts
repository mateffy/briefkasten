import { describe, expect, it } from "vitest";
import {
  RESOURCES,
  deliverySchema,
  errorEventSchema,
  issueEventSchema,
  metricAlertEventSchema,
} from "./sentry-schemas";

describe("the delivery schemas", () => {
  it("name the documented resources and their actions", () => {
    expect(RESOURCES).toEqual({
      issue: ["created", "resolved", "assigned", "archived", "unresolved"],
      error: ["created"],
      event_alert: ["triggered"],
      metric_alert: ["critical", "warning", "resolved"],
    });
  });

  it("read the envelope, and keep fields Sentry adds later", () => {
    expect(deliverySchema.safeParse({ action: "created", data: {} }).success).toBe(true);
    expect(deliverySchema.safeParse({ action: "created" }).success).toBe(false);
    const body = issueEventSchema.parse({
      action: "created",
      data: { issue: { id: 12, title: "t", seerFixabilityScore: 0.4 }, later: 1 },
      later: true,
    });
    expect(body.data.issue.id).toBe("12");
    expect(body.data.issue["seerFixabilityScore"]).toBe(0.4);
    expect(body["later"]).toBe(true);
  });

  it("require what an event is addressed by, and a documented action", () => {
    expect(
      issueEventSchema.safeParse({ action: "created", data: { issue: { title: "t" } } }).success,
    ).toBe(false);
    expect(
      issueEventSchema.safeParse({ action: "deleted", data: { issue: { id: "1", title: "t" } } })
        .success,
    ).toBe(false);
    expect(
      errorEventSchema.safeParse({
        action: "created",
        data: { error: { event_id: "e", title: "t" } },
      }).success,
    ).toBe(false);
    expect(
      metricAlertEventSchema.safeParse({ action: "critical", data: { metric_alert: { id: "4" } } })
        .success,
    ).toBe(false);
  });
});
