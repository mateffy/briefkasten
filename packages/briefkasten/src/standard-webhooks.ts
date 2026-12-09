import { z } from "zod";
import { constantTimeEqual, fromBase64Url } from "./crypto";
import { decode, encode, hmac, keyBytes } from "./spec/codec";

/**
 * Standard Webhooks (https://www.standardwebhooks.com, the spec at
 * https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md), the
 * one implementation briefkasten has: what a source verifies a delivery with, what a push
 * subscriber's deliveries are signed with, and what the TypeScript client verifies them with.
 * On WebCrypto alone, so it runs the same in a Worker, on Node and in a browser.
 *
 * - The headers: `webhook-id` (the same on every attempt), `webhook-timestamp` (unix seconds) and
 *   `webhook-signature`, a space-separated list of signatures, so a key can be rotated without a
 *   gap: the delivery is signed with every active key.
 * - Symmetric (`v1`): HMAC-SHA256 over `<id>.<timestamp>.<payload>`, keyed with the bytes after
 *   `whsec_`, base64.
 * - Asymmetric (`v2a`): Ed25519 over the SHA-256 of `<endpoint id>.<id>.<timestamp>.<payload>`,
 *   with a `whsk_` secret key (its 32-byte seed); verified with the `whpk_` public key and the
 *   endpoint id the producer shared. `v1a` (Ed25519 over the content itself, no endpoint id) is
 *   what the spec defined before and some senders still send: it is verified, never sent.
 * - The timestamp must be within five minutes of now, either way; the id is the idempotency key.
 * - Endpoint verification (the spec's extension): a `webhook-challenge` is answered with
 *   `webhook-challenge-response`, an HMAC with a key derived from the endpoint's key.
 */

/** The headers, by role. */
export const WEBHOOK_HEADERS = {
  id: "webhook-id",
  timestamp: "webhook-timestamp",
  signature: "webhook-signature",
  challenge: "webhook-challenge",
  challengeResponse: "webhook-challenge-response",
} as const;

/** How far a delivery's timestamp may be from now, either way, by default. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

const MS_PER_SECOND = 1000;
const ED25519_BYTES = 32;
const SECRET_PREFIX = "whsec_";
const PUBLIC_PREFIX = "whpk_";
const SIGNING_PREFIX = "whsk_";
const WEV_LABEL = "wev-v1";
const DIGITS = /^[0-9]+$/;
/** The DER prefix of a PKCS #8 Ed25519 private key, before its 32-byte seed. */
const PKCS8_ED25519 = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

function bytesOf(payload: string | Uint8Array): Uint8Array {
  return typeof payload === "string" ? utf8(payload) : payload;
}

