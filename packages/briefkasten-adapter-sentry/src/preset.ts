import { definePreset } from "briefkasten";
import {
  RESOURCES,
  deliverySchema,
  errorEventSchema,
  eventAlertEventSchema,
  events,
  issueEventSchema,
  metricAlertEventSchema,
} from "./sentry-schemas";

/**
 * Sentry's integration webhooks as a preset: verified as Sentry documents it, HMAC-SHA256 of the
 * **raw body** with the integration's Client Secret, lowercase hex, in `Sentry-Hook-Signature`;
 * anything else fails closed. An event is `<resource>.<action>`, the resource from
 * `Sentry-Hook-Resource`. `Sentry-Hook-Timestamp` is not covered by the signature, so it proves
 * nothing about when the delivery was made and is not checked: a delivery is as fresh as its
 * signed body says.
 *
 * The four resources an integration subscribes to for errors and alerts are published, each
 * checked against its schema (a field Sentry renamed is named in the refusal); every other
 * resource or action is acknowledged and dropped. An issue, an error and an event alert are
 * addressed by their issue (`issue:<id>`), a metric alert by its rule (`alert_rule:<id>`).
 */

const published = Object.entries(RESOURCES).flatMap(([resource, actions]) =>
  actions.map((action) => `${resource}.${action}`),
);

export const sentryPreset = definePreset({
  id: "sentry",
  name: "Sentry",
  category: "monitoring",
  description: "Issues, errors and alerts from a Sentry internal integration.",
  verification:
    "Sentry signs each delivery with HMAC-SHA256 of the body (`Sentry-Hook-Signature`), keyed with the integration's client secret.",
  docs: "https://docs.sentry.io/organization/integrations/integration-platform/webhooks/",
  setup: [
    "Settings → Developer Settings → Custom Integrations → Create New Integration (internal)",
    "Paste the hook URL as the Webhook URL and subscribe to issue, error and alert events",
    "Paste the integration's Client Secret here",
  ],
  secret: { origin: "provider", format: "hex", label: "Client Secret" },
  inputs: {},
  spec: {
    verify: {
      scheme: "hmac",
      signature: { from: { header: "sentry-hook-signature" } },
    },
    require: [{ value: "{header:sentry-hook-resource}", error: "no Sentry-Hook-Resource header" }],
    event: { template: "{header:sentry-hook-resource}.{json:action}" },
    target: {
      byEvent: {
        "issue.*": "issue:{json:data.issue.id}",
        "error.*": "issue:{json:data.error.issue_id}",
        "event_alert.*": "issue:{json:data.event.issue_id}",
        "metric_alert.*": "alert_rule:{json:data.metric_alert.alert_rule.id}",
      },
    },
    filter: { only: published },
    respond: { accepted: { body: { ok: true } } },
  },
  events,
  checks: {
    delivery: deliverySchema,
    payloads: [
      { match: "issue.*", label: "issue", schema: issueEventSchema },
      { match: "error.*", label: "error", schema: errorEventSchema },
      { match: "event_alert.*", label: "event_alert", schema: eventAlertEventSchema },
      { match: "metric_alert.*", label: "metric_alert", schema: metricAlertEventSchema },
    ],
  },
  targetDescription:
    "a Sentry issue (issue:<issue id>) or metric alert rule (alert_rule:<rule id>)",
  fixtures: [],
});
