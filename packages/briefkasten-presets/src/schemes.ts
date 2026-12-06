import type { GenericSpecInput } from "briefkasten";

/**
 * The verification schemes several providers share, written once for their presets.
 */

type VerifyInput = NonNullable<GenericSpecInput["verify"]>;

/**
 * Standard Webhooks (https://www.standardwebhooks.com), the scheme Svix sends with: HMAC-SHA256,
 * keyed with the base64 after `whsec_`, over `<id>.<timestamp>.<raw body>`, base64, in a
 * space-separated list of `v1,<signature>`; the timestamp in seconds, five minutes either way.
 * `webhook-*` headers, or `svix-*` for a provider that sends Svix's own.
 */
export function standardWebhooksVerify(prefix: "webhook" | "svix" | "either"): VerifyInput {
  const header = (name: string): string =>
    prefix === "either" ? `header:webhook-${name}|header:svix-${name}` : `header:${prefix}-${name}`;
  return {
    scheme: "hmac",
    key: "whsec",
    encoding: "base64",
    signature: {
      from: { template: `{${header("signature")}}` },
      format: { kind: "list", versionPrefix: "v1," },
    },
    signed: `{${header("id")}}.{${header("timestamp")}}.{body}`,
    timestamp: { from: { template: `{${header("timestamp")}}` } },
  };
}

/** The template of a Standard Webhooks delivery's id. */
export function standardWebhooksId(prefix: "webhook" | "svix" | "either"): string {
  return prefix === "either" ? "{header:webhook-id|header:svix-id}" : `{header:${prefix}-id}`;
}

/**
 * Slack's request signing (https://docs.slack.dev/authentication/verifying-requests-from-slack):
 * HMAC-SHA256 with the signing secret (UTF-8) over `v0:<X-Slack-Request-Timestamp>:<raw body>`,
 * hex, `v0=` in `X-Slack-Signature`; five minutes either way.
 */
export const SLACK_VERIFY: VerifyInput = {
  scheme: "hmac",
  signature: { from: { header: "x-slack-signature" }, format: { kind: "plain", prefix: "v0=" } },
  signed: "v0:{header:x-slack-request-timestamp}:{body}",
  timestamp: { from: { header: "x-slack-request-timestamp" } },
};

export const SLACK_DOCS = "https://docs.slack.dev/authentication/verifying-requests-from-slack";

export const SLACK_SECRET = {
  origin: "provider",
  format: "hex",
  label: "Signing Secret",
} as const;
