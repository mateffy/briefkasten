import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Cloudflare Notifications (https://developers.cloudflare.com/notifications/get-started/configure-webhooks/):
 * no signature; the webhook's secret is sent as it is in `cf-webhook-auth`, and a request without
 * it, or with another, is refused. We make the secret. The event is the alert type
 * (`http_alert_origin_error`), the target the account.
 */
export const cloudflare = presetAdapter(
  definePreset({
    id: "cloudflare",
    name: "Cloudflare Notifications",
    category: "monitoring",
    description:
      "Notifications from a Cloudflare account: origin errors, certificates, usage alerts.",
    verification: "Cloudflare sends the source's secret as it is, in `cf-webhook-auth`.",
    docs: "https://developers.cloudflare.com/notifications/get-started/configure-webhooks/",
    setup: [
      "Account → Notifications → Destinations → Webhooks → Create, the hook URL as its URL",
      "Paste this source's secret as the Secret, then pick the webhook in a notification",
    ],
    secret: { origin: "generated", format: "token", label: "Secret" },
    inputs: {},
    spec: {
      verify: { scheme: "token", in: [{ from: { header: "cf-webhook-auth" } }] },
      event: { template: "{json:alert_type}", default: "notification" },
      target: { template: "{json:account_id}", default: "cloudflare" },
      dedupe: { id: "{json:policy_id}:{json:ts}" },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "notification",
      "http_alert_origin_error",
      "universal_ssl_event_type",
      "billing_usage_alert",
    ]),
    targetDescription: "a Cloudflare account id",
    fixtures: [
      {
        event: "http_alert_origin_error",
        title: "Origin errors rose",
        payload: {
          name: "Acme origin errors",
          text: "Origin error rate above threshold for shop.example.com",
          data: { zone: "example.com" },
          ts: 1_796_558_400,
          account_id: "acct-acme",
          policy_id: "pol-1",
          alert_type: "http_alert_origin_error",
        },
        expect: {
          event: "http_alert_origin_error",
          target: "acct-acme",
          dedupe: "pol-1:1796558400",
        },
      },
      {
        event: "notification",
        title: "A test message",
        payload: { text: "Hello World! This is a test message sent from https://cloudflare.com." },
        expect: { event: "notification", target: "cloudflare" },
      },
    ],
  }),
);
