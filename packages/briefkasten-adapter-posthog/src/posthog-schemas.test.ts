import { describe, expect, it } from "vitest";
import { EVENT_PREFIX, alertBodySchema, errorEventSchema } from "./posthog-schemas";

const ISSUE = "01936f3a-4b5c-7d8e-9f00-112233445566";

describe("the alert schemas", () => {
  it("name error tracking's internal issue events", () => {
    expect(EVENT_PREFIX).toBe("$error_tracking_issue_");
  });

  it("read the documented JSON Body, the project as a number or its digits", () => {
    const body = alertBodySchema.parse({
      event: "$error_tracking_issue_created",
      issue: ISSUE,
      project: 7,
      title: "",
      later: true,
    });
    expect(body.project).toBe("7");
    expect(body.title).toBeUndefined();
    expect(body["later"]).toBe(true);
    expect(alertBodySchema.parse({ event: "e", issue: ISSUE, project: "7" }).project).toBe("7");
  });

  it("refuse an issue that is not an id, and a project that is not a number", () => {
    expect(alertBodySchema.safeParse({ event: "e", issue: "x", project: 7 }).success).toBe(false);
    expect(alertBodySchema.safeParse({ event: "e", issue: ISSUE, project: "a" }).success).toBe(
      false,
    );
    expect(alertBodySchema.safeParse({ event: "e", issue: ISSUE, project: -1 }).success).toBe(
      false,
    );
    expect(errorEventSchema.safeParse({ action: "created" }).success).toBe(false);
  });
});
