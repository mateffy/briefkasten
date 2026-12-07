import { definePreset } from "briefkasten";
import { EVENT_PREFIX, alertBodySchema, events } from "./posthog-schemas";

/**
 * PostHog's error tracking alerts as a preset: an issue created, reopened, resolved, … becomes an
 * `error` event, addressed `<project>.<issue>`.
 *
 * PostHog's HTTP Webhook destination signs a request when it has a **Signing secret**, in one of
 * two formats. This preset takes the default one, **Standard Webhooks**
 * (https://www.standardwebhooks.com), because it signs a timestamp too: `webhook-signature:
 * v1,<base64>` is HMAC-SHA256, keyed with the base64-decoded secret (`whsec_` prefix optional, at
 * least 24 bytes), over `<webhook-id>.<webhook-timestamp>.<raw body>`; `webhook-timestamp` is in
 * seconds, and a delivery more than five minutes from now is refused. A request with no
 * signature, or none that matches, fails closed. The other format (`X-Hub-Signature-256`, the
 * body alone) signs no time, and is not accepted.
 *
 * The target is the issue's key: fabrik's PostHog tracker keys an error the same way (`errorKey`
 * in `fabrik-plugin-posthog`), and its gateway plugin reads the target as that key.
 */
export const posthogPreset = definePreset({
  id: "posthog",
  name: "PostHog",
  category: "monitoring",
  description: "Error-tracking alerts from PostHog.",
  verification:
    "PostHog signs each delivery the Standard Webhooks way (`webhook-signature`), keyed with the source's secret; the timestamp must be within five minutes.",
  docs: "https://posthog.com/docs/cdp/destinations/webhook",
  setup: [
    "Error tracking → Alerts: add an alert with an HTTP Webhook destination, the hook URL as its webhook URL",
    "Paste the JSON Body from briefkasten's PostHog docs",
    "Copy this source's secret into the destination's Signing secret (Standard Webhooks)",
  ],
  secret: { origin: "generated", format: "whsec", label: "Signing secret" },
  inputs: {},
  spec: {
    verify: {
      scheme: "hmac",
      key: "whsec",
      encoding: "base64",
      signature: {
        from: { header: "webhook-signature" },
        format: { kind: "list", versionPrefix: "v1," },
      },
      signed: "{header:webhook-id}.{header:webhook-timestamp}.{body}",
      timestamp: { from: { header: "webhook-timestamp" } },
    },
    event: {
      template: "{json:event}",
      default: "unknown",
      rename: { [`${EVENT_PREFIX}*`]: "error" },
    },
    // An event with no action after the prefix is none of error tracking's.
    filter: { only: [`${EVENT_PREFIX}*`], ignore: [EVENT_PREFIX] },
    target: { template: "{json:project}.{json:issue}" },
    body: {
      mode: "pick",
      fields: {
        action: { template: "{json:event}", dropPrefix: EVENT_PREFIX },
        project: "{json:project}",
        issue: "{json:issue}",
        title: "{json:title}",
        status: "{json:status}",
        fingerprint: "{json:fingerprint}",
        delivery: "{header:webhook-id}",
        at: "{timestamp}",
      },
    },
    respond: { accepted: { body: { ok: true } } },
  },
  events,
  checks: { payloads: [{ match: `${EVENT_PREFIX}*`, label: "alert", schema: alertBodySchema }] },
  targetDescription: "a PostHog error tracking issue: <project id>.<issue id>",
  fixtures: [],
});