function join(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function base64(bytes: Uint8Array): string {
  return encode(bytes, "base64");
}

/** The key of a symmetric secret (`whsec_` optional, base64 of at least 24 bytes); else undefined. */
export function secretBytes(secret: string): Uint8Array<ArrayBuffer> | undefined {
  return keyBytes(secret, "whsec");
}

/** The 32 bytes of a key written with its prefix (`whpk_`, `whsk_`); else undefined. */
function prefixedKey(key: string, prefix: string): Uint8Array<ArrayBuffer> | undefined {
  const bytes = key.startsWith(prefix) ? decode(key.slice(prefix.length), "base64") : undefined;
  return bytes?.length === ED25519_BYTES ? bytes : undefined;
}

/** The bytes of a `whpk_` public key; else undefined. */
export function publicKeyBytes(publicKey: string): Uint8Array<ArrayBuffer> | undefined {
  return prefixedKey(publicKey, PUBLIC_PREFIX);
}

/** The seed of a `whsk_` secret key; else undefined. */
export function secretKeyBytes(secretKey: string): Uint8Array<ArrayBuffer> | undefined {
  return prefixedKey(secretKey, SIGNING_PREFIX);
}

/** Whether an endpoint id can be signed for: not empty, and without a `.`. */
export function validEndpointId(endpointId: string): boolean {
  return endpointId !== "" && !endpointId.includes(".");
}

/** An Ed25519 key as JWK: `x` is its public key, base64url. */
const Jwk = z.object({ x: z.string() });

type CryptoKeyOf = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

function signingKey(secretKey: string): Promise<CryptoKeyOf> {
  const seed = secretKeyBytes(secretKey);
  if (seed === undefined) {
    throw new TypeError("not a Standard Webhooks secret key (whsk_ and 32 bytes, base64)");
  }
  return crypto.subtle.importKey("pkcs8", join(PKCS8_ED25519, seed), "Ed25519", true, ["sign"]);
}

/** The `whpk_` public key of a `whsk_` secret key. */
export async function publicKeyOf(secretKey: string): Promise<string> {
  const jwk = Jwk.parse(await crypto.subtle.exportKey("jwk", await signingKey(secretKey)));
  return `${PUBLIC_PREFIX}${base64(fromBase64Url(jwk.x))}`;
}

/** A new symmetric secret: `whsec_` and the base64 of 32 random bytes. */
export function newWebhookSecret(random: (size: number) => Uint8Array): string {
  return `${SECRET_PREFIX}${base64(random(ED25519_BYTES))}`;
}

/** A new asymmetric key pair: the `whsk_` secret key and its `whpk_` public key. */
export async function newWebhookKeyPair(
  random: (size: number) => Uint8Array,
): Promise<{ readonly secretKey: string; readonly publicKey: string }> {
  const secretKey = `${SIGNING_PREFIX}${base64(random(ED25519_BYTES))}`;
  return { secretKey, publicKey: await publicKeyOf(secretKey) };
}

/** What a signature covers. */
function content(
  id: string,
  timestamp: number,
  payload: string | Uint8Array,
  endpointId?: string,
): Uint8Array<ArrayBuffer> {
  const head =
    endpointId === undefined ? `${id}.${timestamp}.` : `${endpointId}.${id}.${timestamp}.`;
  return join(utf8(head), bytesOf(payload));
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** A symmetric signature, `v1,<base64>`, with a `whsec_` secret. */
export async function symmetricSignature(
  secret: string,
  id: string,
  timestamp: number,
  payload: string | Uint8Array,
): Promise<string> {
  const key = secretBytes(secret);
  if (key === undefined) {
    throw new TypeError("not a Standard Webhooks secret (whsec_ and at least 24 bytes, base64)");
  }
  return `v1,${base64(await hmac("sha256", key, content(id, timestamp, payload)))}`;
}

/** An asymmetric signature, `v2a,<base64>`, with a `whsk_` secret key, for one endpoint. */
export async function asymmetricSignature(
  secretKey: string,
  endpointId: string,
  id: string,
  timestamp: number,
  payload: string | Uint8Array,
): Promise<string> {
  if (!validEndpointId(endpointId)) {
    throw new TypeError("an endpoint id must not be empty, nor hold a '.'");
  }
  const digest = await sha256(content(id, timestamp, payload, endpointId));
  const signature = await crypto.subtle.sign("Ed25519", await signingKey(secretKey), digest);
  return `v2a,${base64(new Uint8Array(signature))}`;
}

/** What a delivery is signed with: its active secrets, and secret keys for one endpoint. */
export interface WebhookSigning {
  /** `whsec_` secrets, newest first: each signs (`v1`), so the consumer may hold any of them. */
  readonly secrets?: readonly string[];
  /** `whsk_` secret keys: each signs (`v2a`) for `endpointId`. */
  readonly secretKeys?: readonly string[];
  readonly endpointId?: string;
}

/** The headers of a delivery: its id, the timestamp (unix seconds), and every signature. */
export async function signWebhook(
  signing: WebhookSigning,
  message: {
    readonly id: string;
    readonly timestamp: number;
    readonly payload: string | Uint8Array;
  },
): Promise<Record<string, string>> {
  const { id, timestamp, payload } = message;
  const symmetric = await Promise.all(
    (signing.secrets ?? []).map((secret) => symmetricSignature(secret, id, timestamp, payload)),
  );
  const asymmetric = await Promise.all(
    (signing.secretKeys ?? []).map((key) =>
      asymmetricSignature(key, signing.endpointId ?? "", id, timestamp, payload),
    ),
  );
  const signatures = [...symmetric, ...asymmetric];
  if (signatures.length === 0) {
    throw new TypeError("a delivery needs a secret or a secret key to be signed with");
  }
  return {
    [WEBHOOK_HEADERS.id]: id,
    [WEBHOOK_HEADERS.timestamp]: String(timestamp),
    [WEBHOOK_HEADERS.signature]: signatures.join(" "),
  };
}

/** What a delivery is verified with. */
export interface WebhookVerifying {
  /** `whsec_` secrets (the prefix optional): a `v1` signature by any of them verifies. */
  readonly secrets?: readonly string[] | undefined;
  /** Trusted `whpk_` public keys: a `v2a` (or `v1a`) signature by any of them verifies. */
  readonly publicKeys?: readonly string[] | undefined;
  /** The endpoint id the producer shared with the public key: `v2a` signs it too. */
  readonly endpointId?: string | undefined;
  /** How far the timestamp may be from now, either way (default 300); `null` checks none. */
  readonly toleranceSeconds?: number | null;
  /** Now, epoch ms (default: the clock). */
  readonly now?: number;
}

/** Why a delivery does not verify. */
export type WebhookRefusal =
  /** A header is missing. */
  | "missing_headers"
  /** `webhook-timestamp` is not an integer. */
  | "invalid_headers"
  /** No signature verifies with any key. */
  | "no_match"
  | "too_old"
  | "too_new";

export type WebhookVerification =
  | {
      readonly ok: true;
      readonly id: string;
      /** Unix seconds. */
      readonly timestamp: number;
      /** The secret that verified it; undefined for a public key. */
      readonly secret: string | undefined;
    }
  | { readonly ok: false; readonly error: WebhookRefusal };

/** The three values a delivery carries, by role; wherever they were read from. */
export interface WebhookValues {
  readonly id: string | undefined;
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
}

/** The signatures of a header under one version: entries without a comma are skipped. */
function signaturesOf(header: string, version: string): string[] {
  return header
    .split(" ")
    .filter((entry) => entry.startsWith(`${version},`))
    .map((entry) => entry.slice(version.length + 1));
}

function importPublicKey(text: string): Promise<CryptoKeyOf | undefined> {
  const raw = publicKeyBytes(text);
  return raw === undefined
    ? Promise.resolve(undefined)
    : crypto.subtle.importKey("raw", raw, "Ed25519", false, ["verify"]);
}

async function verifiesAsymmetric(
  verifying: WebhookVerifying,
  values: { readonly id: string; readonly timestamp: number; readonly signature: string },
  payload: Uint8Array,
): Promise<boolean> {
  const keys = (await Promise.all((verifying.publicKeys ?? []).map(importPublicKey))).filter(
    (key) => key !== undefined,
  );
  const { endpointId } = verifying;
  const v2a =
    endpointId === undefined || !validEndpointId(endpointId)
      ? undefined
      : await sha256(content(values.id, values.timestamp, payload, endpointId));
  const candidates = [
    ...(v2a === undefined
      ? []
      : signaturesOf(values.signature, "v2a").map((value) => ({ value, signed: v2a }))),
    ...signaturesOf(values.signature, "v1a").map((value) => ({
      value,
      signed: content(values.id, values.timestamp, payload),
    })),
  ];
  for (const { value, signed } of candidates) {
    const signature = decode(value, "base64");
    for (const key of keys) {
      if (
        signature !== undefined &&
        (await crypto.subtle.verify("Ed25519", key, signature, signed))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether a delivery is authentic and fresh, from its three values: the headers are checked, then
 * the timestamp, then every signature against every key, in constant time for `v1`.
 */
export async function verifyWebhookValues(
  values: WebhookValues,
  payload: string | Uint8Array,
  verifying: WebhookVerifying,
): Promise<WebhookVerification> {
  const { id, timestamp: stamp, signature } = values;
  if (id === undefined || stamp === undefined || signature === undefined) {
    return { ok: false, error: "missing_headers" };
  }
  if (!DIGITS.test(stamp)) {
    return { ok: false, error: "invalid_headers" };
  }
  const timestamp = Number(stamp);
  const tolerance =
    verifying.toleranceSeconds === undefined
      ? WEBHOOK_TOLERANCE_SECONDS
      : verifying.toleranceSeconds;
  if (tolerance !== null) {
    const now = Math.floor((verifying.now ?? Date.now()) / MS_PER_SECOND);
    if (now - timestamp > tolerance) {
      return { ok: false, error: "too_old" };
    }
    if (timestamp - now > tolerance) {
      return { ok: false, error: "too_new" };
    }
  }
  const body = bytesOf(payload);
  const given = signaturesOf(signature, "v1");
  for (const secret of verifying.secrets ?? []) {
    const key = secretBytes(secret);
    if (key !== undefined) {
      const expected = base64(await hmac("sha256", key, content(id, timestamp, body)));
      // Every signature is compared, none skipped, so the time says nothing about which matched.
      if (given.reduce((found, value) => constantTimeEqual(expected, value) || found, false)) {
        return { ok: true, id, timestamp, secret };
      }
    }
  }
  if (await verifiesAsymmetric(verifying, { id, timestamp, signature }, body)) {
    return { ok: true, id, timestamp, secret: undefined };
  }
  return { ok: false, error: "no_match" };
}

/** A header of a `Headers` or a plain record (any case); undefined when it is absent or empty. */
function headerOf(
  headers: Headers | Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const value =
    headers instanceof Headers
      ? headers.get(name)
      : Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return value === null || value === undefined || value === "" ? undefined : value;
}

/**
 * Verifies a Standard Webhooks delivery: its headers, and the raw body exactly as it came (never
 * JSON parsed and written again).
 *
 *   const verified = await verifyWebhook(request.headers, await request.text(), {
 *     secrets: [process.env.BRIEFKASTEN_ENDPOINT_SECRET],
 *   });
 *   if (!verified.ok) return new Response(verified.error, { status: 401 });
 */
export function verifyWebhook(
  headers: Headers | Readonly<Record<string, string | undefined>>,
  payload: string | Uint8Array,
  verifying: WebhookVerifying,
): Promise<WebhookVerification> {
  return verifyWebhookValues(
    {
      id: headerOf(headers, WEBHOOK_HEADERS.id),
      timestamp: headerOf(headers, WEBHOOK_HEADERS.timestamp),
      signature: headerOf(headers, WEBHOOK_HEADERS.signature),
    },
    payload,
    verifying,
  );
}

/** An endpoint's key for endpoint verification: its secret, or its public key and endpoint id. */
export type EndpointKey =
  | { readonly secret: string }
  | { readonly publicKey: string; readonly endpointId: string };

/** The key bytes and the signature identifier of an endpoint key; undefined when it does not read. */
function endpointKeyOf(
  key: EndpointKey,
): { readonly bytes: Uint8Array<ArrayBuffer>; readonly version: string } | undefined {
  if ("secret" in key) {
    const bytes = secretBytes(key.secret);
    return bytes === undefined ? undefined : { bytes, version: "v1" };
  }
  const bytes = publicKeyBytes(key.publicKey);
  return bytes === undefined || !validEndpointId(key.endpointId)
    ? undefined
    : { bytes: join(bytes, utf8(`.${key.endpointId}`)), version: "v2a" };
}

/**
 * The answer to an endpoint verification challenge: the `webhook-challenge-response` header for
 * a `webhook-challenge`, `<version>,base64(HMAC(HMAC(key, "wev-v1"), challenge))`.
 */
export async function challengeResponse(key: EndpointKey, challenge: string): Promise<string> {
  const parsed = endpointKeyOf(key);
  if (parsed === undefined) {
    throw new TypeError("not a Standard Webhooks key (a whsec_ secret, or a whpk_ public key)");
  }
  const verification = await hmac("sha256", parsed.bytes, utf8(WEV_LABEL));
  const signature = await hmac("sha256", Uint8Array.from(verification), utf8(challenge));
  return `${parsed.version},${base64(signature)}`;
}

/** Whether a `webhook-challenge-response` answers a challenge with one of the endpoint's keys. */
export async function verifyChallengeResponse(
  keys: readonly EndpointKey[],
  challenge: string,
  header: string,
): Promise<boolean> {
  let matched = false;
  for (const key of keys) {
    if (endpointKeyOf(key) !== undefined) {
      matched = constantTimeEqual(await challengeResponse(key, challenge), header) || matched;
    }
  }
  return matched;
}

/** A new challenge: 32 random bytes, base64. */
export function newChallenge(random: (size: number) => Uint8Array): string {
  return base64(random(ED25519_BYTES));
}

/** The payload shape the spec recommends: the event's type, when it happened, and its data. */
export interface WebhookPayload<D = Readonly<Record<string, unknown>>> {
  /** Full-stop delimited and hierarchical: `github.pull_request.opened`. */
  readonly type: string;
  /** ISO 8601: when the event happened (not when it was delivered). */
  readonly timestamp: string;
  readonly data: D;
}
