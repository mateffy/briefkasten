import { describe, expect, it } from "vitest";
import { encode, hmac } from "./codec";
import { jwksCache } from "./jwt";
import { Verify } from "./schema";
import type { Scope } from "./template";
import { derToRaw, signaturesOf, timestampOf, verifyDelivery, type VerifyContext } from "./verify";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const SECRET = "s3cret-signing-key";
const BODY = '{"type":"invoice.paid"}';

function scope(headers: Record<string, string>, more: Partial<Scope> = {}): Scope {
  return {
    method: "POST",
    url: "https://hooks.example/hooks/x",
    headers: new Headers(headers),
    query: new URLSearchParams(),
    body: new TextEncoder().encode(BODY),
    json: JSON.parse(BODY),
    form: undefined,
    rest: "",
    pairs: new Map(),
    item: undefined,
    inputs: {},
    timestamp: undefined,
    hmac: undefined,
    ...more,
  };
}

function context(
  headers: Record<string, string>,
  more: Partial<Scope> = {},
  secrets = [SECRET],
): VerifyContext {
  return {
    scope: scope(headers, more),
    secrets,
    fetch: () => Promise.reject(new Error("no fetch")),
    jwks: jwksCache(),
    now: NOW,
  };
}

async function hex(message: string, secret = SECRET): Promise<string> {
  return encode(
    await hmac("sha256", new TextEncoder().encode(secret), new TextEncoder().encode(message)),
    "hex",
  );
}

describe("signatures", () => {
  it("read plain and pairs formats", async () => {
    const each = scope({ a: "sha256=abc", b: "t=1, v1=x,v1=y,v0=z,bad" });
    expect(
      await signaturesOf(
        { from: { header: "a" }, format: { kind: "plain", prefix: "sha256=" } },
        each,
      ),
    ).toEqual({
      values: ["abc"],
      pairs: new Map(),
    });
    expect(
      (
        await signaturesOf(
          { from: { header: "a" }, format: { kind: "plain", prefix: "sha1=" } },
          each,
        )
      ).values,
    ).toEqual([]);
    expect(
      await signaturesOf(
        {
          from: { header: "b" },
          format: { kind: "pairs", separator: ",", assign: "=", signatureKey: "v1" },
        },
        each,
      ),
    ).toEqual({
      values: ["x", "y"],
      pairs: new Map([
        ["t", "1"],
        ["v1", "x"],
        ["v0", "z"],
      ]),
    });
    expect(
      (
        await signaturesOf(
          { from: { header: "none" }, format: { kind: "plain", prefix: "" } },
          each,
        )
      ).values,
    ).toEqual([]);
  });

  it("read a timestamp in seconds, milliseconds or ISO, or say it does not read", async () => {
    const each = scope({
      s: "1700000000",
      ms: "1700000000000",
      iso: "2026-12-06T12:00:00Z",
      bad: "soon",
    });
    const at = (from: string, unit: "s" | "ms" | "iso", required = true) =>
      timestampOf({ from: { header: from }, unit, toleranceSeconds: 300, required }, each);
    expect(await at("s", "s")).toBe(1_700_000_000_000);
    expect(await at("ms", "ms")).toBe(1_700_000_000_000);
    expect(await at("iso", "iso")).toBe(NOW);
    expect(await at("bad", "iso")).toBe("invalid");
    expect(await at("bad", "s")).toBe("invalid");
    expect(await at("none", "s")).toBe("invalid");
    expect(await at("none", "s", false)).toBe("none");
    expect(await at("bad", "s", false)).toBe("none");
    expect(await timestampOf(undefined, each)).toBe("none");
  });

  it("read DER ECDSA signatures as raw, refusing what is not DER", () => {
    const der = Uint8Array.from([0x30, 0x08, 0x02, 0x02, 0x00, 0x81, 0x02, 0x02, 0x01, 0x02]);
    expect([...(derToRaw(der, 2) ?? [])]).toEqual([0x00, 0x81, 0x01, 0x02]);
    // DER pads an integer whose top bit is set with a zero byte, which the raw form drops.
    const padded = Uint8Array.from([0x30, 0x07, 0x02, 0x02, 0x00, 0x81, 0x02, 0x01, 0x02]);
    expect([...(derToRaw(padded, 1) ?? [])]).toEqual([0x81, 0x02]);
    expect(derToRaw(Uint8Array.from([0x31, 0x00]), 2)).toBeUndefined();
    expect(derToRaw(Uint8Array.from([0x30, 0x03, 0x03, 0x01, 0x01]), 2)).toBeUndefined();
    expect(
      derToRaw(Uint8Array.from([0x30, 0x05, 0x02, 0x03, 0x01, 0x02, 0x03]), 2),
    ).toBeUndefined();
    expect(derToRaw(Uint8Array.from([0x30, 0x04, 0x02, 0x01, 0x01, 0x00]), 2)).toBeUndefined();
    expect(derToRaw(Uint8Array.from([0x30, 0x04, 0x02, 0x05, 0x01, 0x02]), 2)).toBeUndefined();
    expect(
      derToRaw(Uint8Array.from([0x30, 0x07, 0x02, 0x01, 0x01, 0x02, 0x01, 0x02, 0x00]), 2),
    ).toBeUndefined();
  });
});

