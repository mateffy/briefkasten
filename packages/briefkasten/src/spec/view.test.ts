import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Adapter } from "../adapter";
import { definePreset, eventTable, presetAdapter } from "./preset";
import { adapterView } from "./view";

const preset = definePreset({
  id: "acme",
  name: "Acme",
  category: "payments",
  description: "Orders from an Acme shop.",
  verification: "An HMAC-SHA256 of the body in x-sig.",
  docs: "https://docs.example/webhooks",
  setup: ["Paste the hook URL"],
  secret: { origin: "provider", format: "token", label: "Signing secret" },
  inputs: {
    account: {
      label: "Account",
      kind: "text",
      required: true,
      maxLength: 20,
      pattern: "[a-z_0-9]+",
    },
    token: { label: "Token", kind: "secret", required: true, minLength: 16, advanced: true },
    region: {
      label: "Region",
      kind: "select",
      required: false,
      default: "eu",
      choices: [
        { value: "eu", label: "Europe" },
        { value: "us", label: "United States" },
      ],
    },
    port: { label: "Port", kind: "number", required: false, min: 1, max: 65_535 },
    tls: { label: "TLS", kind: "boolean", required: true, when: { key: "region", equals: "eu" } },
    plain: { label: "Plain number", kind: "number", required: false },
  },
  spec: {
    verify: { scheme: "hmac", signature: { from: { header: "x-sig" } } },
    event: { template: "{json:type}" },
  },
  events: eventTable(["order.created"]),
  fixtures: [
    {
      event: "order.created",
      title: "An order",
      payload: { type: "order.created" },
      expect: { event: "order.created", target: "acct:1" },
    },
  ],
});

describe("an adapter's view", () => {
  it("of a preset has its docs, setup, secret, inputs, events and samples", () => {
    expect(adapterView(presetAdapter(preset))).toEqual({
      id: "acme",
      name: "Acme",
      category: "payments",
      docs: "https://docs.example/webhooks",
      secret: { origin: "provider", format: "token", label: "Signing secret" },
      inputs: expect.objectContaining({ type: "object", required: ["account", "token"] }),
      form: {
        description: "Orders from an Acme shop.",
        verification: "An HMAC-SHA256 of the body in x-sig.",
        secret: "provider",
        options: [
          {
            key: "account",
            label: "Account",
            kind: "text",
            required: true,
            advanced: false,
            maxLength: 20,
            pattern: "[a-z_0-9]+",
          },
          {
            key: "token",
            label: "Token",
            kind: "secret",
            required: true,
            minLength: 16,
            advanced: true,
          },
          {
            key: "region",
            label: "Region",
            kind: "select",
            required: false,
            advanced: false,
            default: "eu",
            choices: [
              { value: "eu", label: "Europe" },
              { value: "us", label: "United States" },
            ],
          },
          {
            key: "port",
            label: "Port",
            kind: "number",
            required: false,
            advanced: false,
            min: 1,
            max: 65_535,
          },
          {
            key: "tls",
            label: "TLS",
            kind: "boolean",
            required: true,
            advanced: false,
            when: { key: "region", equals: "eu" },
          },
          { key: "plain", label: "Plain number", kind: "number", required: false, advanced: false },
        ],
        setup: ["Paste the hook URL"],
      },
      events: ["order.created"],
      samples: [
        { event: "order.created", title: "An order", emits: "order.created", target: "acct:1" },
      ],
      custom: false,
    });
    const custom = adapterView(presetAdapter({ ...preset, custom: true }));
    expect(custom.custom).toBe(true);
    expect(custom.spec).toMatchObject({ type: "object" });
    const instance = presetAdapter(preset).create(
      { account: "acct_1", token: "t".repeat(16), port: 8080, tls: true },
      { tenant: "t", project: "p", source: "acme", secrets: ["s"] },
    );
    expect(typeof instance.handleWebhook).toBe("function");
    const schema = presetAdapter(preset).optionsSchema;
    expect(schema.safeParse({ account: "acct_1", token: "t".repeat(16) }).success).toBe(true);
    expect(schema.safeParse({ account: "Bad!", token: "t".repeat(16) }).success).toBe(false);
    expect(schema.safeParse({ account: "acct_1", token: "short" }).success).toBe(false);
    expect(
      schema.safeParse({ account: "acct_1", token: "t".repeat(16), region: "mars" }).success,
    ).toBe(false);
    expect(schema.safeParse({ account: "acct_1", token: "t".repeat(16), port: 0 }).success).toBe(
      false,
    );
    expect(schema.safeParse({ account: "acct_1", token: "t".repeat(16), tls: "yes" }).success).toBe(
      false,
    );
  });

  it("of another adapter says what it can of itself", () => {
    const plain: Adapter<unknown> = {
      id: "plain",
      optionsSchema: z.custom<unknown>(() => true),
      events: { ping: z.object({}) },
      samples: [{ event: "ping", title: "A ping", delivery: () => ({ headers: {}, body: "{}" }) }],
      create: () => ({
        handleWebhook: () => Promise.resolve({ response: new Response(), events: [] }),
      }),
    };
    expect(adapterView(plain)).toEqual({
      id: "plain",
      name: "plain",
      category: "generic",
      docs: "",
      secret: { origin: "generated", format: "whsec", label: "Secret" },
      inputs: {},
      form: { description: "", verification: "", secret: "either", options: [], setup: [] },
      events: ["ping"],
      samples: [{ event: "ping", title: "A ping" }],
      custom: false,
    });
    const { samples: _samples, ...bare } = plain;
    expect(adapterView(bare).samples).toEqual([]);
  });
});
