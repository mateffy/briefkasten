import { describe, expect, it } from "vitest";
import {
  BriefkastenEvent,
  addressPattern,
  eventAddress,
  matchesFilters,
  matchesPattern,
} from "./events";

const EVENT: BriefkastenEvent = {
  id: "e1",
  tenant: "default",
  project: "acme-shop",
  adapter: "github",
  source: "gh",
  target: "acme/shop:pull:42",
  event: "pull_request.opened",
  at: "2026-12-04T12:00:00Z",
  body: {},
};

describe("patterns", () => {
  it("expand source:event to the full address; a full address stays as it is", () => {
    expect(addressPattern("gh:pull_request.*")).toBe("*:*:gh:**:pull_request.*");
    expect(addressPattern("acme-shop:github:*:**:push")).toBe("acme-shop:github:*:**:push");
  });

  it("match source:event, the full address, and any of several", () => {
    expect(matchesPattern("gh:pull_request.opened", EVENT)).toBe(true);
    expect(matchesPattern("gh:pull_request.*", EVENT)).toBe(true);
    expect(matchesPattern("*:pull_request.closed", EVENT)).toBe(false);
    expect(matchesPattern("acme-shop:github:gh:acme/shop:pull:42:pull_request.opened", EVENT)).toBe(
      true,
    );
    expect(matchesPattern(["gh:push", "acme-shop:github:**"], EVENT)).toBe(true);
    expect(matchesPattern(["gh:push"], EVENT)).toBe(false);
  });

  it("filter with the same patterns, short or full; no filters pass everything", () => {
    expect(matchesFilters([], EVENT)).toBe(true);
    expect(matchesFilters(["gh:pull_request.*"], EVENT)).toBe(true);
    expect(matchesFilters(["*:github:*:acme/shop:pull:42:**"], EVENT)).toBe(true);
    expect(matchesFilters(["gh:push", "*:linear:**"], EVENT)).toBe(false);
  });
});

describe("eventAddress", () => {
  it("joins project, adapter, source, target and event", () => {
    const address = eventAddress({
      project: "app",
      adapter: "github",
      source: "gh",
      target: "octo/repo:pull:12",
      event: "pull_request",
    });
    expect(address).toBe("app:github:gh:octo/repo:pull:12:pull_request");
  });
});

describe("BriefkastenEvent", () => {
  it("accepts the envelope and refuses an empty target", () => {
    const event = {
      id: "e1",
      tenant: "default",
      project: "app",
      adapter: "github",
      source: "gh",
      target: "t",
      event: "push",
      at: "2024-01-01T00:00:00Z",
      body: {},
    };
    expect(BriefkastenEvent.safeParse(event).success).toBe(true);
    expect(BriefkastenEvent.safeParse({ ...event, target: "" }).success).toBe(false);
  });
});
