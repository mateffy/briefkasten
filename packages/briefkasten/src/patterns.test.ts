import { describe, expectTypeOf, it } from "vitest";
import type { BodyOf, TablesOf } from "./patterns";
import { acme, acmeEvents } from "./test/sdk";

describe("patterns", () => {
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
    const sources = { shop: acme({ secrets: ["s"] }) };
    expectTypeOf<TablesOf<typeof sources>>().toEqualTypeOf<{
      readonly shop: typeof acmeEvents;
    }>();
  });
});
