import { constantTimeEqual, fromBase64Url, toBase64Url } from "../crypto";
import { recordOf, stringField } from "../object";
import { decode, digest, encode, hmac } from "./codec";
import type { Verify } from "./schema";
import { render, sourceText } from "./template";
import type { Verified, VerifyContext } from "./verify";

/**
 * JWT-signed requests: `Authorization: Bearer <JWT>` (or a detached JWS), checked against the
 * issuer's JWKS (RS256, ES256, EdDSA) or a shared HMAC key (HS256), then `iss`, `aud`, `exp` and
 * `nbf`, the claims that must equal a value of the delivery, and a claim that holds the body's
 * hash. The JWKS is cached per isolate for its `Cache-Control: max-age` (an hour without one),
 * and fetched again once when a token names a key it does not have.
 */

type JwtSpec = Extract<Verify, { readonly scheme: "jwt" }>;

const MS_PER_SECOND = 1000;
const DEFAULT_MAX_AGE_SECONDS = 3600;

/** The keys of a JWKS by its URL, kept between deliveries. */
export interface JwksCache {
  keys(
    url: string,
    openid: boolean,
    fetch: (request: Request) => Promise<Response>,
    now: number,
    fresh: boolean,
  ): Promise<readonly Record<string, unknown>[]>;
}

function maxAgeOf(response: Response): number {
  const match = /max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "");
  return (match === null ? DEFAULT_MAX_AGE_SECONDS : Number(match[1])) * MS_PER_SECOND;
}

async function fetchJson(
  url: string,
  fetch: (request: Request) => Promise<Response>,
): Promise<{ readonly body: Record<string, unknown>; readonly maxAge: number }> {
  const response = await fetch(new Request(url, { headers: { accept: "application/json" } }));
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
  return { body: recordOf(await response.json()), maxAge: maxAgeOf(response) };
}

/** A JWKS cache, for one isolate. */
export function jwksCache(): JwksCache {
  const cached = new Map<
    string,
    { readonly keys: Record<string, unknown>[]; readonly until: number }
  >();
  return {
    async keys(url, openid, fetch, now, fresh) {
      const known = cached.get(url);
      if (!fresh && known !== undefined && known.until > now) {
        return known.keys;
      }
      const config = openid ? await fetchJson(url, fetch) : undefined;
      const jwksUri = config === undefined ? url : stringField(config.body, "jwks_uri");
      const jwks = await fetchJson(jwksUri, fetch);
      const list: unknown = jwks.body["keys"];
      const keys = Array.isArray(list) ? list.map((each: unknown) => recordOf(each)) : [];
      cached.set(url, { keys, until: now + jwks.maxAge });
      return keys;
    },
  };
}

function jsonOf(part: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? recordOf(value)
      : undefined;
  } catch {
    return undefined;
  }
}

const IMPORTS = {
  RS256: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
  ES256: { name: "ECDSA", namedCurve: "P-256" },
  EdDSA: { name: "Ed25519" },
} as const;

const VERIFIES = {
  RS256: { name: "RSASSA-PKCS1-v1_5" },
  ES256: { name: "ECDSA", hash: "SHA-256" },
  EdDSA: { name: "Ed25519" },
} as const;

type AsymmetricAlg = keyof typeof IMPORTS;

/** The public fields of a JWK, as WebCrypto imports them. */
function publicJwk(key: Record<string, unknown>): {
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
  n?: string;
  e?: string;
} {
  const pick = (name: string): string | undefined => {
    const value = key[name];
    return typeof value === "string" ? value : undefined;
  };
  const [crv, x, y, n, e] = [pick("crv"), pick("x"), pick("y"), pick("n"), pick("e")];
  return {
    kty: String(key["kty"]),
    ...(crv === undefined ? {} : { crv }),
    ...(x === undefined ? {} : { x }),
    ...(y === undefined ? {} : { y }),
    ...(n === undefined ? {} : { n }),
    ...(e === undefined ? {} : { e }),
  };
}

/** Whether a JWK verifies the signature over the signing input. */
async function jwkVerifies(
  jwk: Record<string, unknown>,
  alg: AsymmetricAlg,
  signature: Uint8Array,
  input: Uint8Array,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("jwk", publicJwk(jwk), IMPORTS[alg], false, [
      "verify",
    ]);
    return await crypto.subtle.verify(
      VERIFIES[alg],
      key,
      Uint8Array.from(signature),
      Uint8Array.from(input),
    );
  } catch {
    return false;
  }
}

