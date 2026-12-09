import { describe, expect, it } from "vitest";
import type { StreamItem } from "briefkasten";
import { memoryStores } from "../memory";
import { storedEvent, T0 } from "../test/store-contract";
import { tenant } from "../test-kit";
import { createDispatcher, type Dispatcher } from "./dispatcher";
import { deliveryDriver } from "./driver";

const ONE = {
  mode: "one",
  strategy: { kind: "round-robin" },
  prefetch: null,
  receipts: null,
} as const;

function setup(broken?: Partial<Dispatcher>) {
  const stores = memoryStores();
  const acme = tenant("acme", {
    tokens: {
      workers: {
        scope: "subscribe",
        project: null,
        filters: [],
        tokenSha256: "a".repeat(64),
        createdAt: "",
        endpoint: null,
        delivery: ONE,
      },
    },
  });
  const dispatcher = createDispatcher({
    store: stores.delivery,
    events: stores.events,
    runtime: { now: () => T0, random: (size) => new Uint8Array(size) },
    tenant: () => acme,
  });
  const logs: string[] = [];
  const wakes: number[] = [];
  const driver = deliveryDriver({
    dispatcher: { ...dispatcher, ...broken },
    events: stores.events,
    wakeAt: (at) => wakes.push(at),
    log: (line) => logs.push(line),
  });
  return { stores, driver, logs, wakes, acme };
}

describe("the delivery driver", () => {
  it("runs the dispatcher's calls one at a time and carries out their effects", async () => {
    const { stores, driver, acme } = setup();
    const got: StreamItem[] = [];
    await driver.connect(
      {
        connection: "c1",
        tenant: "acme",
        subscriber: "workers",
        instance: "a",
        prefetch: null,
        wants: () => true,
      },
      { push: (item) => got.push(item) },
    );
    const event = storedEvent({ id: "e1", tenant: "acme" });
    await stores.events.append(event);
    expect(await driver.offer(event)).toBe(0);
    await driver.offerTo("c1", event);
    await driver.receive(
      { tenant: "acme", subscriber: "workers", instance: "a" },
      { type: "extend", deliveries: [{ delivery: "x" }] },
    );
    await driver.tick();
    await driver.restore();
    expect(await driver.replay("acme", "workers", "all")).toBe(0);
    expect(await driver.drop("acme", "workers", "all")).toBe(0);
    await driver.reconcile(acme, acme);
    await driver.expire("acme", T0);
    expect([...(await driver.inUse("acme"))]).toEqual([]);
    expect(driver.instances("acme", "workers").map((each) => each.instance)).toEqual(["a"]);
    await driver.disconnect("c1");
    expect(got.map((item) => item.kind)).toEqual(["hello", "event"]);
    expect((await stores.events.deliveries("acme", "e1"))[0]?.status).toBe("delivered");
  });

  it("logs a call that failed and answers its fallback, and goes on with the next", async () => {
    const { driver, logs } = setup({
      offer: () => Promise.reject(new Error("disk full")),
      inUse: () => Promise.reject("gone"),
    });
    expect(await driver.offer(storedEvent())).toBe(0);
    expect([...(await driver.inUse("acme"))]).toEqual([]);
    await driver.tick();
    expect(logs).toEqual(["delivery: disk full", "delivery: gone"]);
  });
});
