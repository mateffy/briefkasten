import type { GenericSpecInput } from "briefkasten";

/**
 * The verification schemes several providers share, written once for their presets.
 */

type VerifyInput = NonNullable<GenericSpecInput["verify"]>;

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
