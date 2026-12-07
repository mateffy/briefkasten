import { describe, expect, it } from "vitest";
import { toBase64Url } from "../crypto";
import { digest, encode, hmac } from "./codec";
import { jwksCache, verifyJwt } from "./jwt";
import { Verify } from "./schema";
import type { Scope } from "./template";
import type { VerifyContext } from "./verify";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const SECONDS = NOW / 1000;
const BODY = '{"type":"message","serviceUrl":"https://smba.example/"}';

const b64 = (value: unknown): string =>
  toBase64Url(new TextEncoder().encode(JSON.stringify(value)));

type JwtSpec = Extract<Verify, { readonly scheme: "jwt" }>;

function jwtSpec(more: Record<string, unknown> = {}): JwtSpec {
  const parsed = Verify.parse({
    scheme: "jwt",
    key: { kind: "jwks", url: "https://login.example/keys" },
    algorithms: ["RS256", "ES256", "EdDSA"],
    issuer: ["https://api.example"],
    audience: ["{input:appId}"],
    claims: { serviceUrl: "{json:serviceUrl}" },
    ...more,
  });
  if (parsed.scheme !== "jwt") {
    throw new Error("a jwt spec");
  }
  return parsed;
}

const CLAIMS = {
  iss: "https://api.example",
  aud: "app-1",
  exp: SECONDS + 600,
  nbf: SECONDS - 10,
  serviceUrl: "https://smba.example/",
};

interface Pair {
  readonly jwk: Record<string, unknown>;
  sign(input: Uint8Array): Promise<Uint8Array>;
}

async function pair(alg: "RS256" | "ES256" | "EdDSA", kid: string): Promise<Pair> {
  const params =
    alg === "RS256"
      ? {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: Uint8Array.from([1, 0, 1]),
          hash: "SHA-256",
        }
      : alg === "ES256"
        ? { name: "ECDSA", namedCurve: "P-256" }
        : { name: "Ed25519" };
  const keys = await crypto.subtle.generateKey(params, true, ["sign", "verify"]);
  if (!("privateKey" in keys)) {
    throw new Error("a key pair");
  }
  const sign = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : params;
  return {
    jwk: { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid },
    sign: async (input) =>
      new Uint8Array(await crypto.subtle.sign(sign, keys.privateKey, Uint8Array.from(input))),
  };
}