async function signatureVerifies(
  spec: JwtSpec,
  header: Record<string, unknown>,
  signature: Uint8Array,
  input: Uint8Array,
  context: VerifyContext,
): Promise<string | undefined | false> {
  const alg = spec.algorithms.find((each) => each === header["alg"]);
  if (alg === undefined) {
    return false;
  }
  if (alg === "HS256" || spec.key.kind === "secret") {
    if (alg !== "HS256" || spec.key.kind !== "secret") {
      return false;
    }
    const encoded = toBase64Url(signature);
    for (const secret of context.secrets) {
      const expected = toBase64Url(await hmac("sha256", new TextEncoder().encode(secret), input));
      if (constantTimeEqual(expected, encoded)) {
        return secret;
      }
    }
    return false;
  }
  const { url, openidConfiguration } = spec.key;
  const matching = async (fresh: boolean): Promise<Record<string, unknown>[]> => {
    try {
      const keys = await context.jwks.keys(
        url,
        openidConfiguration,
        context.fetch,
        context.now,
        fresh,
      );
      return keys.filter((key) => header["kid"] === undefined || key["kid"] === header["kid"]);
    } catch {
      // Keys that cannot be had verify nothing.
      return [];
    }
  };
  let keys = await matching(false);
  if (keys.length === 0) {
    // A key the cached set does not have: the issuer may have rotated it in since.
    keys = await matching(true);
  }
  for (const key of keys) {
    if (await jwkVerifies(key, alg, signature, input)) {
      return undefined;
    }
  }
  return false;
}

async function claimsHold(
  spec: JwtSpec,
  claims: Record<string, unknown>,
  context: VerifyContext,
): Promise<boolean> {
  const now = context.now / MS_PER_SECOND;
  const leeway = spec.leewaySeconds;
  const exp = claims["exp"];
  const nbf = claims["nbf"];
  if (typeof exp !== "number" || exp + leeway < now) {
    return false;
  }
  if (typeof nbf === "number" && nbf - leeway > now) {
    return false;
  }
  if (!spec.issuer.some((issuer) => issuer === claims["iss"])) {
    return false;
  }
  const given = claims["aud"];
  const audiences: unknown[] = Array.isArray(given) ? given : [given];
  const wanted: string[] = [];
  for (const each of spec.audience) {
    const rendered = await render(each, context.scope);
    if (rendered !== undefined) {
      wanted.push(rendered);
    }
  }
  if (!audiences.some((audience) => wanted.includes(String(audience)))) {
    return false;
  }
  for (const [claim, template] of Object.entries(spec.claims)) {
    const expected = await render(template, context.scope);
    if (expected === undefined || String(claims[claim]) !== expected) {
      return false;
    }
  }
  if (spec.bodyHash !== undefined) {
    const hash = encode(
      await digest(spec.bodyHash.algorithm, context.scope.body),
      spec.bodyHash.encoding,
    );
    return String(claims[spec.bodyHash.claim]) === hash;
  }
  return true;
}

const REFUSED: Verified = { ok: false };

/** Whether a delivery carries a valid JWT by the spec. */
export async function verifyJwt(spec: JwtSpec, context: VerifyContext): Promise<Verified> {
  const raw = await sourceText(spec.from, context.scope);
  if (raw === undefined || !raw.startsWith(spec.prefix)) {
    return REFUSED;
  }
  const parts = raw.slice(spec.prefix.length).trim().split(".");
  const [head = "", given = "", sig = ""] = parts;
  const payload = spec.detached ? toBase64Url(context.scope.body) : given;
  const header = jsonOf(head);
  // A detached JWS signs the body itself: it has no claims of its own to check.
  const claims = spec.detached ? {} : jsonOf(payload);
  const signature = decode(sig, "base64url");
  if (
    parts.length !== 3 ||
    header === undefined ||
    claims === undefined ||
    signature === undefined ||
    (spec.detached && given !== "")
  ) {
    return REFUSED;
  }
  const input = new TextEncoder().encode(`${head}.${payload}`);
  const verified = await signatureVerifies(spec, header, signature, input, context);
  if (verified === false || (!spec.detached && !(await claimsHold(spec, claims, context)))) {
    return REFUSED;
  }
  return { ok: true, secret: verified, timestamp: "none" };
}
