import { describe, expect, it } from "vitest";
import { PUSH_DELIVERY } from "./endpoint";
import type { SecretResolver } from "./secret-document";
import { newWebhookKeyPair } from "./standard-webhooks";
import {
  TokenDocument,
  endpointIdOf,
  endpointSettingsOf,
  tokensOf as readTokens,
} from "./token-document";

/** Resolves `{ $env: X }` to `env:X`, `{ $secret: k }` to `secret:k`, a value to itself. */
const resolve: SecretResolver = (value) =>
  Promise.resolve(
    typeof value === "string"
      ? value
      : "$env" in value
        ? `env:${value.$env}`
        : `secret:${value.$secret}`,
  );

const tokensOf = (tokens: Record<string, unknown>) =>
  readTokens(
    Object.fromEntries(
      Object.entries(tokens).map(([name, token]) => [name, TokenDocument.parse(token)]),
    ),
    resolve,
  );

describe("a file's tokens", () => {
  it("reads a push subscriber's endpoint and its secrets, with the push default policy", async () => {
    const tokens = await tokensOf({
      hooks: {
        scope: "subscribe",
        token: "h",
        endpoint: {
          url: "https://app.example.com/hook",
          secrets: [{ $env: "HOOK" }, { value: "old", expiresAt: "2026-12-07T00:00:00.000Z" }],
        },
      },
      named: {
        scope: "subscribe",
        token: "n",
        endpoint: { id: "ep_named", url: "https://app.example.com/n", secrets: ["s"] },
      },
    });
    expect(tokens["hooks"]?.delivery).toEqual(PUSH_DELIVERY);
    expect(tokens["hooks"]?.endpoint).toEqual({
      id: "ep_hooks",
      url: "https://app.example.com/hook",
      secrets: [
        { value: "env:HOOK", expiresAt: null },
        { value: "old", expiresAt: "2026-12-07T00:00:00.000Z" },
      ],
    });
    expect(tokens["named"]?.endpoint?.id).toBe("ep_named");
    await expect(
      tokensOf({
        hooks: {
          scope: "subscribe",
          token: "h",
          delivery: { mode: "all" },
          endpoint: { url: "https://app.example.com/hook", secrets: ["s"] },
        },
      }),
    ).rejects.toThrow("tokens.hooks.endpoint: a subscriber with an endpoint");
    await expect(
      tokensOf({
        ops: {
          scope: "manage",
          token: "o",
          endpoint: { url: "https://app.example.com/hook", secrets: ["s"] },
        },
      }),
    ).rejects.toThrow("only a subscribe token has a delivery policy or an endpoint");
  });

  it("fills a token's delivery policy with the authoring defaults, and refuses one on a manage token", async () => {
    const tokens = await tokensOf({
      a: { scope: "subscribe", token: "a", delivery: { mode: "one" } },
      b: { scope: "subscribe", token: "b", delivery: { mode: "one", receipts: true } },
      c: { scope: "subscribe", token: "c", delivery: { mode: "all", receipts: { attempts: 2 } } },
      d: { scope: "subscribe", token: "d", delivery: { mode: "one", prefetch: 3, receipts: true } },
      ops: { scope: "manage", token: "o" },
    });
    expect(tokens["a"]?.delivery).toEqual({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: null,
      receipts: null,
    });
    expect(tokens["b"]?.delivery).toEqual({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 10,
      receipts: {
        timeoutSeconds: 30,
        attempts: 5,
        backoff: { kind: "exponential", initialSeconds: 5, maxSeconds: 600 },
        errors: true,
      },
    });
    expect(tokens["c"]?.delivery).toMatchObject({
      mode: "all",
      receipts: { attempts: 2, timeoutSeconds: 30 },
    });
    expect(tokens["d"]?.delivery).toMatchObject({ prefetch: 3 });
    expect(tokens["ops"]?.delivery).toBeNull();
    await expect(
      tokensOf({ ops: { scope: "manage", token: "o", delivery: { mode: "all" } } }),
    ).rejects.toThrow("only a subscribe token has a delivery policy");
  });

  it("name an endpoint ep_<subscriber> unless the file names it", () => {
    expect(endpointIdOf("hooks", { url: "https://app.example.com", secrets: ["s"] })).toBe(
      "ep_hooks",
    );
  });
});

describe("endpointSettingsOf", () => {
  it("reads the key pushes are also signed with, and refuses one that is not a whsk_ key", async () => {
    const pair = await newWebhookKeyPair((size) => new Uint8Array(size).fill(3));
    expect(await endpointSettingsOf(pair.secretKey, resolve)).toEqual({
      signingKey: pair.secretKey,
      publicKey: pair.publicKey,
    });
    expect(await endpointSettingsOf(undefined, resolve)).toEqual({
      signingKey: null,
      publicKey: null,
    });
    await expect(endpointSettingsOf("whsk_no", resolve)).rejects.toThrow(
      "endpoints.signingKey: not a Standard Webhooks secret key",
    );
  });
});