async function token(
  signer: Pair,
  header: Record<string, unknown>,
  claims: unknown = CLAIMS,
): Promise<string> {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${toBase64Url(await signer.sign(new TextEncoder().encode(input)))}`;
}

function scope(authorization: string | undefined): Scope {
  return {
    method: "POST",
    url: "https://hooks.example/x",
    headers: new Headers(authorization === undefined ? {} : { authorization }),
    query: new URLSearchParams(),
    body: new TextEncoder().encode(BODY),
    json: JSON.parse(BODY),
    form: undefined,
    rest: "",
    pairs: new Map(),
    item: undefined,
    inputs: { appId: "app-1" },
    timestamp: undefined,
    hmac: undefined,
  };
}

/** A JWKS server: answers the keys it has now, and counts its calls. */
function server(keys: () => readonly Record<string, unknown>[]): {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    fetch: (request) => {
      calls.push(request.url);
      if (request.url.endsWith("/openid")) {
        return Promise.resolve(Response.json({ jwks_uri: "https://login.example/keys" }));
      }
      if (request.url.endsWith("/down")) {
        return Promise.resolve(new Response("no", { status: 503 }));
      }
      return Promise.resolve(
        Response.json({ keys: keys() }, { headers: { "cache-control": "public, max-age=600" } }),
      );
    },
  };
}

function context(
  authorization: string | undefined,
  fetch: VerifyContext["fetch"],
  secrets: string[] = [],
): VerifyContext {
  return { scope: scope(authorization), secrets, fetch, jwks: jwksCache(), now: NOW };
}

/** A server whose OpenID configuration names no JWKS, and whose JWKS lists no keys. */
const odd = (request: Request): Promise<Response> =>
  Promise.resolve(Response.json(request.url.endsWith("/openid") ? {} : { keys: "none" }));

describe("a JWT from a JWKS", () => {
  it("verifies RS256, ES256 and EdDSA tokens with the issuer's keys and checks the claims", async () => {
    for (const alg of ["RS256", "ES256", "EdDSA"] as const) {
      const signer = await pair(alg, `k-${alg}`);
      const jwks = server(() => [signer.jwk]);
      const jwt = await token(signer, { alg, kid: `k-${alg}` });
      expect(await verifyJwt(jwtSpec(), context(`Bearer ${jwt}`, jwks.fetch)), alg).toEqual({
        ok: true,
        secret: undefined,
        timestamp: "none",
      });
    }
  });

  it("refuses a token whose claims do not hold", async () => {
    const signer = await pair("RS256", "k1");
    const jwks = server(() => [signer.jwk]);
    const refused = async (claims: unknown, spec = jwtSpec()): Promise<boolean> =>
      !(
        await verifyJwt(
          spec,
          context(`Bearer ${await token(signer, { alg: "RS256", kid: "k1" }, claims)}`, jwks.fetch),
        )
      ).ok;
    expect(await refused({ ...CLAIMS, exp: SECONDS - 120 })).toBe(true);
    expect(await refused({ ...CLAIMS, exp: "soon" })).toBe(true);
    expect(await refused({ ...CLAIMS, nbf: SECONDS + 120 })).toBe(true);
    expect(await refused({ ...CLAIMS, iss: "https://evil.example" })).toBe(true);
    expect(await refused({ ...CLAIMS, aud: ["other", "another"] })).toBe(true);
    expect(await refused({ ...CLAIMS, serviceUrl: "https://evil.example/" })).toBe(true);
    expect(await refused({ ...CLAIMS, aud: ["other", "app-1"] })).toBe(false);
    expect(await refused({ ...CLAIMS, nbf: undefined })).toBe(false);
    expect(await refused(CLAIMS, jwtSpec({ audience: ["{input:none}"] }))).toBe(true);
    expect(await refused(CLAIMS, jwtSpec({ claims: { serviceUrl: "{input:none}" } }))).toBe(true);
    expect(await refused([1, 2])).toBe(true);
  });

  it("refuses what is not a token, an algorithm not allowed, and a key it does not have", async () => {
    const signer = await pair("RS256", "k1");
    const jwks = server(() => [signer.jwk]);
    const jwt = await token(signer, { alg: "RS256", kid: "k1" });
    const ok = async (authorization: string | undefined, spec = jwtSpec()): Promise<boolean> =>
      (await verifyJwt(spec, context(authorization, jwks.fetch))).ok;
    expect(await ok(undefined)).toBe(false);
    expect(await ok(jwt)).toBe(false);
    expect(await ok("Bearer a.b")).toBe(false);
    expect(await ok("Bearer !!.e30.x")).toBe(false);
    expect(await ok(`Bearer ${jwt}!`)).toBe(false);
    expect(await ok(`Bearer ${jwt}`, jwtSpec({ algorithms: ["ES256"] }))).toBe(false);
    expect(await ok(`Bearer ${await token(signer, { alg: "HS256", kid: "k1" })}`)).toBe(false);
    const stranger = await pair("RS256", "k1");
    expect(await ok(`Bearer ${await token(stranger, { alg: "RS256", kid: "k1" })}`)).toBe(false);
    const broken = server(() => [{ kty: "EC", kid: "k1", crv: "P-256", x: "bad" }]);
    expect((await verifyJwt(jwtSpec(), context(`Bearer ${jwt}`, broken.fetch))).ok).toBe(false);
  });

  it("caches the keys, fetches them again for a key it does not know, and follows an OpenID configuration", async () => {
    const first = await pair("RS256", "k1");
    const second = await pair("RS256", "k2");
    let keys = [first.jwk];
    const jwks = server(() => keys);
    const cache = jwksCache();
    const check = async (signer: Pair, kid: string, spec = jwtSpec()): Promise<boolean> =>
      (
        await verifyJwt(spec, {
          ...context(`Bearer ${await token(signer, { alg: "RS256", kid })}`, jwks.fetch),
          jwks: cache,
        })
      ).ok;
    expect(await check(first, "k1")).toBe(true);
    expect(await check(first, "k1")).toBe(true);
    expect(jwks.calls).toHaveLength(1);
    keys = [first.jwk, second.jwk];
    expect(await check(second, "k2")).toBe(true);
    expect(jwks.calls).toHaveLength(2);
    const openid = jwtSpec({
      key: { kind: "jwks", url: "https://login.example/openid", openidConfiguration: true },
    });
    expect(await check(first, "k1", openid)).toBe(true);
    expect(jwks.calls.slice(2)).toEqual([
      "https://login.example/openid",
      "https://login.example/keys",
    ]);
    const down = jwtSpec({ key: { kind: "jwks", url: "https://login.example/down" } });
    expect(await check(first, "k1", down)).toBe(false);
  });

  it("takes a JWKS without keys as none, and a key with no kid for any", async () => {
    const signer = await pair("RS256", "k1");
    const { kid: _kid, ...anonymous } = signer.jwk;
    const empty = server(() => []);
    const jwt = await token(signer, { alg: "RS256" });
    expect((await verifyJwt(jwtSpec(), context(`Bearer ${jwt}`, empty.fetch))).ok).toBe(false);
    const any = server(() => [anonymous]);
    expect((await verifyJwt(jwtSpec(), context(`Bearer ${jwt}`, any.fetch))).ok).toBe(true);
    expect((await verifyJwt(jwtSpec(), context(`Bearer ${jwt}`, odd))).ok).toBe(false);
    const openid = jwtSpec({
      key: { kind: "jwks", url: "https://login.example/openid", openidConfiguration: true },
    });
    await expect(verifyJwt(openid, context(`Bearer ${jwt}`, odd))).resolves.toEqual({ ok: false });
  });
});

describe("a JWT with a shared secret", () => {
  async function hs256(
    secret: string,
    claims: unknown,
    header: unknown = { alg: "HS256" },
  ): Promise<string> {
    const input = `${b64(header)}.${b64(claims)}`;
    const signature = await hmac(
      "sha256",
      new TextEncoder().encode(secret),
      new TextEncoder().encode(input),
    );
    return `${input}.${toBase64Url(signature)}`;
  }

  it("verifies HS256 with any live secret, and a claim that holds the body's hash", async () => {
    const hash = encode(await digest("sha256", new TextEncoder().encode(BODY)), "hex");
    const spec = jwtSpec({
      key: { kind: "secret" },
      algorithms: ["HS256"],
      claims: {},
      bodyHash: { claim: "sha256", algorithm: "sha256", encoding: "hex" },
      from: { header: "x-webhook-signature" },
      prefix: "",
    });
    const verify = (jwt: string, secrets: string[]) =>
      verifyJwt(spec, {
        ...context(undefined, () => Promise.reject(new Error("no")), secrets),
        scope: { ...scope(undefined), headers: new Headers({ "x-webhook-signature": jwt }) },
      });
    const good = await hs256("jws-secret", { ...CLAIMS, sha256: hash });
    expect(await verify(good, ["newer", "jws-secret"])).toEqual({
      ok: true,
      secret: "jws-secret",
      timestamp: "none",
    });
    expect((await verify(good, ["other"])).ok).toBe(false);
    expect(
      (await verify(await hs256("jws-secret", { ...CLAIMS, sha256: "0" }), ["jws-secret"])).ok,
    ).toBe(false);
    expect(
      (await verify(await hs256("jws-secret", CLAIMS, { alg: "RS256" }), ["jws-secret"])).ok,
    ).toBe(false);
  });

  it("refuses HS256 when the key is a JWKS", async () => {
    const jwt = await hs256("s", CLAIMS);
    const spec = jwtSpec({ algorithms: ["HS256"] });
    expect(
      (
        await verifyJwt(
          spec,
          context(`Bearer ${jwt}`, () => Promise.reject(new Error("no")), ["s"]),
        )
      ).ok,
    ).toBe(false);
  });
});

describe("a detached JWS", () => {
  it("signs the body itself, with no claims of its own", async () => {
    const signer = await pair("EdDSA", "k1");
    const jwks = server(() => [signer.jwk]);
    const head = b64({ alg: "EdDSA", kid: "k1" });
    const signature = await signer.sign(
      new TextEncoder().encode(`${head}.${toBase64Url(new TextEncoder().encode(BODY))}`),
    );
    const spec = jwtSpec({ detached: true, from: { header: "x-neon-signature" }, prefix: "" });
    const verify = async (value: string): Promise<boolean> =>
      (
        await verifyJwt(spec, {
          ...context(undefined, jwks.fetch),
          scope: { ...scope(undefined), headers: new Headers({ "x-neon-signature": value }) },
        })
      ).ok;
    expect(await verify(`${head}..${toBase64Url(signature)}`)).toBe(true);
    expect(await verify(`${head}.${b64(CLAIMS)}.${toBase64Url(signature)}`)).toBe(false);
  });
});