describe("a JWT", () => {
  it("is verified by its scheme", async () => {
    const jwt = Verify.parse({
      scheme: "jwt",
      key: { kind: "secret" },
      algorithms: ["HS256"],
      issuer: ["acme"],
      audience: ["acme"],
    });
    expect((await verifyDelivery(jwt, context({}))).ok).toBe(false);
  });
});

/** The `authorization` header of HTTP basic auth for a `user:password` pair. */
const auth = (pair: string): Record<string, string> => ({
  authorization: `Basic ${btoa(pair)}`,
});

describe("token and basic", () => {
  const token = Verify.parse({
    scheme: "token",
    in: [{ from: { header: "authorization" }, prefix: "Bearer " }, { from: { header: "x-token" } }],
  });

  it("take the first place the token is, with its prefix", async () => {
    expect(await verifyDelivery(token, context({ authorization: `Bearer ${SECRET} ` }))).toEqual({
      ok: true,
      secret: SECRET,
      timestamp: "none",
    });
    expect(
      (await verifyDelivery(token, context({ authorization: "Basic x", "x-token": SECRET }))).ok,
    ).toBe(true);
    expect(
      (await verifyDelivery(token, context({ authorization: "Bearer wrong", "x-token": SECRET })))
        .ok,
    ).toBe(false);
    expect((await verifyDelivery(token, context({}))).ok).toBe(false);
    expect(
      (await verifyDelivery(token, context({ "x-token": "old" }, {}, [SECRET, "old"]))).ok,
    ).toBe(true);
  });

  it("take a username and a secret as the password", async () => {
    const basic = Verify.parse({ scheme: "basic", username: "{input:user}" });
    expect(
      (await verifyDelivery(basic, context(auth(`acme:${SECRET}`), { inputs: { user: "acme" } })))
        .ok,
    ).toBe(true);
    expect(
      (await verifyDelivery(basic, context(auth(`other:${SECRET}`), { inputs: { user: "acme" } })))
        .ok,
    ).toBe(false);
    expect(
      (await verifyDelivery(basic, context(auth("acme:wrong"), { inputs: { user: "acme" } }))).ok,
    ).toBe(false);
    expect(
      (await verifyDelivery(basic, context(auth("no-colon"), { inputs: { user: "acme" } }))).ok,
    ).toBe(false);
    expect((await verifyDelivery(basic, context(auth(`acme:${SECRET}`)))).ok).toBe(false);
    expect(
      (
        await verifyDelivery(
          basic,
          context({ authorization: "Bearer x" }, { inputs: { user: "acme" } }),
        )
      ).ok,
    ).toBe(false);
    expect((await verifyDelivery(basic, context({}, { inputs: { user: "acme" } }))).ok).toBe(false);
  });
});

