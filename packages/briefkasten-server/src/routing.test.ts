import type { BriefkastenEvent } from "briefkasten";
import { describe, expect, it } from "vitest";
import { tenant, tokenFor } from "./test-kit";
import { routedTo, subscribersOf } from "./routing";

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
  it("sends every event to every subscriber of a project without routes", async () => {
    const plain = tenant("t", {
      projects: { web: { sources: {}, routes: [] } },
      tokens: { a: await tokenFor("a", "subscribe"), m: await tokenFor("m", "manage") },
    });
    expect(subscribersOf(plain, EVENT)).toEqual(["a"]);
    expect(routedTo(tenant("t"), EVENT, "a")).toBe(true);
  });

  it("follows a project's routes by source, event and target", async () => {
    const routed = tenant("t", {
      projects: {
        web: {
          sources: {},
          routes: [
            { match: { source: "gh", event: "pull_*", target: "acme/**" }, to: ["ci"] },
            { match: { event: "push" }, to: ["laptop"] },
          ],
        },
      },
      tokens: { ci: await tokenFor("c", "subscribe"), laptop: await tokenFor("l", "subscribe") },
    });
    expect(subscribersOf(routed, EVENT)).toEqual(["ci"]);
    expect(routedTo(routed, { ...EVENT, source: "other" }, "ci")).toBe(false);
    expect(routedTo(routed, { ...EVENT, event: "push" }, "laptop")).toBe(true);
  });
});
