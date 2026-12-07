import { constantTimeEqual } from "../crypto";
import { decode, encode, hashName, hmac, keyBytes, pemBytes } from "./codec";
import { verifyJwt, type JwksCache } from "./jwt";
import type { Verify } from "./schema";
import { render, renderBytes, sourceText, type Scope } from "./template";

/**
 * The verifiers: one per scheme of the spec, each given the delivery (its scope) and the source's
 * live secrets. A verifier answers whether the delivery is authentic, with the timestamp the
 * provider signed (the engine judges its freshness after it has read the body), and the secret
 * that verified it.
 */

export type Verified =
  | {
      readonly ok: true;
      /** The secret that verified it, for `{hmac:…}`. */
      readonly secret: string | undefined;
      /** What the delivery's timestamp said: none, epoch ms, or that it does not read as one. */
      readonly timestamp: number | "none" | "invalid";
    }
  | { readonly ok: false };

export interface VerifyContext {
  readonly scope: Scope;
  readonly secrets: readonly string[];
  readonly fetch: (request: Request) => Promise<Response>;
  readonly jwks: JwksCache;
  readonly now: number;
}

const REFUSED: Verified = { ok: false };
const MS_PER_SECOND = 1000;
const DIGITS = /^[0-9]+$/;

type SignatureSpec = Extract<Verify, { readonly signature: unknown }>["signature"];
type TimestampSpec = NonNullable<Extract<Verify, { readonly scheme: "hmac" }>["timestamp"]>;

/** The signatures a delivery carries, and the pairs of a structured signature header. */
export async function signaturesOf(
  signature: SignatureSpec,
  scope: Scope,
): Promise<{ readonly values: readonly string[]; readonly pairs: ReadonlyMap<string, string> }> {
  const raw = (await sourceText(signature.from, scope)) ?? "";
  const { format } = signature;
  if (format.kind === "plain") {
    return {
      values: raw !== "" && raw.startsWith(format.prefix) ? [raw.slice(format.prefix.length)] : [],
      pairs: new Map(),
    };
  }
  if (format.kind === "list") {
    return {
      values: raw
        .split(format.separator)
        .map((part) => part.trim())
        .filter((part) => part.startsWith(format.versionPrefix))
        .map((part) => part.slice(format.versionPrefix.length)),
      pairs: new Map(),
    };
  }
  const pairs = new Map<string, string>();
  const values: string[] = [];
  for (const part of raw.split(format.separator)) {
    const at = part.indexOf(format.assign);
    if (at > 0) {
      const key = part.slice(0, at).trim();
      const value = part.slice(at + format.assign.length).trim();
      if (!pairs.has(key)) {
        pairs.set(key, value);
      }
      if (key === format.signatureKey) {
        values.push(value);
      }
    }
  }
  return { values, pairs };
}

/** A delivery's timestamp, by the scheme's rule. */
export async function timestampOf(
  spec: TimestampSpec | undefined,
  scope: Scope,
): Promise<number | "none" | "invalid"> {
  if (spec === undefined) {
    return "none";
  }
  const text = await sourceText(spec.from, scope);
  // Without one that reads, a delivery is refused, or taken as made now when none is required.
  const missing = spec.required ? "invalid" : "none";
  if (text === undefined) {
    return missing;
  }
  if (spec.unit === "iso") {
    const at = Date.parse(text);
    return Number.isNaN(at) ? missing : at;
  }
  if (!DIGITS.test(text)) {
    return missing;
  }
  return spec.unit === "s" ? Number(text) * MS_PER_SECOND : Number(text);
}

async function verifyToken(
  spec: Extract<Verify, { readonly scheme: "token" }>,
  context: VerifyContext,
): Promise<Verified> {
  for (const place of spec.in) {
    const raw = await sourceText(place.from, context.scope);
    if (raw?.startsWith(place.prefix) === true) {
      const token = raw.slice(place.prefix.length).trim();
      const secret = context.secrets.find((each) => constantTimeEqual(token, each));
      return secret === undefined ? REFUSED : { ok: true, secret, timestamp: "none" };
    }
  }
  return REFUSED;
}

const BASIC = "Basic ";

async function verifyBasic(
  spec: Extract<Verify, { readonly scheme: "basic" }>,
  context: VerifyContext,
): Promise<Verified> {
  const header = context.scope.headers.get("authorization") ?? "";
  const decoded = header.startsWith(BASIC)
    ? decode(header.slice(BASIC.length).trim(), "base64")
    : undefined;
  const text = decoded === undefined ? "" : new TextDecoder().decode(decoded);
  const colon = text.indexOf(":");
  const username = await render(spec.username, context.scope);
  if (
    colon === -1 ||
    username === undefined ||
    !constantTimeEqual(text.slice(0, colon), username)
  ) {
    return REFUSED;
  }
  const password = text.slice(colon + 1);
  const secret = context.secrets.find((each) => constantTimeEqual(password, each));
  return secret === undefined ? REFUSED : { ok: true, secret, timestamp: "none" };
}

