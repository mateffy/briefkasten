import { describe, expect, it } from "vitest";
import { events, eventTable, pushSchema } from "./github-schemas";

describe("github event schemas", () => {
  it("exposes the event table with the known event names", () => {
    expect(Object.keys(events).toSorted()).toEqual([
      "check_run",
      "check_suite",
      "create",
      "delete",
      "issue_comment",
      "issues",
      "label",
      "ping",
      "pull_request",
      "pull_request_review",
      "pull_request_review_comment",
      "pull_request_review_thread",
      "push",
      "release",
      "status",
      "sub_issues",
      "workflow_run",
    ]);
    expect(eventTable["push"]).toBe(pushSchema);
  });

  it("parses a GitHub push payload into the typed shape", () => {
    const parsed = pushSchema.parse({
      ref: "refs/heads/main",
      before: "0".repeat(40),
      after: "a".repeat(40),
      pusher: { name: "alice", email: "alice@example.com", username: "alice" },
      repository: {
        id: 1,
        full_name: "octo/app",
        html_url: "https://github.com/octo/app",
        default_branch: "main",
      },
      commits: [],
      sender: { login: "alice" },
    });
    expect(parsed.ref).toBe("refs/heads/main");
    expect(parsed.repository.full_name).toBe("octo/app");
    expect(parsed.commits).toEqual([]);
  });
});

describe("issue label events", () => {
  it("keeps the label name so consumers can route on it", () => {
    const parsed = events.issues.parse({
      action: "labeled",
      issue: {
        html_url: "https://github.com/octo/app/issues/1",
        title: "t",
        state: "open",
        number: 1,
      },
      repository: { id: 1, full_name: "octo/app", html_url: "u", default_branch: "main" },
      label: { name: "agent:auto" },
    });
    expect(parsed.label?.name).toBe("agent:auto");
    expect(parsed.action).toBe("labeled");
  });
});
