import { createHmac, timingSafeEqual } from "node:crypto";

/** HMAC-SHA256 of the raw body, lowercase hex, as Sentry computes it with the client secret. */
export function signatureOf(secret: string, body: Uint8Array): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/** Constant-time comparison, so a near-miss signature cannot be found byte by byte. */
export function signaturesEqual(expected: string, provided: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(provided, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
