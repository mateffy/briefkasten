import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  WEBHOOK_HEADERS,
  asymmetricSignature,
  challengeResponse,
  newChallenge,
  newWebhookKeyPair,
  newWebhookSecret,
  publicKeyBytes,
  publicKeyOf,
  secretBytes,
  secretKeyBytes,
  signWebhook,
  symmetricSignature,
  validEndpointId,
  verifyChallengeResponse,
  verifyWebhook,
  verifyWebhookValues,
} from "./standard-webhooks";

/** The spec's test vectors, the one file every runtime and SDK is checked against. */
const VECTORS: Vectors = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "../../briefkasten-conformance/vectors/standard-webhooks.json"),
    "utf8",
  ),
);

interface Vectors {
  readonly toleranceSeconds: number;
  readonly sign: readonly (
    | {
        readonly title: string;
        readonly kind: "symmetric";
        readonly secret: string;
        readonly id: string;
        readonly timestamp: number;
        readonly payload: string;
        readonly signature: string;
      }
    | {
        readonly title: string;
        readonly kind: "asymmetric";
        readonly secretKey: string;
        readonly publicKey: string;
        readonly endpointId: string;
        readonly id: string;
        readonly timestamp: number;
        readonly payload: string;
        readonly signature: string;
      }
  )[];
  readonly verify: readonly {
    readonly title: string;
    readonly secrets?: readonly string[];
    readonly publicKeys?: readonly string[];
    readonly endpointId?: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly payload: string;
    readonly now: number;
    readonly valid: boolean;
    readonly error?: string;
  }[];
  readonly keys: readonly {
    readonly title: string;
    readonly key: string;
    readonly kind: "whsec" | "whpk" | "whsk";
    readonly valid: boolean;
  }[];
  readonly endpointIds: readonly { readonly endpointId: string; readonly valid: boolean }[];
  readonly challenge: readonly (
    | {
        readonly title: string;
        readonly kind: "symmetric";
        readonly secret: string;
        readonly challenge: string;
        readonly response: string;
      }
    | {
        readonly title: string;
        readonly kind: "asymmetric";
        readonly publicKey: string;
        readonly endpointId: string;
        readonly challenge: string;
        readonly response: string;
      }
  )[];
  readonly challengeChecks: readonly {
    readonly title: string;
    readonly secret: string;
    readonly challenge: string;
    readonly header: string;
    readonly valid: boolean;
  }[];
}

const MS = 1000;
const fixed = (byte: number) => (size: number) => new Uint8Array(size).fill(byte);

describe("the spec's vectors", () => {
  it.each(VECTORS.sign)("signs $title", async (vector) => {
    const signature =
      vector.kind === "symmetric"
        ? await symmetricSignature(vector.secret, vector.id, vector.timestamp, vector.payload)
        : await asymmetricSignature(
            vector.secretKey,
            vector.endpointId,
            vector.id,
            vector.timestamp,
            vector.payload,
          );
    expect(signature).toBe(vector.signature);
    if (vector.kind === "asymmetric") {
      expect(await publicKeyOf(vector.secretKey)).toBe(vector.publicKey);
    }
  });

  it.each(VECTORS.verify)("verifies: $title", async (vector) => {
    const verified = await verifyWebhook(vector.headers, vector.payload, {
      secrets: vector.secrets,
      publicKeys: vector.publicKeys,
      endpointId: vector.endpointId,
      now: vector.now * MS,
    });
    expect(verified.ok ? "valid" : verified.error).toBe(vector.valid ? "valid" : vector.error);
  });

  it.each(VECTORS.keys)("reads keys: $title", (vector) => {
    const read =
      vector.kind === "whsec"
        ? secretBytes(vector.key)
        : vector.kind === "whpk"
          ? publicKeyBytes(vector.key)
          : secretKeyBytes(vector.key);
    expect(read !== undefined).toBe(vector.valid);
  });

  it.each(VECTORS.endpointIds)("takes the endpoint id '$endpointId': $valid", (vector) => {
    expect(validEndpointId(vector.endpointId)).toBe(vector.valid);
  });

  it.each(VECTORS.challenge)("answers a challenge: $title", async (vector) => {
    const key =
      vector.kind === "symmetric"
        ? { secret: vector.secret }
        : { publicKey: vector.publicKey, endpointId: vector.endpointId };
    expect(await challengeResponse(key, vector.challenge)).toBe(vector.response);
  });

  it.each(VECTORS.challengeChecks)("checks a challenge response: $title", async (vector) => {
    expect(
      await verifyChallengeResponse([{ secret: vector.secret }], vector.challenge, vector.header),
    ).toBe(vector.valid);
  });

  it("has the spec's tolerance as the default", async () => {
    const [vector] = VECTORS.verify;
    const late = (vector?.now ?? 0) + VECTORS.toleranceSeconds + 1;
    expect(
      await verifyWebhook(vector?.headers ?? {}, vector?.payload ?? "", {
        secrets: vector?.secrets,
        now: late * MS,
      }),
    ).toEqual({ ok: false, error: "too_old" });
  });
});

