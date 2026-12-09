import { adapterRegistry } from "@briefkasten/presets";
import { createGateway, memoryStores } from "@briefkasten/server";
import { documentConfigSource, envSecrets } from "@briefkasten/server/node";
import {
  standardWebhooksCases,
  standardWebhooksProblem,
  type StandardWebhooksCase,
} from "@briefkasten/testing/standard-webhooks";
import { parseDocument } from "briefkasten";
import { describe, expect, it } from "vitest";

/**
 * The Node gateway against the Standard Webhooks vectors: each delivery posted to a source of the
 * `standard-webhooks` preset, with the vector's secrets and keys, at the vector's time.
 */

async function gatewayFor(kase: StandardWebhooksCase) {
  let current = parseDocument(
    {
      mode: "single",
      sources: {
        sw: {
          adapter: "standard-webhooks",
          options: kase.source.options,
          secrets: [...kase.source.secrets],
        },
      },
    },
    "standard-webhooks",
  );
  const stores = memoryStores({ now: () => kase.now });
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
    runtime: { now: () => kase.now, random: (size) => new Uint8Array(size).fill(1) },
    log: () => undefined,
  });
  await gateway.start();
  return gateway;
}

describe("the Node gateway speaks Standard Webhooks", () => {
  it.each(standardWebhooksCases())("$title", async (kase) => {
    const gateway = await gatewayFor(kase);
    const response = await gateway.fetch(
      new Request("http://gateway.test/hooks/sw", {
        method: "POST",
        headers: kase.request.headers,
        body: kase.request.body,
      }),
    );
    expect(standardWebhooksProblem(kase, response)).toBeUndefined();
    await gateway.close();
  });
});
