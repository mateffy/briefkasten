import { describe, expect, it } from "vitest";
import { z } from "zod";
import { send } from "../send";
import { encode, hmac } from "./codec";
import {
  definePreset,
  eventTable,
  fixtureBuilders,
  inputsSchema,
  presetAdapter,
  presetBuilder,
  type Preset,
} from "./preset";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");

async function hmacHex(secret: string, body: string): Promise<string> {
  return encode(
    await hmac("sha256", new TextEncoder().encode(secret), new TextEncoder().encode(body)),
    "hex",
  );
}

const acme = definePreset({
  id: "acme",
  name: "Acme",
  category: "generic",
  description: "Orders from an Acme shop.",
  verification: "An HMAC-SHA256 of the body in x-acme-signature.",
  docs: "https://docs.example/webhooks",
  setup: ["Paste the hook URL", "Paste the signing secret"],
  secret: { origin: "provider", format: "token", label: "Signing secret" },
  inputs: {
    account: { label: "Account", kind: "text", required: true, help: "The account id" },
    region: { label: "Region", kind: "text", required: false, advanced: true },
  },
  spec: {
    verify: {
      scheme: "hmac",
      signature: {
        from: { header: "x-acme-signature" },
        format: { kind: "plain", prefix: "sha256=" },
      },
    },
    event: { template: "{json:type}" },
    target: { template: "{input:account}:{json:id}" },
    dedupe: { id: "{header:x-acme-delivery}" },
  },
  events: eventTable(["order.created"]),
  targetDescription: "an order: <account>:<order id>",
  fixtures: [
    {
      event: "order.created",
      title: "An order was placed",
      headers: { "x-acme-delivery": "dlv_fixture" },
      payload: { type: "order.created", id: "ord_1" },
      expect: { event: "order.created", target: "acct_1:ord_1", dedupe: "dlv_fixture" },
    },
  ],
});

