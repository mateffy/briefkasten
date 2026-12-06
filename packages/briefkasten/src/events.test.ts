import { describe, expect, it } from "vitest";
import { BriefkastenEvent, eventAddress } from "./events";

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
