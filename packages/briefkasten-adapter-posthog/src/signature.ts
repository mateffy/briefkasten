import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Standard Webhooks signatures (https://www.standardwebhooks.com), as PostHog's HTTP Webhook
 * destination makes them: HMAC-SHA256, keyed with the base64-decoded secret (`whsec_` prefix
 * optional), over `<webhook-id>.<webhook-timestamp>.<raw body>`, base64, sent as `v1,<base64>`.
 */

const SECRET_PREFIX = "whsec_";
const SIGNATURE_VERSION = "v1,";
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The fewest bytes a signing secret has: the Standard Webhooks spec's, and PostHog's own check. */
export const MIN_SECRET_BYTES = 24;

/** The key a Standard Webhooks secret stands for, or none when it is not one. */
export function keyOf(secret: string): Buffer | undefined {
  const encoded = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  if (!BASE64.test(encoded)) {
    return undefined;
  }
  const key = Buffer.from(encoded, "base64");
  return key.length >= MIN_SECRET_BYTES ? key : undefined;
}

/** The `v1` signature of a delivery, base64, as PostHog computes it. */
export function signatureOf(
  key: Uint8Array,
  id: string,
  timestamp: string,
  body: Uint8Array,
): string {
  return createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest("base64");
}

/** Constant-time comparison, so a near-miss signature cannot be found byte by byte. */
export function signaturesEqual(expected: string, provided: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(provided, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Whether `header` (space-separated `v1,<base64>` signatures: a sender rotating its secret sends
 * several) holds `expected`. Each is compared, none skipped, in constant time.
 */
export function signedWith(header: string, expected: string): boolean {
  let found = false;
  for (const part of header.split(" ")) {
    if (part.startsWith(SIGNATURE_VERSION)) {
      found = signaturesEqual(expected, part.slice(SIGNATURE_VERSION.length)) || found;
    }
  }
  return found;
}
