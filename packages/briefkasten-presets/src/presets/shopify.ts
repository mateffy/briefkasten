import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Shopify (https://shopify.dev/docs/apps/build/webhooks/subscribe/https): `X-Shopify-Hmac-SHA256`,
 * the **base64** HMAC-SHA256 of the raw body with the app's client secret. The event is
 * `X-Shopify-Topic` (`orders/create`), the target the shop's domain; `X-Shopify-Webhook-Id` names
 * the delivery.
 */
export const shopify = presetAdapter(
  definePreset({
    id: "shopify",
    name: "Shopify",
    category: "payments",
    description: "Orders, products and app events from a Shopify store.",
    verification:
      "Shopify signs each delivery with HMAC-SHA256 of the body, base64 (`X-Shopify-Hmac-SHA256`), keyed with the app's client secret.",
    docs: "https://shopify.dev/docs/apps/build/webhooks/subscribe/https",
    setup: [
      "Subscribe the app to topics with the hook URL as the address (shopify.app.toml or the Admin API)",
      "Paste the app's client secret here",
    ],
    secret: { origin: "provider", format: "token", label: "Client secret" },
    inputs: {},
    spec: {
      verify: {
        scheme: "hmac",
        encoding: "base64",
        signature: { from: { header: "x-shopify-hmac-sha256" } },
      },
      event: { template: "{header:x-shopify-topic}" },
      target: { template: "{header:x-shopify-shop-domain}" },
      dedupe: { id: "{header:x-shopify-webhook-id}" },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "orders/create",
      "orders/paid",
      "orders/cancelled",
      "products/update",
      "app/uninstalled",
    ]),
    targetDescription: "a shop's domain, e.g. acme.myshopify.com",
    fixtures: [
      {
        event: "orders/create",
        title: "An order was placed",
        headers: {
          "x-shopify-topic": "orders/create",
          "x-shopify-shop-domain": "acme.myshopify.com",
          "x-shopify-webhook-id": "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043",
        },
        payload: {
          id: 4_200_000_001,
          email: "ada@example.com",
          total_price: "42.00",
          currency: "EUR",
        },
        expect: {
          event: "orders/create",
          target: "acme.myshopify.com",
          dedupe: "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043",
        },
      },
    ],
  }),
);