describe("signWebhook", () => {
  it("signs with every active secret and secret key, which verifies with any one of them", async () => {
    const old = newWebhookSecret(fixed(1));
    const fresh = newWebhookSecret(fixed(2));
    const pair = await newWebhookKeyPair(fixed(3));
    const message = { id: "msg_acme1", timestamp: 1_796_558_400, payload: '{"type":"a.b"}' };
    const headers = await signWebhook(
      { secrets: [fresh, old], secretKeys: [pair.secretKey], endpointId: "ep_acme" },
      message,
    );
    expect(headers[WEBHOOK_HEADERS.id]).toBe("msg_acme1");
    expect(headers[WEBHOOK_HEADERS.timestamp]).toBe("1796558400");
    expect(
      headers[WEBHOOK_HEADERS.signature]?.split(" ").map((each) => each.split(",")[0]),
    ).toEqual(["v1", "v1", "v2a"]);
    const now = message.timestamp * MS;
    for (const verifying of [
      { secrets: [old] },
      { secrets: [fresh] },
      { publicKeys: [pair.publicKey], endpointId: "ep_acme" },
    ]) {
      expect(
        await verifyWebhook(new Headers(headers), message.payload, { ...verifying, now }),
      ).toMatchObject({
        ok: true,
        id: "msg_acme1",
        timestamp: message.timestamp,
      });
    }
    expect(await verifyWebhook(headers, message.payload, { secrets: [old], now })).toMatchObject({
      secret: old,
    });
  });

  it("refuses to sign with nothing, with a key that does not read, or for an endpoint id with a dot", async () => {
    const message = { id: "m", timestamp: 1, payload: new Uint8Array() };
    await expect(signWebhook({}, message)).rejects.toThrow(/needs a secret/);
    await expect(signWebhook({ secrets: ["whsec_"] }, message)).rejects.toThrow(/not a Standard/);
    await expect(signWebhook({ secretKeys: ["whsk_"], endpointId: "ep" }, message)).rejects.toThrow(
      /secret key/,
    );
    const pair = await newWebhookKeyPair(fixed(4));
    await expect(
      signWebhook({ secretKeys: [pair.secretKey], endpointId: "ep.a" }, message),
    ).rejects.toThrow(/endpoint id/);
    await expect(signWebhook({ secretKeys: [pair.secretKey] }, message)).rejects.toThrow(
      /endpoint id/,
    );
  });
});

describe("verifyWebhookValues", () => {
  it("checks no timestamp with a tolerance of null, and skips keys that do not read", async () => {
    const [vector] = VECTORS.verify;
    const values = {
      id: vector?.headers["webhook-id"],
      timestamp: vector?.headers["webhook-timestamp"],
      signature: vector?.headers["webhook-signature"],
    };
    expect(
      await verifyWebhookValues(values, vector?.payload ?? "", {
        secrets: ["whsec_", ...(vector?.secrets ?? [])],
        publicKeys: ["whpk_"],
        toleranceSeconds: null,
      }),
    ).toMatchObject({ ok: true });
  });

  it("verifies against the clock by default, and a v2a signature needs a usable endpoint id", async () => {
    const pair = await newWebhookKeyPair(fixed(5));
    const timestamp = Math.floor(Date.now() / MS);
    const headers = await signWebhook(
      { secretKeys: [pair.secretKey], endpointId: "ep_acme" },
      { id: "m", timestamp, payload: "{}" },
    );
    expect(
      await verifyWebhook(headers, "{}", {
        publicKeys: ["whpk_", pair.publicKey],
        endpointId: "ep_acme",
      }),
    ).toMatchObject({ ok: true });
    for (const endpointId of [undefined, "ep.acme"]) {
      expect(
        await verifyWebhook(headers, "{}", { publicKeys: [pair.publicKey], endpointId }),
      ).toEqual({ ok: false, error: "no_match" });
    }
    expect(await verifyWebhook({ ...headers, "webhook-id": "" }, "{}", {})).toEqual({
      ok: false,
      error: "missing_headers",
    });
  });
});

describe("endpoint verification", () => {
  it("refuses a key that does not read, and passes a response by any of the endpoint's keys", async () => {
    await expect(challengeResponse({ secret: "whsec_" }, "c")).rejects.toThrow(/not a Standard/);
    await expect(challengeResponse({ publicKey: "whpk_", endpointId: "ep" }, "c")).rejects.toThrow(
      /not a Standard/,
    );
    const pair = await newWebhookKeyPair(fixed(6));
    await expect(
      challengeResponse({ publicKey: pair.publicKey, endpointId: "ep.a" }, "c"),
    ).rejects.toThrow(/not a Standard/);
    const old = newWebhookSecret(fixed(7));
    const fresh = newWebhookSecret(fixed(8));
    const challenge = newChallenge(fixed(9));
    expect(challenge).toBe(btoa(String.fromCharCode(...new Uint8Array(32).fill(9))));
    const header = await challengeResponse({ secret: old }, challenge);
    expect(
      await verifyChallengeResponse(
        [{ secret: "whsec_" }, { secret: fresh }, { secret: old }],
        challenge,
        header,
      ),
    ).toBe(true);
    expect(await verifyChallengeResponse([{ secret: fresh }], challenge, header)).toBe(false);
  });
});
