import { describe, expect, it } from "vitest";
import { canonicalJson, toBase64Url } from "./crypto";
import { ConfigEnvelope, tenantOfDesired, verifyEnvelope, type DesiredConfig } from "./desired";
import { BriefkastenError } from "./errors";
import { NO_LIMITS } from "./model";

const config: DesiredConfig = {
  schema: 2,
  tenant: "acme",
  version: 3,
  issuedAt: "2026-12-01T00:00:00Z",
  status: "active",
  plan: "free",
  limits: NO_LIMITS,
  projects: [
    {
      name: "web",
      sources: [
        {
          name: "gh",
          adapter: "github",
          options: { repos: [] },
          secrets: [{ value: "whsec", expiresAt: null }],
        },
      ],
      routes: [{ match: { event: "push" }, to: ["ci"] }],
    },
  ],
  subscribers: [
    { id: "s1", name: "ci", project: "web", tokenSha256: "b".repeat(64), filters: ["web:**"] },
  ],
};

async function signed(): Promise<{
  readonly envelope: ConfigEnvelope;
  readonly keys: Record<string, string>;
}> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) {
    throw new Error("no key pair");
  }
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const value = toBase64Url(
    new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        pair.privateKey,
        new TextEncoder().encode(canonicalJson(config)),
      ),
    ),
  );
  return {
    envelope: ConfigEnvelope.parse({ config, signature: { alg: "Ed25519", keyId: "k1", value } }),
    keys: { k1: toBase64Url(raw) },
  };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof BriefkastenError ? `${error.code}: ${error.message}` : "other";
  }
  return "none";
}

describe("verifyEnvelope", () => {
  it("answers the config of a correctly signed envelope", async () => {
    const { envelope, keys } = await signed();
    expect(await verifyEnvelope(envelope, keys)).toEqual(config);
  });

  it("refuses an unknown key and a signature that does not verify", async () => {
    const { envelope, keys } = await signed();
    expect(await refusal(verifyEnvelope(envelope, {}))).toBe(
      "bad_signature: unknown signing key k1",
    );
    const tampered = { ...envelope, config: { ...envelope.config, version: 4 } };
    expect(await refusal(verifyEnvelope(tampered, keys))).toBe(
      "bad_signature: the config's signature does not verify",
    );
  });
});

describe("tenantOfDesired", () => {
  it("turns projects into keyed shapes and subscribers into subscribe tokens", () => {
    const tenant = tenantOfDesired(config);
    expect(tenant).toEqual({
      name: "acme",
      status: "active",
      plan: "free",
      limits: NO_LIMITS,
      version: 3,
      owners: [],
      projects: {
        default: { sources: {}, routes: [] },
        web: {
          sources: {
            gh: {
              adapter: "github",
              options: { repos: [] },
              secrets: [{ value: "whsec", expiresAt: null }],
            },
          },
          routes: [{ match: { event: "push" }, to: ["ci"] }],
        },
      },
      tokens: {
        ci: {
          scope: "subscribe",
          project: "web",
          filters: ["web:**"],
          tokenSha256: "b".repeat(64),
          createdAt: "2026-12-01T00:00:00Z",
        },
      },
    });
  });
});
