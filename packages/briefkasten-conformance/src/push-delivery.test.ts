import { adapterRegistry } from "@briefkasten/presets";
import { createGateway, memoryStores } from "@briefkasten/server";
import { documentConfigSource, envSecrets } from "@briefkasten/server/node";
import {
  PUSH_ENDPOINT,
  PUSH_POLICY,
  PUSH_SIGNING_KEY,
  pushDeliveryProblems,
  pushEndpoint,
  type PushRuntime,
} from "@briefkasten/testing/push-delivery";
import { createApiClient, parseDocument, verifyWebhook } from "briefkasten";
import { describe, expect, it } from "vitest";

/**
 * The Node gateway against the push delivery scenario: a push subscriber with the scenario's
 * endpoint, secrets, signing key and policy, its POSTs going to the scenario's fake endpoint, on
 * the real clock and the gateway's own timers.
 */

const MANAGE = "bk_pat_conformance_push_0123456789";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe("the Node gateway delivers to a push endpoint per Standard Webhooks", () => {
  it("passes the push delivery scenario", { timeout: 60_000 }, async () => {
    const endpoint = pushEndpoint();
    let current = parseDocument(
      {
        mode: "single",
        endpoints: { signingKey: PUSH_SIGNING_KEY.secretKey },
        sources: { ci: { adapter: "generic", secrets: ["conformance-push-hook-0123456789"] } },
        tokens: {
          ops: { scope: "manage", token: MANAGE },
          push: {
            scope: "subscribe",
            token: "bk_sub_conformance_push_0123456789",
            delivery: PUSH_POLICY,
            endpoint: {
              id: PUSH_ENDPOINT.id,
              url: PUSH_ENDPOINT.url,
              secrets: [...PUSH_ENDPOINT.secrets],
            },
          },
        },
      },
      "push-delivery",
    );
    const stores = memoryStores();
    const gateway = await createGateway({
      config: documentConfigSource({
        store: {
          where: "memory",
          read: () => Promise.resolve({ document: current, adapters: [] }),
          readOnly: () => Promise.resolve(undefined),
          write: (written) => {
            current = written;
            return Promise.resolve();
          },
        },
        secrets: envSecrets({}),
        env: {},
      }),
      store: stores.events,
      kv: stores.kv,
      delivery: stores.delivery,
      adapters: adapterRegistry(),
      outbound: endpoint.outbound,
      log: () => undefined,
    });
    await gateway.start();
    const api = createApiClient({
      url: "http://gateway.test",
      token: () => Promise.resolve(MANAGE),
      fetch: gateway.fetch,
    });
    const runtime: PushRuntime = {
      type: "ci.job.done",
      verify: verifyWebhook,
      now: () => Date.now(),
      emit: async (target) => {
        const { id } = await api.call("events.emit", {
          project: "default",
          source: "ci",
          event: "job.done",
          target,
          body: { target },
        });
        return id;
      },
      advance: sleep,
      endpointStatus: async () => {
        const status = await api.call("delivery.status", { subscriber: "push" });
        return status.endpoint?.status ?? "none";
      },
      enable: async () => {
        await api.call("subscribers.enableEndpoint", { subscriber: "push" });
      },
    };
    expect(await pushDeliveryProblems(runtime, endpoint)).toEqual([]);
    await gateway.close();
  });
});