describe("hmac", () => {
  it("verifies the body with any live secret, every signature compared", async () => {
    const spec = Verify.parse({
      scheme: "hmac",
      signature: { from: { header: "x-sig" }, format: { kind: "plain", prefix: "sha256=" } },
    });
    const signed = `sha256=${await hex(BODY)}`;
    expect(await verifyDelivery(spec, context({ "x-sig": signed }))).toEqual({
      ok: true,
      secret: SECRET,
      timestamp: "none",
    });
    expect(
      (await verifyDelivery(spec, context({ "x-sig": signed }, {}, ["newer", SECRET]))).ok,
    ).toBe(true);
    expect((await verifyDelivery(spec, context({ "x-sig": signed }, {}, ["other"]))).ok).toBe(
      false,
    );
    expect((await verifyDelivery(spec, context({}))).ok).toBe(false);
  });

  it("verifies a signed template with the pairs' timestamp, and skips a secret that is no key", async () => {
    const spec = Verify.parse({
      scheme: "hmac",
      key: "hex",
      signature: {
        from: { header: "stripe-signature" },
        format: { kind: "pairs", signatureKey: "v1" },
      },
      signed: "{pair:t}.{body}",
      timestamp: { from: { template: "{pair:t}" } },
    });
    const key = "0a0b0c0d";
    const t = String(NOW / 1000);
    const signature = encode(
      await hmac(
        "sha256",
        Uint8Array.from([10, 11, 12, 13]),
        new TextEncoder().encode(`${t}.${BODY}`),
      ),
      "hex",
    );
    expect(
      await verifyDelivery(
        spec,
        context({ "stripe-signature": `t=${t},v1=bad,v1=${signature}` }, {}, ["not hex", key]),
      ),
    ).toEqual({ ok: true, secret: key, timestamp: NOW });
    // A template that reads something missing signs nothing.
    const missing = Verify.parse({ ...spec, signed: "{json:missing}.{body}" });
    expect(
      (
        await verifyDelivery(
          missing,
          context({ "stripe-signature": `t=${t},v1=${signature}` }, {}, [key]),
        )
      ).ok,
    ).toBe(false);
  });
});

async function ed25519Pair(): Promise<{
  readonly publicHex: string;
  readonly sign: (text: string) => Promise<string>;
}> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) {
    throw new Error("a key pair");
  }
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    publicHex: encode(raw, "hex"),
    sign: async (text) =>
      encode(
        new Uint8Array(
          await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(text)),
        ),
        "hex",
      ),
  };
}

describe("ed25519", () => {
  it("verifies the provider's signature with its public key", async () => {
    const pair = await ed25519Pair();
    const spec = Verify.parse({
      scheme: "ed25519",
      publicKey: "{input:publicKey}",
      signature: { from: { header: "x-signature-ed25519" } },
      signed: "{header:x-signature-timestamp}{body}",
      timestamp: { from: { header: "x-signature-timestamp" } },
    });
    const t = String(NOW / 1000);
    const headers = {
      "x-signature-ed25519": await pair.sign(`${t}${BODY}`),
      "x-signature-timestamp": t,
    };
    expect(
      await verifyDelivery(spec, context(headers, { inputs: { publicKey: pair.publicHex } })),
    ).toEqual({
      ok: true,
      secret: undefined,
      timestamp: NOW,
    });
    const other = await ed25519Pair();
    expect(
      (await verifyDelivery(spec, context(headers, { inputs: { publicKey: other.publicHex } }))).ok,
    ).toBe(false);
    expect((await verifyDelivery(spec, context(headers, { inputs: { publicKey: "zz" } }))).ok).toBe(
      false,
    );
    expect(
      (await verifyDelivery(spec, context(headers, { inputs: { publicKey: "abcd" } }))).ok,
    ).toBe(false);
    expect(
      (
        await verifyDelivery(
          spec,
          context(
            { ...headers, "x-signature-ed25519": "zz" },
            { inputs: { publicKey: pair.publicHex } },
          ),
        )
      ).ok,
    ).toBe(false);
    expect((await verifyDelivery(spec, context(headers))).ok).toBe(false);
  });
});

/** One half of a raw ECDSA signature as a DER integer's bytes: a leading 0 when its top bit is set. */
const integer = (half: Uint8Array): number[] =>
  half[0] !== undefined && half[0] >= 0x80 ? [0, ...half] : [...half];

