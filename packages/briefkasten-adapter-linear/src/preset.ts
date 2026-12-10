import { definePreset } from "briefkasten";
import { events } from "./linear-schemas";

/**
 * Linear's webhooks as a preset: verification is declarative. Linear signs the **raw body** with
 * HMAC-SHA256, hex, in `Linear-Signature`, and stamps the delivery with `webhookTimestamp` (ms) in
 * the body; a delivery more than five minutes from now is refused, so a captured one cannot be
 * replayed later. When the body carries no timestamp, Linear's `Linear-Timestamp` header is read;
 * with neither (or one that is not a number) the delivery counts as made now, since refusing it
 * would silently drop a perfectly good agent session.
 *
 * What a delivery becomes is Linear's alone and stays code (`./linear.ts`): an agent session's
 * prompt and actor, an issue change or a change on an issue, and which deliveries are neither.
 */
export const linearPreset = definePreset({
  id: "linear",
  name: "Linear",
  category: "project",
  description:
    "Issues, their comments and attachments, and agent sessions from a Linear workspace.",
  verification:
    "Linear signs each delivery with HMAC-SHA256 of the body (`Linear-Signature`), keyed with the secret Linear shows you; `webhookTimestamp` must be within five minutes.",
  docs: "https://linear.app/developers/webhooks",
  setup: [
    "Settings → API → Webhooks (or your OAuth app's webhook), the hook URL as its URL",
    "Subscribe to Issues, Comments, Issue attachments and Agent session events",
    "Paste the webhook's signing secret here",
  ],
  secret: { origin: "provider", format: "token", label: "Signing secret" },
  inputs: {},
  spec: {
    verify: {
      scheme: "hmac",
      signature: { from: { header: "linear-signature" } },
      timestamp: {
        from: { template: "{json:webhookTimestamp|header:linear-timestamp}" },
        unit: "ms",
        required: false,
      },
    },
    event: { template: "{json:type}" },
    respond: { accepted: { body: { ok: true } } },
  },
  events,
  targetDescription: "Linear issue identifier, e.g. an ENG issue key",
  fixtures: [],
});
