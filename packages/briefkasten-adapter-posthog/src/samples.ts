import {
  builtSample,
  type AdapterSample,
  type DeliveryBuilder,
  type WebhookDelivery,
} from "briefkasten";
import { keyOf, signatureOf } from "./signature";

/**
 * PostHog's error tracking deliveries, typed: the JSON Body `docs/posthog.md` tells to paste,
 * rendered for an issue (invented ids), with the fields a caller gives (`title`), signed the way
 * PostHog signs (Standard Webhooks: `webhook-id`, `webhook-timestamp` in seconds,
 * `webhook-signature: v1,…`), so it passes the adapter's verification and freshness check. A
 * secret that is not a Standard Webhooks one gives no signature, and the adapter refuses the
 * delivery as it would PostHog's.
 */

const PROJECT = 12345;
const ISSUE = "01936f3a-4b5c-7d8e-9f00-112233445566";
const TITLE = "TypeError: Cannot read properties of undefined (reading 'total')";
const MS_PER_SECOND = 1000;

const sign: WebhookDelivery["sign"] = (payload, context) => {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(context.now / MS_PER_SECOND));
  const key = keyOf(context.secret);
  const signature =
    key === undefined
      ? ""
      : signatureOf(key, context.id, timestamp, new TextEncoder().encode(body));
  return {
    headers: {
      "content-type": "application/json",
      "user-agent": "PostHog",
      "webhook-id": context.id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
    },
    body,
  };
};

function issue(event: string, status: string): DeliveryBuilder {
  return (fields = {}) => ({
    adapter: "posthog",
    event: "error",
    payload: {
      event,
      issue: ISSUE,
      project: PROJECT,
      title: fields.title ?? TITLE,
      status,
      fingerprint: "c0ffee",
    },
    sign,
  });
}

/** PostHog's typed event builders: `posthog.events.errorTrackingIssue.created({ title })`. */
export const deliveries = {
  errorTrackingIssue: {
    created: issue("$error_tracking_issue_created", "active"),
    resolved: issue("$error_tracking_issue_resolved", "resolved"),
  },
} as const;

export const samples: readonly AdapterSample[] = [
  builtSample(
    "$error_tracking_issue_created",
    "A new error tracking issue was created",
    deliveries.errorTrackingIssue.created,
  ),
  builtSample(
    "$error_tracking_issue_resolved",
    "An issue was resolved",
    deliveries.errorTrackingIssue.resolved,
  ),
];
