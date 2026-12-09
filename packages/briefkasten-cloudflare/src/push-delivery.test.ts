import {
  PUSH_ENDPOINT,
  PUSH_POLICY,
  PUSH_SIGNING_KEY,
  pushDeliveryProblems,
  pushEndpoint,
  type PushRuntime,
} from "@briefkasten/testing/push-delivery";
import { createApiClient, verifyWebhook } from "briefkasten";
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
 * The Worker's tenant object against the push delivery scenario: a push subscriber with the
 * scenario's endpoint, secrets and policy in a signed config, the gateway's signing key from
 * `ENDPOINT_SIGNING_KEY`, its POSTs going to the scenario's fake endpoint, on a fake clock whose
 * time the alarm follows.
 */

const ADMIN = "admin-token-for-tests";
const T0 = Date.parse("2026-12-08T10:00:00Z");

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe("the Cloudflare tenant object delivers to a push endpoint per Standard Webhooks", () => {
  it("passes the push delivery scenario", { timeout: 60_000 }, async () => {
    const endpoint = pushEndpoint();
    const keys = await signingKeys();
    const state = fakeState();
    const clock = { now: T0 };
    const host = new TenantHost({
      state,
      env: fakeEnv({
        DIRECTORY: fakeNamespace(() => new Directory(fakeState())),
        ADMIN_TOKEN: ADMIN,
        CONFIG_VERIFY_KEY: keys.publicKey,
        ENDPOINT_SIGNING_KEY: PUSH_SIGNING_KEY.secretKey,
      }),
      factory: fakeFactory,
      now: () => clock.now,
      log: () => undefined,
      outbound: endpoint.outbound,
    });
    const base = await desiredConfig("acme", 1);
    const config = await desiredConfig("acme", 1, {
      projects: [
        {
          name: "acme-shop",
          sources: [
            {
              name: "ci",
              adapter: "generic",
              options: {},
              secrets: [{ value: "conformance-push-hook-0123456789", expiresAt: null }],
            },
          ],
          routes: [],
        },
      ],
      subscribers: base.subscribers.map((each) => ({
        ...each,
        delivery: PUSH_POLICY,
        endpoint: {
          id: PUSH_ENDPOINT.id,
          url: PUSH_ENDPOINT.url,
          secrets: PUSH_ENDPOINT.secrets.map((value) => ({ value, expiresAt: null })),
        },
      })),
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
    const subscriber = base.subscribers[0]?.name ?? "";
    const api = createApiClient({
      url: "https://inbox.example",
      tenant: "acme",
      token: () => Promise.resolve(ADMIN),
      fetch: (request) => {
        request.headers.set(OBJECT_HEADER, "acme");
        return host.fetch(request);
      },
    });
    const runtime: PushRuntime = {
      type: "ci.job.done",
      verify: verifyWebhook,
      now: () => clock.now,
      emit: async (target) => {
        const { id } = await api.call("events.emit", {
          project: "acme-shop",
          source: "ci",
          event: "job.done",
          target,
          body: { target },
        });
        return id;
      },
      advance: async (ms) => {
        await tick();
        clock.now += ms;
        if (state.alarm !== null && state.alarm <= clock.now) {
          await host.alarm();
        }
        await tick();
      },
      endpointStatus: async () => {
        const status = await api.call("delivery.status", { subscriber });
        return status.endpoint?.status ?? "none";
      },
      enable: async () => {
        await api.call("subscribers.enableEndpoint", { subscriber });
      },
    };
    expect(await pushDeliveryProblems(runtime, endpoint)).toEqual([]);
  });
});
