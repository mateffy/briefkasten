import type { AdapterView } from "briefkasten";
import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { adaptersCommand } from "./adapters-command";
import { harness, json, on } from "./test-kit";

const STRIPE: AdapterView = {
  id: "stripe",
  name: "Stripe",
  category: "payments",
  docs: "https://docs.stripe.com/webhooks#verify-manually",
  secret: { origin: "provider", format: "token", label: "Signing secret" },
  form: {
    description: "Payments.",
    verification: "Stripe-Signature.",
    secret: "provider",
    options: [],
    setup: ["Add an endpoint", "Paste its signing secret"],
  },
  inputs: { type: "object", properties: {} },
  events: ["invoice.paid"],
  samples: [
    {
      event: "invoice.paid",
      title: "An invoice was paid",
      emits: "invoice.paid",
      target: "cus_Acme",
    },
  ],
  custom: false,
};

const DISCORD: AdapterView = {
  ...STRIPE,
  id: "discord",
  name: "Discord interactions",
  category: "chat",
  docs: "",
  secret: { origin: "none", format: "token", label: "None" },
  form: {
    description: "Interactions.",
    verification: "Ed25519.",
    secret: "none",
    options: [],
    setup: [],
  },
  inputs: { type: "object", properties: { publicKey: { type: "string" } } },
  events: [],
  samples: [{ event: "ping", title: "A ping" }],
};

const GENERIC: AdapterView = {
  ...STRIPE,
  id: "generic",
  name: "Generic webhook",
  category: "generic",
  secret: { origin: "generated", format: "whsec", label: "Secret" },
  custom: true,
};

async function run(rawArgs: string[]) {
  const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
  h.routes.push(
    on("GET", "/api/v1/adapters", () => json({ adapters: [STRIPE, DISCORD, GENERIC] })),
  );
  await runCommand(adaptersCommand(h.deps), { rawArgs });
  return h;
}

describe("adapters", () => {
  it("lists every adapter, one line each", async () => {
    const h = await run([]);
    expect(h.io.out).toEqual([
      "stripe   Stripe                payments",
      "discord  Discord interactions  chat",
      "generic  Generic webhook       generic",
    ]);
  });

  it("shows one adapter's setup: docs, secret, inputs, events, steps and samples", async () => {
    expect((await run(["stripe"])).io.out).toEqual([
      "stripe (Stripe, payments): Payments.",
      "  docs:    https://docs.stripe.com/webhooks#verify-manually",
      "  secret:  Signing secret, made by the provider: paste it here (source add --secret)",
      "  events:  invoice.paid",
      "  1. Add an endpoint",
      "  2. Paste its signing secret",
      "  invoice.paid  cus_Acme  An invoice was paid",
    ]);
    expect((await run(["discord"])).io.out).toEqual([
      "discord (Discord interactions, chat): Interactions.",
      "  secret:  None, none: the provider signs with its private key",
      "  inputs:  publicKey (source add --option <name>=<value>)",
      "  ping    A ping",
    ]);
    expect((await run(["generic"])).io.out[2]).toBe(
      "  secret:  Secret, made here: copy it into the provider",
    );
  });

  it("prints JSON, and names the adapters there are when one is unknown", async () => {
    expect(JSON.parse((await run(["stripe", "--json"])).io.out[0] ?? "")).toEqual(STRIPE);
    expect(JSON.parse((await run(["--json"])).io.out[0] ?? "")).toEqual({
      adapters: [STRIPE, DISCORD, GENERIC],
    });
    const unknown = await run(["gitlab"]);
    expect(unknown.io.err).toEqual([
      "error: the target has no adapter gitlab (it has: stripe, discord, generic)",
    ]);
  });
});
