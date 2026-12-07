import { definePreset, eventTable, presetAdapter } from "briefkasten";
import { standardWebhooksId, standardWebhooksVerify } from "../schemes";

/**
 * Resend (https://resend.com/docs/dashboard/webhooks/verify-webhooks-requests): sent by Svix
 * (`svix-id`, `svix-timestamp`, `svix-signature`), signed as Standard Webhooks with the webhook's
 * `whsec_` signing secret. The event is the payload's `type` (`email.delivered`), the target the
 * email.
 */
export const resend = presetAdapter(
  definePreset({
    id: "resend",
    name: "Resend",
    category: "email",
    description: "Email delivery events from Resend: sent, delivered, bounced, opened.",
    verification:
      "Resend sends through Svix: Standard Webhooks signatures (`svix-signature`), keyed with the webhook's signing secret; the timestamp must be within five minutes.",
    docs: "https://resend.com/docs/dashboard/webhooks/verify-webhooks-requests",
    setup: [
      "Dashboard → Webhooks → Add Webhook, the hook URL as its endpoint, and the events",
      "Paste the webhook's signing secret (whsec_…) here",
    ],
    secret: { origin: "provider", format: "whsec", label: "Signing secret" },
    inputs: {},
    spec: {
      verify: standardWebhooksVerify("svix"),
      event: { template: "{json:type}" },
      target: { template: "{json:data.email_id|data.id}" },
      dedupe: { id: standardWebhooksId("svix") },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "email.sent",
      "email.delivered",
      "email.bounced",
      "email.complained",
      "email.opened",
      "email.clicked",
      "email.received",
    ]),
    targetDescription: "a Resend email id",
    fixtures: [
      {
        event: "email.delivered",
        title: "An email was delivered",
        payload: {
          type: "email.delivered",
          created_at: "2026-12-06T12:00:00.000Z",
          data: {
            email_id: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c",
            from: "Acme <shop@example.com>",
            to: ["ada@example.com"],
            subject: "Your order",
          },
        },
        expect: {
          event: "email.delivered",
          target: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c",
          dedupe: "dlv_test",
        },
      },
    ],
  }),
);
