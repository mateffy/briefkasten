import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Stripe (https://docs.stripe.com/webhooks#verify-manually): `Stripe-Signature: t=…,v1=…[,v1=…]`,
 * HMAC-SHA256 of `<t>.<raw body>` with the endpoint's signing secret as it is (`whsec_…`, not
 * decoded), hex; only `v1` counts, several during a secret's roll; five minutes either way. The
 * event is the payload's `type`, the target its customer (else its object), the delivery its id.
 */
export const stripe = presetAdapter(
  definePreset({
    id: "stripe",
    name: "Stripe",
    category: "payments",
    description: "Payments, invoices and subscriptions from a Stripe account.",
    verification:
      "Stripe signs each delivery with HMAC-SHA256 of `<t>.<body>` (`Stripe-Signature: t=…,v1=…`), keyed with the endpoint's signing secret; `t` must be within five minutes.",
    docs: "https://docs.stripe.com/webhooks#verify-manually",
    setup: [
      "Developers → Webhooks → Add endpoint, the hook URL as its endpoint URL, and the events",
      "Reveal the endpoint's signing secret (whsec_…) and paste it here",
    ],
    secret: { origin: "provider", format: "token", label: "Signing secret" },
    inputs: {},
    spec: {
      verify: {
        scheme: "hmac",
        signature: {
          from: { header: "stripe-signature" },
          format: { kind: "pairs", signatureKey: "v1" },
        },
        signed: "{pair:t}.{body}",
        timestamp: { from: { template: "{pair:t}" } },
      },
      event: { template: "{json:type}" },
      target: { template: "{json:data.object.customer|data.object.id}" },
      dedupe: { id: "{json:id}" },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "checkout.session.completed",
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "invoice.paid",
      "invoice.payment_failed",
      "payment_intent.succeeded",
    ]),
    targetDescription: "a Stripe customer id, else the object's id",
    fixtures: [
      {
        event: "invoice.paid",
        title: "An invoice was paid",
        payload: {
          id: "evt_1AcmeInvoicePaid",
          object: "event",
          type: "invoice.paid",
          created: 1_796_558_400,
          livemode: false,
          data: {
            object: { id: "in_1Acme", object: "invoice", customer: "cus_Acme", amount_paid: 4200 },
          },
        },
        expect: { event: "invoice.paid", target: "cus_Acme", dedupe: "evt_1AcmeInvoicePaid" },
      },
    ],
  }),
);
