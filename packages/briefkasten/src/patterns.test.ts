import { describe, expect, expectTypeOf, it } from "vitest";
import type { BriefkastenEvent } from "./events";
import { addressPattern, matchesPattern, type BodyOf, type TablesOf } from "./patterns";
import { acme, acmeEvents } from "./test/sdk";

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

  it("type a known source's events by their name, with or without the action", () => {
    const tables = { shop: acmeEvents } as const;
    type Tables = typeof tables;
    expectTypeOf<BodyOf<Tables, "shop:order.created">["order"]["id"]>().toEqualTypeOf<number>();
    expectTypeOf<BodyOf<Tables, "shop:order.*">["action"]>().toEqualTypeOf<string>();
    expectTypeOf<BodyOf<Tables, "shop:ping">["zen"]>().toEqualTypeOf<string>();
    expectTypeOf<BodyOf<Tables, "shop:*">>().toEqualTypeOf<
      BodyOf<Tables, "shop:order"> | BodyOf<Tables, "shop:ping">
    >();
    expectTypeOf<BodyOf<Tables, "shop:refund.done">>().toEqualTypeOf<
      BodyOf<Tables, "shop:order"> | BodyOf<Tables, "shop:ping">
    >();
    expectTypeOf<BodyOf<Tables, "other:push">>().toEqualTypeOf<Readonly<Record<string, unknown>>>();
    expectTypeOf<BodyOf<Tables, "p:acme:shop:**:ping">>().toEqualTypeOf<
      Readonly<Record<string, unknown>>
    >();
    expectTypeOf<BodyOf<Tables, "anything">>().toEqualTypeOf<Readonly<Record<string, unknown>>>();
    expectTypeOf<BodyOf<Tables, readonly ["shop:ping"]>["zen"]>().toEqualTypeOf<string>();
    const sources = { shop: acme({ secret: "s" }) };
    expectTypeOf<TablesOf<typeof sources>>().toEqualTypeOf<{
      readonly shop: typeof acmeEvents;
    }>();
  });
});
