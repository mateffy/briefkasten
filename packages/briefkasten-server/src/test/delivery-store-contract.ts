import { expect, it } from "vitest";
import type { DeliveryStore, OpenDelivery } from "../delivery/store";

/**
 * The delivery store contract: the memory store and the SQL one run these same tests, so either
 * can stand in for the other.
 */

export function openDelivery(overrides: Partial<OpenDelivery> = {}): OpenDelivery {
  return {
    id: "dl_1",
    tenant: "acme",
    subscriber: "workers",
    eventId: "e1",
    instance: "a",
    state: "inflight",
    attempt: 1,
    stickyKey: null,
    leaseUntil: 1000,
    notBefore: null,
    goneSince: null,
    lastError: null,
    updated: 0,
    past: [],
    redelivery: false,
    ...overrides,
  };
}

/** Registers the contract's cases for a store; the caller's `describe` names the store. */
export function deliveryStoreContract(make: () => DeliveryStore): void {
  it("keeps a group's cursor: none, nothing taken yet, an event id", async () => {
    const store = make();
    expect(await store.cursor("acme", "workers")).toBeUndefined();
    await store.setCursor("acme", "workers", null);
    expect(await store.cursor("acme", "workers")).toBeNull();
    await store.setCursor("acme", "workers", "e9");
    expect(await store.cursor("acme", "workers")).toBe("e9");
    await store.dropCursor("acme", "workers");
    expect(await store.cursor("acme", "workers")).toBeUndefined();
  });

  it("writes, finds by any attempt's id, lists in log order and deletes", async () => {
    const store = make();
    await store.put(openDelivery({ id: "dl_b", eventId: "e2", lastError: { message: "x" } }));
    await store.put(openDelivery({ id: "dl_a", eventId: "e1", state: "dead", past: ["dl_0"] }));
    await store.put(
      openDelivery({
        id: "dl_c",
        eventId: "e1",
        instance: "b",
        stickyKey: "k",
        redelivery: true,
      }),
    );
    expect((await store.list({ tenant: "acme" })).map((each) => each.id)).toEqual([
      "dl_a",
      "dl_c",
      "dl_b",
    ]);
    expect((await store.find("acme", "dl_0"))?.id).toBe("dl_a");
    expect((await store.find("acme", "dl_b"))?.lastError).toEqual({ message: "x" });
    expect(await store.find("other", "dl_b")).toBeUndefined();
    expect((await store.list({ states: ["dead"] })).map((each) => each.id)).toEqual(["dl_a"]);
    expect((await store.list({ states: [] })).length).toBe(0);
    expect((await store.list({ subscriber: "workers", eventId: "e1", instance: "b" }))[0]).toEqual(
      openDelivery({
        id: "dl_c",
        eventId: "e1",
        instance: "b",
        stickyKey: "k",
        redelivery: true,
      }),
    );
    await store.replace(
      "dl_c",
      openDelivery({ id: "dl_d", eventId: "e1", instance: "b", past: ["dl_c"] }),
    );
    expect((await store.find("acme", "dl_c"))?.id).toBe("dl_d");
    await store.delete("acme", "dl_d");
    expect(await store.find("acme", "dl_d")).toBeUndefined();
  });

  it("keeps whether an endpoint is disabled, and why", async () => {
    const store = make();
    expect(await store.disabled("acme", "hooks")).toBeUndefined();
    await store.setDisabled("acme", "hooks", {
      url: "https://a.example/hook",
      at: 5,
      reason: "gone",
    });
    await store.setDisabled("other", "hooks", {
      url: "https://b.example/hook",
      at: 6,
      reason: "gone too",
    });
    expect(await store.disabled("acme", "hooks")).toEqual({
      url: "https://a.example/hook",
      at: 5,
      reason: "gone",
    });
    await store.setDisabled("acme", "hooks", undefined);
    expect(await store.disabled("acme", "hooks")).toBeUndefined();
    expect(await store.disabled("other", "hooks")).toEqual({
      url: "https://b.example/hook",
      at: 6,
      reason: "gone too",
    });
  });

  it("drops a subscriber's and a tenant's state", async () => {
    const store = make();
    await store.setCursor("acme", "workers", "e1");
    await store.setCursor("acme", "tap", "e1");
    await store.setCursor("other", "workers", "e1");
    await store.put(openDelivery({ id: "dl_1" }));
    await store.put(openDelivery({ id: "dl_2", subscriber: "tap" }));
    await store.put(openDelivery({ id: "dl_3", tenant: "other" }));
    await store.setDisabled("acme", "workers", {
      url: "https://a.example/hook",
      at: 1,
      reason: "gone",
    });
    await store.setDisabled("acme", "tap", {
      url: "https://a.example/hook",
      at: 1,
      reason: "gone",
    });
    await store.dropSubscriber("acme", "workers");
    expect(await store.disabled("acme", "workers")).toBeUndefined();
    expect(await store.disabled("acme", "tap")).toBeDefined();
    expect(await store.cursor("acme", "workers")).toBeUndefined();
    expect((await store.list({})).map((each) => each.id)).toEqual(["dl_2", "dl_3"]);
    await store.dropTenant("acme");
    expect(await store.cursor("acme", "tap")).toBeUndefined();
    expect(await store.disabled("acme", "tap")).toBeUndefined();
    expect(await store.cursor("other", "workers")).toBe("e1");
    expect((await store.list({})).map((each) => each.id)).toEqual(["dl_3"]);
  });
}
