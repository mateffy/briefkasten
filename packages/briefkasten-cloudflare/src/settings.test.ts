import { describe, expect, it } from "vitest";
import { newWebhookKeyPair } from "briefkasten";
import { fakeEnv } from "./test/fakes";
import { envSecrets, maxBodyBytes, settingsOfEnv, verifyKeys } from "./settings";

describe("envSecrets", () => {
  const resolve = envSecrets(fakeEnv({ ADMIN_TOKEN: "secret-token" }));

  it("reads a value as it is and an $env reference from the environment", async () => {
    expect(await resolve("plain", "where")).toBe("plain");
    expect(await resolve({ $env: "ADMIN_TOKEN" }, "where")).toBe("secret-token");
  });

  it("refuses a missing variable and a secret-store reference", async () => {
    await expect(resolve({ $env: "MISSING" }, "tokens.admin")).rejects.toThrow(
      /tokens.admin: set it as a Worker secret/,
    );
    await expect(resolve({ $secret: "key" }, "mail")).rejects.toThrow(/mail/);
  });
});

describe("verifyKeys", () => {
  it("keys the current and the next key by their ids", () => {
    expect(verifyKeys(fakeEnv())).toEqual({});
    expect(verifyKeys(fakeEnv({ CONFIG_VERIFY_KEY: "a", CONFIG_VERIFY_KEY_NEXT: "b" }))).toEqual({
      k1: "a",
      "k1-next": "b",
    });
    expect(
      verifyKeys(
        fakeEnv({
          CONFIG_VERIFY_KEY: "a",
          CONFIG_VERIFY_KEY_ID: "k7",
          CONFIG_VERIFY_KEY_NEXT: "b",
          CONFIG_VERIFY_KEY_NEXT_ID: "k8",
        }),
      ),
    ).toEqual({ k7: "a", k8: "b" });
    expect(verifyKeys(fakeEnv({ CONFIG_VERIFY_KEY: "", CONFIG_VERIFY_KEY_NEXT: "" }))).toEqual({});
  });
});

describe("maxBodyBytes", () => {
  it("reads a positive whole number, else the default", () => {
    expect(maxBodyBytes(fakeEnv({ MAX_BODY_BYTES: "2048" }))).toBe(2048);
    expect(maxBodyBytes(fakeEnv({ MAX_BODY_BYTES: "lots" }))).toBe(1024 * 1024);
    expect(maxBodyBytes(fakeEnv())).toBe(1024 * 1024);
  });
});

describe("settingsOfEnv", () => {
  it("makes a multi instance with the admin token, the keys and the public URL", async () => {
    const settings = await settingsOfEnv(
      fakeEnv({
        ADMIN_TOKEN: "admin-token",
        CONFIG_VERIFY_KEY: "key",
        PUBLIC_URL: "https://inbox.example",
      }),
    );
    expect(settings.mode).toBe("multi");
    expect(settings.server.publicUrl).toBe("https://inbox.example");
    expect(settings.controlPlane?.keys).toEqual({ k1: "key" });
    expect(Object.keys(settings.admins)).toEqual(["admin"]);
    expect(settings.hooks.render({ tenant: "acme", project: "acme-shop", source: "github" })).toBe(
      "/t/acme/hooks/acme-shop/github",
    );
  });

  it("has no admins and no control plane without their secrets", async () => {
    const settings = await settingsOfEnv(fakeEnv({ ADMIN_TOKEN: "" }));
    expect(settings.admins).toEqual({});
    expect(settings.controlPlane).toBeUndefined();
    expect(settings.server.publicUrl).toBeUndefined();
    expect(settings.endpoints).toEqual({ signingKey: null, publicKey: null });
    const unset = await settingsOfEnv(fakeEnv({ ENDPOINT_SIGNING_KEY: "" }));
    expect(unset.endpoints.signingKey).toBeNull();
  });

  it("signs pushes with the gateway's key, and shows its public key", async () => {
    const pair = await newWebhookKeyPair((size) => new Uint8Array(size).fill(2));
    const settings = await settingsOfEnv(fakeEnv({ ENDPOINT_SIGNING_KEY: pair.secretKey }));
    expect(settings.endpoints).toEqual({ signingKey: pair.secretKey, publicKey: pair.publicKey });
  });
});
