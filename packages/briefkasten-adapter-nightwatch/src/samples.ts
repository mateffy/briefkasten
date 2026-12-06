import {
  builtSample,
  signerOf,
  type AdapterSample,
  type DeliveryBuilder,
  type DeliveryFields,
  type WebhookDelivery,
} from "briefkasten";
import { nightwatchPreset } from "./preset";

/**
 * Nightwatch's issue webhooks, typed: a builder per event makes the payload its documentation
 * shows (invented ids and names) with the fields a caller gives (`title`, `number` the issue's
 * ref), stamped with the time it is signed and signed the way Nightwatch signs
 * (`Nightwatch-Signature`, HMAC-SHA256 of the raw body, lowercase hex), so it passes the
 * adapter's verification and freshness check.
 */

const APPLICATION = "0b9a3c1e-1111-4222-8333-944455556666";
const ORGANIZATION = "5e6f7a8b-0000-4000-8000-000000000002";
const WEBHOOK = "5e6f7a8b-0000-4000-8000-000000000001";
const ISSUE = {
  id: "7c1d2e3f-aaaa-4bbb-8ccc-0d1e2f3a4b5c",
  ref: 42,
  type: "exception",
  title: "RuntimeException: The invoice could not be rendered",
  priority: "high",
};

const signer = signerOf(nightwatchPreset.spec);

/** Signs a payload as Nightwatch does (the preset's signer stamps it with the time it is sent). */
const sign: WebhookDelivery["sign"] = (payload, context) =>
  signer(payload, context, { "user-agent": "Nightwatch" });

function issue(
  event: string,
  status: string,
  extra: (fields: DeliveryFields) => Readonly<Record<string, unknown>>,
): DeliveryBuilder {
  return (fields = {}) => {
    const ref = fields.number ?? ISSUE.ref;
    return {
      adapter: "nightwatch",
      event: "error",
      payload: {
        event,
        payload: {
          webhook_id: WEBHOOK,
          application_id: APPLICATION,
          organization_id: ORGANIZATION,
          issue: {
            ...ISSUE,
            ref,
            title: fields.title ?? ISSUE.title,
            url: `https://nightwatch.laravel.com/eu/applications/${APPLICATION}/issues/${ref}`,
            status,
          },
          ...extra(fields),
        },
      },
      sign,
    };
  };
}

/** Nightwatch's typed event builders: `nightwatch.events.issue.opened({ title })`. */
export const deliveries = {
  issue: {
    opened: issue("issue.opened", "open", () => ({
      environment: { id: "env-1", name: "production" },
    })),
    resolved: issue("issue.resolved", "resolved", (fields) => ({
      actor: {
        id: "u-1",
        name: fields.author ?? "Ada Example",
        email: "ada@example.com",
        type: "user",
      },
    })),
  },
} as const;

export const samples: readonly AdapterSample[] = [
  builtSample("issue.opened", "A new issue was opened in production", deliveries.issue.opened),
  builtSample("issue.resolved", "Somebody resolved an issue", deliveries.issue.resolved),
];
