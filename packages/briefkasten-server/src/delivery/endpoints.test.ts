import { WEBHOOK_HEADERS, type DeliveryPolicy, type Tenant } from "briefkasten";
import { describe, expect, it } from "vitest";
import { memoryStores } from "../memory";
import { tenant } from "../test-kit";
import { hanging, offlinePush, subscriber } from "../test/dispatch-kit";
import { storedEvent, T0 } from "../test/store-contract";
import { createDispatcher } from "./dispatcher";
import { deliveryDriver } from "./driver";
import { endpointConnection, pushEndpoints } from "./endpoints";
import type { DeliveryStore } from "./store";

const SECRET = `whsec_${btoa("s".repeat(32))}`;
const URL_A = "https://app.example.com/hook";

const PUSH: DeliveryPolicy = {
  mode: "one",
  strategy: { kind: "round-robin" },
  prefetch: 10,
  receipts: {
    timeoutSeconds: 30,
    attempts: 3,
    backoff: { kind: "schedule", seconds: [5], jitter: 0 },
    errors: true,
  },
};

function pushTenant(url = URL_A, more: Partial<Tenant> = {}): Tenant {
  return tenant("acme", {
    tokens: {
      hooks: subscriber(PUSH, {
        endpoint: { id: "ep_hooks", url, secrets: [{ value: SECRET, expiresAt: null }] },
      }),
    },
    ...more,
  });
}

/** Endpoints over a real dispatcher and the memory stores, with an endpoint that answers `status`. */
function setup(options: { store?: (store: DeliveryStore) => DeliveryStore } = {}) {
  const clock = { now: T0 };
  const stores = memoryStores();
  const store = options.store?.(stores.delivery) ?? stores.delivery;
  const state: { tenant: Tenant | undefined } = { tenant: pushTenant() };
  let counter = 0;
  const runtime = {
    now: () => clock.now,
    random: (size: number) =>
      Uint8Array.from({ length: size }, () => {
        counter += 1;
        return counter % 61;
      }),
  };
  const logged: string[] = [];
  const answers: number[] = [];
  const requests: Request[] = [];
  const driver = deliveryDriver({
    dispatcher: createDispatcher({
      store,
      events: stores.events,
      runtime,
      tenant: (name) => (name === "acme" ? state.tenant : undefined),
    }),
    events: stores.events,
    wakeAt: () => undefined,
    log: (line) => logged.push(line),
  });
  const endpoints = pushEndpoints({
    driver,
    store,
    push: offlinePush(runtime, {
      fetch: (request) => {
        requests.push(request);
        const status = answers.shift() ?? 200;
        return status === 0 ? hanging(request) : Promise.resolve(new Response(null, { status }));
      },
    }),
    tenant: (name) => (name === "acme" ? state.tenant : undefined),
    log: (line) => logged.push(line),
  });
  let seq = 0;
  const offer = async (): Promise<string> => {
    seq += 1;
    const event = storedEvent({ id: `e${seq}` });
    await stores.events.append(event);
    await driver.offer(event);
    await endpoints.idle();
    return event.id;
  };
  return { clock, stores, store, state, driver, endpoints, logged, answers, requests, offer };
}