async function verifyHmac(
  spec: Extract<Verify, { readonly scheme: "hmac" }>,
  context: VerifyContext,
): Promise<Verified> {
  const { values, pairs } = await signaturesOf(spec.signature, context.scope);
  const scope = { ...context.scope, pairs };
  const message = await renderBytes(spec.signed, scope);
  if (values.length === 0 || message === undefined) {
    return REFUSED;
  }
  for (const secret of context.secrets) {
    const key = keyBytes(secret, spec.key);
    if (key !== undefined) {
      const expected = encode(await hmac(spec.algorithm, key, message), spec.encoding);
      // Every signature is compared, none skipped, so the time says nothing about which matched.
      const matched = values.reduce(
        (found, value) => constantTimeEqual(expected, value) || found,
        false,
      );
      if (matched) {
        return { ok: true, secret, timestamp: await timestampOf(spec.timestamp, scope) };
      }
    }
  }
  return REFUSED;
}

type ImportAlgorithm =
  | { readonly name: string }
  | { readonly name: string; readonly namedCurve: string };
type ImportedKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** An asymmetric scheme's public key, imported; undefined when it does not read. */
async function publicKey(
  text: string | undefined,
  format: "hex" | "base64" | "pem" | "base64-spki",
  algorithm: ImportAlgorithm,
): Promise<ImportedKey | undefined> {
  const bytes =
    text === undefined
      ? undefined
      : format === "pem"
        ? pemBytes(text)
        : decode(text, format === "hex" ? "hex" : "base64");
  if (bytes === undefined) {
    return undefined;
  }
  try {
    const kind = format === "pem" || format === "base64-spki" ? "spki" : "raw";
    return await crypto.subtle.importKey(kind, bytes, algorithm, false, ["verify"]);
  } catch {
    return undefined;
  }
}

const DER_SEQUENCE = 0x30;
const DER_INTEGER = 0x02;

/** A DER ECDSA signature as WebCrypto's raw `r || s`, each `size` bytes; undefined when not DER. */
export function derToRaw(der: Uint8Array, size: number): Uint8Array<ArrayBuffer> | undefined {
  if (der[0] !== DER_SEQUENCE || der[1] !== der.length - 2) {
    return undefined;
  }
  const raw = new Uint8Array(size * 2);
  let offset = 2;
  for (const half of [0, 1]) {
    const length = der[offset + 1] ?? 0;
    if (der[offset] !== DER_INTEGER || offset + 2 + length > der.length) {
      return undefined;
    }
    let integer = der.subarray(offset + 2, offset + 2 + length);
    while (integer.length > size && integer[0] === 0) {
      integer = integer.subarray(1);
    }
    if (integer.length > size) {
      return undefined;
    }
    raw.set(integer, half * size + size - integer.length);
    offset += 2 + length;
  }
  return offset === der.length ? raw : undefined;
}

const CURVE_BYTES: Readonly<Record<"P-256" | "P-384", number>> = { "P-256": 32, "P-384": 48 };

async function verifyAsymmetric(
  spec: Extract<Verify, { readonly scheme: "ed25519" | "ecdsa" }>,
  context: VerifyContext,
): Promise<Verified> {
  const { values, pairs } = await signaturesOf(spec.signature, context.scope);
  const scope = { ...context.scope, pairs };
  const message = await renderBytes(spec.signed, scope);
  const text = await render(spec.publicKey, scope);
  const key =
    spec.scheme === "ed25519"
      ? await publicKey(text, spec.publicKeyFormat, { name: "Ed25519" })
      : await publicKey(text, spec.publicKeyFormat, { name: "ECDSA", namedCurve: spec.curve });
  if (key === undefined || message === undefined) {
    return REFUSED;
  }
  for (const value of values) {
    const decoded = decode(value, spec.encoding);
    const signature =
      decoded === undefined || spec.scheme === "ed25519" || spec.signatureFormat === "raw"
        ? decoded
        : derToRaw(decoded, CURVE_BYTES[spec.curve]);
    const algorithm =
      spec.scheme === "ed25519"
        ? { name: "Ed25519" }
        : { name: "ECDSA", hash: hashName(spec.hash) };
    if (
      signature !== undefined &&
      (await crypto.subtle.verify(algorithm, key, signature, Uint8Array.from(message)))
    ) {
      return { ok: true, secret: undefined, timestamp: await timestampOf(spec.timestamp, scope) };
    }
  }
  return REFUSED;
}

/** Whether a delivery is authentic by the spec's scheme. */
export function verifyDelivery(spec: Verify, context: VerifyContext): Promise<Verified> {
  switch (spec.scheme) {
    case "token":
      return verifyToken(spec, context);
    case "basic":
      return verifyBasic(spec, context);
    case "hmac":
      return verifyHmac(spec, context);
    case "jwt":
      return verifyJwt(spec, context);
  }
  return verifyAsymmetric(spec, context);
}
