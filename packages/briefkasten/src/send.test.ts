import { describe, expect, it } from "vitest";
import { briefkasten } from "./embedded";
import { acme, acmeDeliveries } from "./test/sdk";
import {
  builtSample,
  flattenBuilders,
  randomFields,
  send,
  setPath,
  withValues,
  type WebhookDelivery,
} from "./send";

describe("send", () => {
  it("posts a delivery signed with the secret, which an embedded instance verifies and hands out", async () => {
    const hooks = briefkasten({ sources: { shop: acme({ secrets: ["whsec_shop"] }) } });
    const seen: string[] = [];
    hooks.on("shop:order.created", (event) => {
      seen.push(`${event.body.order.customer} #${event.body.order.id}`);
    });
    const result = await send({
      url: "https://app.example/webhooks/shop",
      secret: "whsec_shop",
      delivery: acmeDeliveries.order.created({ number: 42, author: "grace" }),
      fetch: hooks.fetch,
      now: () => 0,
    });
    await hooks.idle();
    expect(result).toMatchObject({ status: 202, ok: true });
    expect(result.id).toMatch(/^[\da-f]{32}$/);
    expect(seen).toEqual(["grace #42"]);

    const refused = await send({
      url: "https://app.example/webhooks/shop",
      secret: "wrong",
      delivery: acmeDeliveries.ping(),
      fetch: hooks.fetch,
    });
    expect(refused).toMatchObject({ status: 401, ok: false });
    expect(refused.body).toContain("unauthorized");
  });

  it("posts with the platform's fetch by default", async () => {
    const original = globalThis.fetch;
    const seen: Request[] = [];
    globalThis.fetch = (input) => {
      if (input instanceof Request) {
        seen.push(input);
      }
      return Promise.resolve(new Response("ok"));
    };
    try {
      const result = await send({
        url: "https://hooks.example/h",
        secret: "s",
        delivery: acmeDeliveries.ping(),
      });
      expect(result).toMatchObject({ status: 200, body: "ok" });
    } finally {
      globalThis.fetch = original;
    }
    expect(seen[0]?.headers.get("x-acme-event")).toBe("ping");
  });
});

describe("payload values", () => {
  it("sets a value at a dot path, making what is missing, and leaves the original alone", () => {
    const payload = { order: { id: 1 }, note: "x" };
    expect(setPath(payload, "order.total", 5)).toEqual({ order: { id: 1, total: 5 }, note: "x" });
    expect(setPath(payload, "meta.tags", ["a"])).toEqual({ ...payload, meta: { tags: ["a"] } });
    expect(payload).toEqual({ order: { id: 1 }, note: "x" });
    const delivery = withValues(acmeDeliveries.order.created(), {
      "order.customer": "linus",
      action: "paid",
    });
    expect(delivery.payload).toMatchObject({ action: "paid", order: { customer: "linus" } });
    expect(delivery.event).toBe("order.created");
  });
});

describe("randomFields", () => {
  it("draws repositories (the given ones when there are any), numbers, titles and authors", () => {
    let draw = 0;
    const random = (): number => {
      draw += 1;
      return (draw * 0.37) % 1;
    };
    const fields = randomFields(random, ["acme/only"]);
    expect(fields.repo).toBe("acme/only");
    expect(fields.number).toBeGreaterThanOrEqual(1);
    expect(fields.number).toBeLessThanOrEqual(999);
    expect(fields.title).toMatch(/^\w[\w ]+ [\w ]+$/);
    expect(typeof fields.author).toBe("string");
    expect(randomFields(() => 0, []).repo).toBe("acme/shop");
    expect(randomFields(() => 0.999).repo).toBe("example/docs");
    expect(() => randomFields(() => Number.NaN)).toThrow("nothing to pick from");
  });
});

/** A builder of an empty delivery. */
const build = (): WebhookDelivery => ({
  adapter: "acme",
  event: "x",
  payload: {},
  sign: () => Promise.resolve({ headers: {}, body: "" }),
});

describe("flattenBuilders", () => {
  it("names nested camelCase builders in snake case, and any other name as it is", () => {
    expect([
      ...flattenBuilders({
        pullRequest: { opened: build },
        "orders/create": build,
        public: { "orders.INSERT": build },
      }).keys(),
    ]).toEqual(["pull_request.opened", "orders/create", "public.orders.INSERT"]);
  });
});

describe("builtSample", () => {
  it("is a builder's delivery, signed for source test", async () => {
    const sample = builtSample("ping", "A ping", acmeDeliveries.ping);
    const delivery = await sample.delivery({ secret: "s", now: 0, id: "i" });
    expect(sample).toMatchObject({ event: "ping", title: "A ping" });
    expect(delivery.headers["x-acme-delivery"]).toBe("i");
    expect(JSON.parse(delivery.body)).toEqual({ zen: "Keep it logically awesome." });
  });
});
