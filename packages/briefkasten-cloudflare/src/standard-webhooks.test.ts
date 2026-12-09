import {
  standardWebhooksCases,
  standardWebhooksProblem,
} from "@briefkasten/testing/standard-webhooks";
import { describe, expect, it } from "vitest";
import { Directory } from "./directory";
import {
  desiredConfig,
  fakeEnv,
  fakeFactory,
  fakeNamespace,
  fakeState,
  signingKeys,
} from "./test/fakes";
import { OBJECT_HEADER, TenantHost } from "./tenant";

/**
 * The Worker's tenant object against the Standard Webhooks vectors: each delivery posted to a
 * source of the `standard-webhooks` preset, pushed in a signed config with the vector's secrets
 * and keys, at the vector's time.
 */

const ADMIN = "admin-token-for-tests";

describe("the Cloudflare tenant object speaks Standard Webhooks", () => {
  it.each(standardWebhooksCases())("$title", async (kase) => {
    const keys = await signingKeys();
    const host = new TenantHost({
      state: fakeState(),
      env: fakeEnv({
        DIRECTORY: fakeNamespace(() => new Directory(fakeState())),
        ADMIN_TOKEN: ADMIN,
        CONFIG_VERIFY_KEY: keys.publicKey,
      }),
      factory: fakeFactory,
      now: () => kase.now,
      log: () => undefined,
    });
    const config = await desiredConfig("acme", 1, {
      projects: [
        {
          name: "acme-shop",
          sources: [
            {
              name: "sw",
              adapter: "standard-webhooks",
              options: kase.source.options,
              secrets: kase.source.secrets.map((value) => ({ value, expiresAt: null })),
            },
          ],
          routes: [],
        },
      ],
    });
    const pushed = await host.fetch(
      new Request("https://inbox.example/api/v1/tenants/acme/config", {
        method: "PUT",
        headers: {
          authorization: `Bearer ${ADMIN}`,
          "content-type": "application/json",
          [OBJECT_HEADER]: "acme",
        },
        body: JSON.stringify({
          config,
          signature: { alg: "Ed25519", keyId: "k1", value: await keys.sign(config) },
        }),
      }),
    );
    expect(pushed.status).toBe(200);
    const response = await host.fetch(
      new Request("https://inbox.example/t/acme/hooks/acme-shop/sw", {
        method: "POST",
        headers: { ...kase.request.headers, [OBJECT_HEADER]: "acme" },
        body: kase.request.body,
      }),
    );
    expect(standardWebhooksProblem(kase, response)).toBeUndefined();
  });
});
