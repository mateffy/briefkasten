import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Standard Webhooks (https://www.standardwebhooks.com, the spec at
 * https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md), for
 * any provider that sends them (Svix and every provider it sends for, OpenAI, Render, PostHog, …):
 * `webhook-*` or Svix's `svix-*` headers; `v1` (HMAC-SHA256 over `<id>.<timestamp>.<raw body>`,
 * keyed with a `whsec_` secret, several during a rotation) or, with the provider's `whpk_` public
 * key and endpoint id, `v2a` (Ed25519); five minutes either way; a `webhook-id` published once; a
 * `webhook-challenge` (endpoint verification) answered. The event is the payload's `type`, the
 * target `data.id`. The vectors are the spec's own.
 */
export const standardWebhooks = presetAdapter(
  definePreset({
    id: "standard-webhooks",
    name: "Standard Webhooks / Svix",
    category: "generic",
    description: "Any provider that signs the Standard Webhooks or Svix way.",
    verification:
      "Standard Webhooks signatures (`webhook-signature` or `svix-signature`): `v1`, HMAC-SHA256 of `<id>.<timestamp>.<body>` keyed with the `whsec_` secret, or `v2a`, Ed25519 with the provider's `whpk_` public key; the timestamp must be within five minutes, and a `webhook-id` is published once.",
    docs: "https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md",
    setup: [
      "Add the hook URL as the provider's webhook endpoint",
      "Paste the provider's signing secret (whsec_…) here, or give the provider this source's",
      "If the provider signs with a key pair instead, paste its public key (whpk_…) and the endpoint id it gave",
    ],
    secret: { origin: "generated", format: "whsec", label: "Signing secret" },
    inputs: {
      publicKey: {
        label: "Public key",
        kind: "text",
        required: false,
        advanced: true,
        help: "The provider's public key(s), whpk_…, space-separated during a rotation: for v2a signatures",
        pattern: "whpk_[A-Za-z0-9+/=]{44}( whpk_[A-Za-z0-9+/=]{44})*",
      },
      endpointId: {
        label: "Endpoint id",
        kind: "text",
        required: false,
        advanced: true,
        help: "The endpoint id the provider gave with its public key",
        pattern: "[^.]+",
      },
    },
    spec: {
      verify: {
        scheme: "standard-webhooks",
        headers: "either",
        publicKeys: "{input:publicKey}",
        endpointId: "{input:endpointId}",
      },
      event: { template: "{json:type}", default: "webhook" },
      target: { template: "{json:data.id}" },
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
        title: "the spec's example, Svix's headers",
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
        title: "the spec's example, a rotation's two signatures in the spec's headers",
        secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
        headers: {
          "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
          "webhook-timestamp": "1614265330",
          "webhook-signature":
            "v1,Ceo5qEr07ixe2NLpvHk3FH9bwy/WavXrAFQ/9tdO6mc= v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
        },
        body: '{"test": 2432232314}',
        now: 1_614_265_330_000,
        valid: true,
      },
      {
        title: "the spec's example, its body changed",
        secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
        headers: {
          "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
          "webhook-timestamp": "1614265330",
          "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
        },
        body: '{"test": 2432232315}',
        now: 1_614_265_330_000,
        valid: false,
      },
    ],
  }),
);
