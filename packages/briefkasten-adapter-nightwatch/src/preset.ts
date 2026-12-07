import { definePreset } from "briefkasten";
import { z } from "zod";
import { ACTIONS, deliverySchema, events, issuePayloadSchema } from "./nightwatch-schemas";

/**
 * Laravel Nightwatch's issue webhooks as a preset: an issue opened, reopened, ignored or resolved
 * becomes an `error` event, addressed `<application>.<ref>`.
 *
 * Verification is Nightwatch's own, as documented: HMAC-SHA256 of the **raw body** with the
 * webhook's signing secret, in `Nightwatch-Signature`. The documentation's Laravel example
 * compares the header with PHP's `hash_hmac('sha256', …)`, which is lowercase hex, so that is the
 * one form accepted; anything else fails closed. The signature covers no timestamp of its own,
 * but it covers the body, and the body carries `timestamp` (when Nightwatch sent it): a delivery
 * more than five minutes from now is refused, so a captured one cannot be replayed later.
 *
 * The target is the pair Nightwatch finds an issue by. A client may treat it as the issue's key:
 * fabrik's Nightwatch tracker keys an error the same way (`issueKey` in `fabrik-plugin-nightwatch`),
 * and its gateway plugin reads the target as that key.
 */

const issue = (path: string): string => `{json:payload.issue.${path}}`;

export const nightwatchPreset = definePreset({
  id: "nightwatch",
  name: "Nightwatch",
  category: "monitoring",
  description: "Exceptions and issues from Laravel Nightwatch.",
  verification:
    "Nightwatch signs each delivery with HMAC-SHA256 of the body (`Nightwatch-Signature`), keyed with the secret Nightwatch shows you; the body's `timestamp` must be within five minutes.",
  docs: "https://nightwatch.laravel.com/docs/webhooks.md",
  setup: [
    "In the application's Issues settings → Webhooks, add a webhook with the hook URL",
    "Choose the issue events, save, then Edit the webhook and paste its signing secret here",
  ],
  secret: { origin: "provider", format: "token", label: "Signing secret" },
  inputs: {},
  spec: {
    verify: {
      scheme: "hmac",
      signature: { from: { header: "nightwatch-signature" } },
      timestamp: { from: { json: "timestamp" }, unit: "iso" },
    },
    event: { template: "{json:event}", rename: { "issue.*": "error" } },
    filter: { only: ACTIONS.map((action) => `issue.${action}`) },
    target: { template: `{json:payload.application_id}.${issue("ref")}` },
    body: {
      mode: "pick",
      fields: {
        action: { template: "{json:event}", dropPrefix: "issue." },
        application: "{json:payload.application_id}",
        ref: issue("ref"),
        issue: issue("id"),
        status: issue("status"),
        type: issue("type"),
        title: issue("title"),
        priority: issue("priority"),
        url: issue("url"),
        environment: "{json:payload.environment.name}",
        actor: "{json:payload.actor.email|payload.actor.name}",
        at: "{json:timestamp}",
      },
    },
    respond: { accepted: { body: { ok: true } } },
  },
  events,
  checks: {
    delivery: deliverySchema,
    payloads: [
      {
        match: "issue.*",
        label: "issue",
        schema: z.object({ payload: issuePayloadSchema }).passthrough(),
      },
    ],
  },
  targetDescription: "a Nightwatch issue: <application id>.<ref>",
  fixtures: [],
});