describe("a preset's adapter", () => {
  const adapter = presetAdapter(acme);

  it("is an ordinary adapter: id, name, events, samples, secret and options", () => {
    expect(adapter.id).toBe("acme");
    expect(adapter.name).toBe("Acme");
    expect(adapter.preset).toBe(acme);
    expect(Object.keys(adapter.events)).toEqual(["order.created"]);
    expect(adapter.secret).toEqual(acme.secret);
    expect(adapter.targetDescription).toBe("an order: <account>:<order id>");
    expect(adapter.arbitraryEvents).toBeUndefined();
    expect(adapter.samples?.map((each) => [each.event, each.title])).toEqual([
      ["order.created", "An order was placed"],
    ]);
    expect(adapter.optionsSchema.safeParse({ account: "acct_1" }).success).toBe(true);
    expect(adapter.optionsSchema.safeParse({}).success).toBe(false);
    expect(adapter.optionsSchema.safeParse({ account: "a", overrides: "x" }).success).toBe(false);
    expect(inputsSchema(acme).safeParse({ account: "a", region: "eu" }).success).toBe(true);
  });

  it("verifies its fixtures signed with the secret, and the person's overrides change its spec", async () => {
    const sample = adapter.samples?.[0];
    if (sample === undefined) {
      throw new Error("a sample");
    }
    const delivery = await sample.delivery({ secret: "acme-secret", now: NOW, id: "dlv_x" });
    const request = (): Request =>
      new Request("https://hooks.example/x", {
        method: "POST",
        headers: delivery.headers,
        body: delivery.body,
      });
    const instance = adapter.create(
      { account: "acct_1" },
      { tenant: "t", project: "p", source: "acme", secrets: ["acme-secret"] },
    );
    const result = await instance.handleWebhook(request(), { rest: "" });
    expect(result.events).toEqual([
      {
        event: "order.created",
        target: "acct_1:ord_1",
        body: { type: "order.created", id: "ord_1" },
        dedupe: { id: "dlv_fixture", ttlSeconds: 86_400 },
      },
    ]);
    expect(instance.actions).toBeUndefined();
    expect(instance.start).toBeUndefined();
    const renamed = adapter.create(
      { account: "acct_1", overrides: { event: { template: "acme.{json:type}" } } },
      { tenant: "t", project: "p", source: "acme", secrets: ["acme-secret"] },
    );
    expect((await renamed.handleWebhook(request(), { rest: "" })).events[0]?.event).toBe(
      "acme.order.created",
    );
  });

  it("takes a provider's code: options, actions, start and refine", async () => {
    const started: string[] = [];
    const coded = presetAdapter(acme, {
      options: z.object({ flag: z.boolean().optional() }),
      actions: (options) => ({
        echo: { inputSchema: z.object({}), run: () => Promise.resolve(options["flag"]) },
      }),
      start: (_options, context) => (start) => {
        started.push(`${context.source}@${start.source}`);
        return Promise.resolve();
      },
      refine: () => (event) => [{ ...event, target: "refined" }],
      deliveries: {},
      samples: [],
    });
    expect(coded.optionsSchema.safeParse({ account: "a", flag: "no" }).success).toBe(false);
    expect(coded.optionsSchema.safeParse({ account: "a", flag: true }).success).toBe(true);
    expect(coded.samples).toEqual([]);
    const instance = coded.create(
      { account: "a", flag: true },
      { tenant: "t", project: "p", source: "acme", secrets: ["s"] },
    );
    expect(await instance.actions?.["echo"]?.run({ target: "x", args: {} })).toBe(true);
    await instance.start?.({ source: "acme" });
    expect(started).toEqual(["acme@acme"]);
    expect(typeof fixtureBuilders(acme)["order.created"]).toBe("function");
  });

  it("titles a builder of the code's own by its event, and keeps a preset's checks and the gateway's clock", async () => {
    const checked = presetAdapter(
      { ...acme, checks: { delivery: z.object({ type: z.literal("order.created") }) } },
      { deliveries: { "order.refunded": fixtureBuilders(acme)["order.created"] ?? {} } },
    );
    expect(checked.samples?.map((each) => each.title)).toEqual(["order.refunded"]);
    const instance = checked.create(
      { account: "acct_1" },
      { tenant: "t", project: "p", source: "acme", secrets: ["s"], now: () => NOW },
    );
    const body = JSON.stringify({ type: "other" });
    const result = await instance.handleWebhook(
      new Request("https://hooks.example/x", {
        method: "POST",
        headers: { "x-acme-signature": `sha256=${await hmacHex("s", body)}` },
        body,
      }),
      { rest: "" },
    );
    expect(result.response.status).toBe(400);
  });

  it("marks the generic adapter's events as open", () => {
    const custom: Preset = { ...acme, id: "custom", custom: true, fixtures: [] };
    expect(presetAdapter(custom).arbitraryEvents).toBe(true);
  });
});

describe("a preset's builders", () => {
  it("send its fixtures signed, and refuse to sign a provider's private-key scheme", async () => {
    const adapter = presetAdapter(acme);
    const builder = presetBuilder(adapter, adapter.deliveries);
    const binding = builder({ account: "acct_1", secrets: ["acme-secret"] });
    expect(binding.id).toBe("acme");
    expect(binding.options).toEqual({ account: "acct_1" });
    expect(binding.secrets).toEqual([{ value: "acme-secret", expiresAt: null }]);
    const build = builder.events["order.created"];
    if (typeof build !== "function") {
      throw new Error("a builder");
    }
    const delivery = build();
    expect(delivery.event).toBe("order.created");
    const seen: Request[] = [];
    const result = await send({
      url: "https://hooks.example/x",
      secret: "acme-secret",
      delivery,
      fetch: (request) => {
        seen.push(request);
        return Promise.resolve(new Response("ok"));
      },
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    expect(seen[0]?.headers.get("x-acme-signature")).toMatch(/^sha256=[0-9a-f]{64}$/);
    const unsigned: Preset = {
      ...acme,
      spec: {
        verify: {
          scheme: "ed25519",
          publicKey: "{input:k}",
          signature: { from: { header: "x" } },
          signed: "{body}",
        },
      },
    };
    expect(fixtureBuilders(unsigned)).toEqual({});
    expect(presetAdapter(unsigned).samples).toEqual([]);
  });

  it("let an invalid spec's error through", () => {
    const invalid: Preset = {
      ...acme,
      spec: { verify: { scheme: "hmac", signature: { from: { header: "" } } } },
    };
    expect(() => fixtureBuilders(invalid)).toThrow();
  });
});
