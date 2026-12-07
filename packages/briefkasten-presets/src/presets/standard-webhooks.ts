import { definePreset, eventTable, presetAdapter } from "briefkasten";
import { standardWebhooksId, standardWebhooksVerify } from "../schemes";

/**
 * Standard Webhooks and Svix (https://www.standardwebhooks.com, the spec at
 * https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md), for
 * any provider that sends them: `webhook-*` or `svix-*` headers, HMAC-SHA256 over
 * `<id>.<timestamp>.<raw body>` keyed with the base64 after `whsec_`, a list of `v1,<base64>`;
 * five minutes either way. The event is the payload's `type`, the target `data.id`. The vector is
 * Svix's published example.
 */
export const standardWebhooks = presetAdapter(
  definePreset({
    id: "standard-webhooks",
    name: "Standard Webhooks / Svix",
    category: "generic",
    description: "Any provider that signs the Standard Webhooks or Svix way.",
    verification:
      "Standard Webhooks signatures (`webhook-signature` or `svix-signature`), HMAC-SHA256 of `<id>.<timestamp>.<body>`, keyed with the `whsec_` secret; the timestamp must be within five minutes.",
    docs: "https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md",
    setup: [
      "Add the hook URL as the provider's webhook endpoint",
      "Paste the provider's signing secret (whsec_…) here, or give the provider this source's",
    ],
    secret: { origin: "generated", format: "whsec", label: "Signing secret" },
    inputs: {},
    spec: {
      verify: standardWebhooksVerify("either"),
      event: { template: "{json:type}", default: "webhook" },
      target: { template: "{json:data.id}" },
      dedupe: { id: standardWebhooksId("either") },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([]),
    targetDescription: "the payload's data.id",
    fixtures: [
      {
        event: "invoice.paid",
        title: "A delivery in the Standard Webhooks format",
        payload: {
          type: "invoice.paid",
          timestamp: "2026-12-06T12:00:00Z",
          data: { id: "inv_acme1" },
        },
        expect: { event: "invoice.paid", target: "inv_acme1", dedupe: "dlv_test" },
      },
    ],
    vectors: [
      {
        title: "Svix's published example",
        secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
        headers: {
          "svix-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
          "svix-timestamp": "1614265330",
          "svix-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
        },
        body: '{"test": 2432232314}',
        now: 1_614_265_330_000,
        valid: true,
      },
      {
        title: "Svix's published example, its body changed",
        secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
        headers: {
          "svix-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
          "svix-timestamp": "1614265330",
          "svix-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
        },
        body: '{"test": 2432232315}',
        now: 1_614_265_330_000,
        valid: false,
      },
    ],
  }),
);
