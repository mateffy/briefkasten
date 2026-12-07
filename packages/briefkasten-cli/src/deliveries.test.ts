import { describe, expect, it } from "vitest";
import { buildersOf } from "./deliveries";

describe("buildersOf", () => {
  it("names every adapter's builders as --event takes them", () => {
    expect([...buildersOf("github").keys()]).toEqual([
      "push",
      "pull_request.opened",
      "pull_request.closed",
      "issues.opened",
      "issue_comment.created",
      "check_run.completed",
      "workflow_run.completed",
    ]);
    expect([...buildersOf("linear").keys()]).toEqual([
      "issue.create",
      "issue.update",
      "agent_session.created",
    ]);
    expect([...buildersOf("posthog").keys()]).toEqual([
      "error_tracking_issue.created",
      "error_tracking_issue.resolved",
    ]);
    expect(buildersOf("generic").get("deploy.finished")?.().event).toBe("deploy.finished");
    expect([...buildersOf("nightwatch").keys()]).toEqual(["issue.opened", "issue.resolved"]);
    expect([...buildersOf("sentry").keys()]).toEqual([
      "issue.created",
      "issue.resolved",
      "issue.assigned",
      "error.created",
      "event_alert.triggered",
      "metric_alert.critical",
      "metric_alert.warning",
      "metric_alert.resolved",
    ]);
    expect(() => buildersOf("toString")).toThrow("cannot build toString deliveries");
  });

  it("builds every symmetric preset's fixtures, and says why an asymmetric one has none", () => {
    expect([...buildersOf("stripe").keys()]).toEqual(["invoice.paid"]);
    expect(buildersOf("supabase").get("public.orders.INSERT")?.().event).toBe(
      "public.orders.INSERT",
    );
    expect(() => buildersOf("discord")).toThrow(
      "the CLI cannot build discord deliveries: only Discord interactions can sign them",
    );
  });
});
