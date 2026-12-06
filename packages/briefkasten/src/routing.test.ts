import { describe, expect, it } from "vitest";
import type { BriefkastenEvent } from "./events";
import { routeMatches, routesSend, tokenAllows } from "./routing";

const EVENT: BriefkastenEvent = {
  id: "e1",
  tenant: "t",
  project: "web",
  adapter: "github",
  source: "gh",
  target: "acme/shop:pull:1",
  event: "pull_request",
  at: "2026-12-03T10:00:00Z",
  body: {},
};

describe("routing", () => {
  it("matches a route by source, event and target globs; an empty match takes everything", () => {
    expect(routeMatches({ match: {} }, EVENT)).toBe(true);
    expect(
      routeMatches({ match: { source: "gh", event: "pull_*", target: "acme/**" } }, EVENT),
    ).toBe(true);
    expect(routeMatches({ match: { source: "other" } }, EVENT)).toBe(false);
    // A single * stays within one segment of a target.
    expect(routeMatches({ match: { target: "acme/shop:*" } }, EVENT)).toBe(false);
  });

  it("sends everything without routes, else only what a route naming the subscriber takes", () => {
    expect(routesSend([], EVENT, "anyone")).toBe(true);
    const routes = [
      { match: { event: "pull_*" }, to: ["ci"] },
      { match: { event: "push" }, to: ["laptop"] },
    ];
    expect(routesSend(routes, EVENT, "ci")).toBe(true);
    expect(routesSend(routes, EVENT, "laptop")).toBe(false);
    expect(routesSend(routes, { ...EVENT, event: "push" }, "laptop")).toBe(true);
  });

  it("keeps a token to its project and filters", () => {
    expect(tokenAllows({ project: null, filters: [] }, EVENT)).toBe(true);
    expect(tokenAllows({ project: "api", filters: [] }, EVENT)).toBe(false);
    expect(tokenAllows({ project: "web", filters: ["web:github:**"] }, EVENT)).toBe(true);
    expect(tokenAllows({ project: "web", filters: ["web:linear:**"] }, EVENT)).toBe(false);
  });
});