describe("ecdsa", () => {
  it("verifies a DER signature with an SPKI public key, base64 or PEM", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    if (!("privateKey" in pair)) {
      throw new Error("a key pair");
    }
    const spki = encode(
      new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)),
      "base64",
    );
    const t = String(NOW / 1000);
    const raw = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        new TextEncoder().encode(`${t}${BODY}`),
      ),
    );
    const r = integer(raw.subarray(0, 32));
    const s = integer(raw.subarray(32));
    const der = Uint8Array.from([
      0x30,
      r.length + s.length + 4,
      0x02,
      r.length,
      ...r,
      0x02,
      s.length,
      ...s,
    ]);
    const base = {
      scheme: "ecdsa",
      publicKey: "{input:key}",
      signature: { from: { header: "x-sig" } },
      signed: "{header:x-ts}{body}",
    } as const;
    const headers = { "x-sig": encode(der, "base64"), "x-ts": t };
    expect(
      (await verifyDelivery(Verify.parse(base), context(headers, { inputs: { key: spki } }))).ok,
    ).toBe(true);
    const pem = `-----BEGIN PUBLIC KEY-----\n${spki}\n-----END PUBLIC KEY-----`;
    expect(
      (
        await verifyDelivery(
          Verify.parse({ ...base, publicKeyFormat: "pem" }),
          context(headers, { inputs: { key: pem } }),
        )
      ).ok,
    ).toBe(true);
    const rawSpec = Verify.parse({ ...base, signatureFormat: "raw" });
    expect(
      (
        await verifyDelivery(
          rawSpec,
          context({ ...headers, "x-sig": encode(raw, "base64") }, { inputs: { key: spki } }),
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await verifyDelivery(
          Verify.parse(base),
          context({ ...headers, "x-sig": encode(raw, "base64") }, { inputs: { key: spki } }),
        )
      ).ok,
    ).toBe(false);
  });
});

describe("standard webhooks", () => {
  const WHSEC = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const SIGNED = {
    "svix-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
    "svix-timestamp": "1614265330",
    "svix-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
  };
  const body = { body: new TextEncoder().encode('{"test": 2432232314}') };

  it("verifies v1 with the source's secrets under the headers the spec names, leaving the timestamp to the engine", async () => {
    const either = Verify.parse({ scheme: "standard-webhooks", headers: "either" });
    expect(await verifyDelivery(either, context(SIGNED, body, ["whsec_other", WHSEC]))).toEqual({
      ok: true,
      secret: WHSEC,
      timestamp: 1_614_265_330_000,
    });
    const webhook = Verify.parse({ scheme: "standard-webhooks" });
    expect(await verifyDelivery(webhook, context(SIGNED, body, [WHSEC]))).toEqual({ ok: false });
    expect(
      await verifyDelivery(webhook, context({ ...SIGNED, "webhook-id": "" }, body, [WHSEC])),
    ).toEqual({ ok: false });
  });

  it("verifies v2a with the public keys and endpoint id the inputs give", async () => {
    const spec = Verify.parse({
      scheme: "standard-webhooks",
      publicKeys: "{input:publicKeys}",
      endpointId: "{input:endpointId}",
    });
    const headers = {
      "webhook-id": "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W",
      "webhook-timestamp": "1674087231",
      "webhook-signature":
        "v2a,kG9XaxZjAEpKB8KeQQb5G1Xp73YH5Rf5gxoWe7cg1kYMiyspdtZXe9w+dAwKeOurAwxfqmlOG/QR4m9s37DzAg==",
    };
    const more = {
      body: new TextEncoder().encode(
        '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}',
      ),
      inputs: {
        publicKeys: "whpk_other, whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=",
        endpointId: "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb",
      },
    };
    expect(await verifyDelivery(spec, context(headers, more, []))).toEqual({
      ok: true,
      secret: undefined,
      timestamp: 1_674_087_231_000,
    });
    const keyless = Verify.parse({ scheme: "standard-webhooks" });
    expect(await verifyDelivery(keyless, context(headers, more, []))).toEqual({ ok: false });
    const unset = Verify.parse({ scheme: "standard-webhooks", publicKeys: "{input:none}" });
    expect(await verifyDelivery(unset, context(headers, more, []))).toEqual({ ok: false });
  });
});