describe("push endpoints", () => {
  it("POST each event the dispatcher sends their endpoint; a 2xx settles it", async () => {
    const { endpoints, driver, offer, requests, stores, state } = setup();
    await endpoints.sync([state.tenant ?? pushTenant()]);
    await endpoints.sync([state.tenant ?? pushTenant()]);
    expect(driver.instances("acme", "hooks")).toMatchObject([{ instance: "ep_hooks" }]);
    const id = await offer();
    expect(requests.map((each) => each.headers.get(WEBHOOK_HEADERS.id))).toEqual([id]);
    expect((await stores.events.deliveries("acme", id)).map((each) => each.status)).toEqual([
      "done",
    ]);
    expect(await stores.delivery.list({ tenant: "acme" })).toEqual([]);
  });

  it("disable an endpoint that answers 410: what follows waits until it is enabled", async () => {
    const { endpoints, driver, offer, requests, answers, stores, state, clock, logged } = setup();
    await endpoints.sync([state.tenant ?? pushTenant()]);
    answers.push(410);
    const first = await offer();
    expect(await endpoints.disabled("acme", "hooks")).toEqual({
      url: URL_A,
      at: T0,
      reason: "the endpoint answered 410 Gone",
    });
    expect(logged).toContain(
      `acme/hooks: endpoint ${URL_A} disabled: the endpoint answered 410 Gone`,
    );
    expect(driver.instances("acme", "hooks")).toEqual([]);
    const second = await offer();
    expect(requests).toHaveLength(1);
    // Still disabled after a sync, at the same URL.
    await endpoints.sync([state.tenant ?? pushTenant()]);
    expect(driver.instances("acme", "hooks")).toEqual([]);
    clock.now += 5000;
    expect(await endpoints.enable("acme", "hooks")).toBe(true);
    await endpoints.idle();
    expect(requests.map((each) => each.headers.get(WEBHOOK_HEADERS.id))).toEqual([
      first,
      first,
      second,
    ]);
    expect((await stores.events.deliveries("acme", first)).map((each) => each.status)).toEqual([
      "failed",
      "done",
    ]);
    expect(await endpoints.enable("acme", "hooks")).toBe(false);
  });

  it("are active again at a new URL", async () => {
    const { endpoints, driver, offer, answers, state } = setup();
    await endpoints.sync([state.tenant ?? pushTenant()]);
    answers.push(410);
    await offer();
    state.tenant = pushTenant("https://app.example.com/v2");
    expect(await endpoints.disabled("acme", "hooks")).toBeUndefined();
    await endpoints.sync([state.tenant]);
    expect(driver.instances("acme", "hooks")).toMatchObject([{ instance: "ep_hooks" }]);
  });

  it("let go of an endpoint that went, whose id changed, or whose tenant is suspended", async () => {
    const { endpoints, driver, state } = setup();
    await endpoints.sync([state.tenant ?? pushTenant()]);
    await endpoints.sync([pushTenant(URL_A, { status: "suspended" })]);
    expect(driver.instances("acme", "hooks")).toEqual([]);
    await endpoints.sync([state.tenant ?? pushTenant()]);
    const renewed = pushTenant();
    const hooks = renewed.tokens["hooks"];
    state.tenant = {
      ...renewed,
      tokens: {
        hooks: {
          ...subscriber(PUSH),
          endpoint: { id: "ep_new", url: URL_A, secrets: hooks?.endpoint?.secrets ?? [] },
        },
      },
    };
    await endpoints.sync([state.tenant]);
    expect(driver.instances("acme", "hooks")).toMatchObject([{ instance: "ep_new" }]);
    state.tenant = tenant("acme", { tokens: { hooks: subscriber(PUSH) } });
    await endpoints.sync([state.tenant]);
    expect(driver.instances("acme", "hooks")).toEqual([]);
    expect(await endpoints.disabled("acme", "hooks")).toBeUndefined();
    await endpoints.disable("acme", "hooks", "by hand");
    expect(await endpoints.enable("acme", "hooks")).toBe(false);
    state.tenant = pushTenant(URL_A, { status: "suspended" });
    await endpoints.enable("acme", "hooks");
    expect(driver.instances("acme", "hooks")).toEqual([]);
  });

  it("abort a POST whose delivery is revoked, and skip one whose endpoint went meanwhile", async () => {
    const { endpoints, driver, offer, answers, state, clock, requests, stores } = setup();
    await endpoints.sync([state.tenant ?? pushTenant()]);
    answers.push(0);
    const offered = (async () => {
      const event = storedEvent({ id: "e1" });
      await stores.events.append(event);
      await driver.offer(event);
    })();
    await offered;
    clock.now += 31_000;
    await driver.tick();
    await endpoints.idle();
    expect(requests).toHaveLength(1);
    expect((await stores.events.deliveries("acme", "e1")).map((each) => each.status)).toEqual([
      "timeout",
    ]);
    state.tenant = tenant("acme", { tokens: { hooks: subscriber(PUSH) } });
    clock.now += 5000;
    await driver.tick();
    await endpoints.idle();
    expect(requests).toHaveLength(1);
    await offer();
  });

  it.each([new Error("disk full"), "disk full"])(
    "log a push whose outcome cannot be kept (%s)",
    async (reason) => {
      const { endpoints, offer, answers, state, logged } = setup({
        store: (store) => ({ ...store, setDisabled: () => Promise.reject(reason) }),
      });
      await endpoints.sync([state.tenant ?? pushTenant()]);
      answers.push(410);
      await offer();
      expect(logged).toContain("acme/hooks: push failed: disk full");
    },
  );

  it("name an endpoint's connection by its tenant and subscriber", () => {
    expect(endpointConnection("acme", "hooks")).toBe("push:acme/hooks");
    expect(endpointConnection("acme", "hooks")).not.toBe(endpointConnection("acme", "other"));
  });

  it("disable an endpoint that is not connected", async () => {
    const { endpoints, driver } = setup();
    await endpoints.disable("acme", "hooks", "by hand");
    expect(await endpoints.disabled("acme", "hooks")).toMatchObject({ reason: "by hand" });
    expect(driver.instances("acme", "hooks")).toEqual([]);
  });

  it("disable nothing for a subscriber without an endpoint", async () => {
    const { endpoints, state } = setup();
    state.tenant = tenant("acme", { tokens: { hooks: subscriber(PUSH) } });
    await endpoints.disable("acme", "hooks", "by hand");
    expect(await endpoints.disabled("acme", "hooks")).toBeUndefined();
  });

  it("send no receipt for a subscriber whose tenant went", async () => {
    const { endpoints, state, logged, offer } = setup();
    await endpoints.sync([state.tenant ?? pushTenant()]);
    // A tenant whose subscriber's policy went: the receipt is ignored, the push is not lost.
    state.tenant = undefined;
    await offer();
    expect(logged.filter((line) => line.includes("push failed"))).toEqual([]);
  });
});
