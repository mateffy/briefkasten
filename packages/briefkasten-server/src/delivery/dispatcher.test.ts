import { describe, expect, it } from "vitest";
import {
  ALL_RECEIPTS,
  harness,
  ONE,
  ONE_RECEIPTS,
  only,
  RECEIPTS,
  STICKY,
  subscriber,
} from "../test/dispatch-kit";
import { storedEvent, T0 } from "../test/store-contract";
import { tenant } from "../test-kit";
import { createDispatcher } from "./dispatcher";
import { MAX_DEAD, MAX_PARKED } from "./run";

describe("the dispatcher, mode one without receipts", () => {
  it("says hello, starts from now on, and goes round the instances in log order", async () => {
    const h = harness(ONE);
    await h.add();
    await h.connect("c1", "a");
    await h.connect("c2", "b");
    await h.connect("c3", "c");
    expect(h.sent.get("c1")?.[0]).toEqual({
      kind: "hello",
      hello: { instance: "a", subscriber: "workers", mode: "one", receipts: null, prefetch: null },
    });
    for (let index = 0; index < 6; index += 1) {
      const event = await h.add();
      await h.apply((await h.dispatcher.offer(event)).effects);
    }
    expect([h.ids("c1"), h.ids("c2"), h.ids("c3")]).toEqual([
      ["e002", "e005"],
      ["e003", "e006"],
      ["e004", "e007"],
    ]);
    expect((await h.log("e002"))[0]).toMatchObject({
      status: "delivered",
      instance: "a",
      id: null,
    });
    expect(h.meters.at(-1)).toMatchObject({ subscriber: "workers", counts: { deliveries: 1 } });
  });

  it("keeps the backlog in the log while nobody is connected, and never replays what was taken", async () => {
    const h = harness(ONE);
    await h.connect("c1", "a");
    const first = await h.add();
    await h.apply((await h.dispatcher.offer(first)).effects);
    await h.apply(await h.dispatcher.disconnect("c1"));
    await h.apply(await h.dispatcher.disconnect("c1"));
    await h.add();
    await h.add();
    await h.connect("c2", "a");
    expect(h.ids("c2")).toEqual(["e002", "e003"]);
    expect(h.dispatcher.has("c2")).toBe(true);
  });

  it("sends a gap first when the cursor fell out of the retention", async () => {
    const h = harness(ONE);
    await h.connect("c1", "a");
    const first = await h.add({ at: new Date(T0 - 10_000).toISOString() });
    await h.apply((await h.dispatcher.offer(first)).effects);
    await h.apply(await h.dispatcher.disconnect("c1"));
    await h.stores.events.prune("acme", T0);
    await h.connect("c2", "b");
    expect(h.sent.get("c2")?.[1]).toEqual({ kind: "gap", since: "e001" });
    expect(await h.stores.delivery.cursor("acme", "workers")).toBeNull();
    await h.add();
    await h.apply((await h.dispatcher.offer(storedEvent({ id: "e002" }))).effects);
    expect(h.ids("c2")).toEqual(["e002"]);
  });

  it("skips what its routes do not send, and records what no instance wants", async () => {
    const h = harness(ONE, {
      projects: {
        "acme-shop": { sources: {}, routes: [{ match: { event: "push" }, to: ["workers"] }] },
      },
    });
    await h.connect("c1", "a", { wants: (event) => event.target !== "skip" });
    await h.add({ event: "pull_request" });
    await h.add({ event: "push", target: "skip" });
    const third = await h.add({ event: "push" });
    await h.apply((await h.dispatcher.offer(third)).effects);
    expect(h.ids("c1")).toEqual(["e003"]);
    expect((await h.log("e002"))[0]?.status).toBe("skipped");
    expect(await h.log("e001")).toEqual([]);
  });

  it("goes to nobody for a suspended or unknown tenant, or an unknown subscriber", async () => {
    const h = harness(ONE);
    await h.connect("c1", "a");
    h.state.tenant = tenant("acme", {
      status: "suspended",
      tokens: { workers: subscriber(ONE) },
    });
    const event = await h.add();
    expect((await h.dispatcher.offer(event)).effects).toEqual([]);
    await h.apply(await h.dispatcher.tick());
    expect(await h.dispatcher.offer(storedEvent({ tenant: "other" }))).toEqual({
      effects: [],
      count: 0,
    });
    h.state.tenant = tenant("acme", {
      tokens: { workers: subscriber({ mode: "all", receipts: null }) },
    });
    expect((await h.dispatcher.offer(event)).count).toBe(0);
    expect(
      await h.dispatcher.connect({
        connection: "c9",
        tenant: "acme",
        subscriber: "nobody",
        instance: "z",
        prefetch: null,
        wants: () => true,
      }),
    ).toEqual([]);
  });

  it("hands a redelivery to one instance by itself, and a released event behind the cursor", async () => {
    const h = harness(ONE);
    const old = await h.add();
    await h.connect("c1", "a");
    const redelivered = await h.dispatcher.offer(old, { redelivery: true });
    await h.apply(redelivered.effects);
    expect(redelivered.count).toBe(1);
    expect(h.ids("c1")).toEqual(["e001"]);
    expect(h.meters.at(-1)?.counts).toEqual({ deliveries: 1, redeliveries: 1 });
    await h.apply((await h.dispatcher.offer(old, { direct: true })).effects);
    expect(h.ids("c1")).toEqual(["e001", "e001"]);
    const ahead = await h.add();
    await h.apply((await h.dispatcher.offer(ahead, { direct: true })).effects);
    expect(h.ids("c1")).toEqual(["e001", "e001", "e002"]);
    expect((await h.dispatcher.offer(old, { subscriber: "other", redelivery: true })).count).toBe(
      0,
    );
  });

  it("starts a new `one` subscriber's cursor at the newest event, and forgets a subscriber that went", async () => {
    const h = harness({ mode: "all", receipts: null });
    await h.add();
    const before = h.state.tenant;
    const after = tenant("acme", { tokens: { workers: subscriber(ONE) } });
    await h.apply(await h.dispatcher.reconcile(before, after));
    expect(await h.stores.delivery.cursor("acme", "workers")).toBe("e001");
    await h.apply(await h.dispatcher.reconcile(after, after));
    await h.apply(await h.dispatcher.reconcile(after, tenant("acme")));
    expect(await h.stores.delivery.cursor("acme", "workers")).toBeUndefined();
    expect(await h.dispatcher.reconcile(undefined, undefined)).toEqual([]);
  });

  it("starts from the beginning when no event is kept yet", async () => {
    const h = harness({ mode: "all", receipts: null });
    await h.apply(
      await h.dispatcher.reconcile(
        h.state.tenant,
        tenant("acme", { tokens: { workers: subscriber(ONE) } }),
      ),
    );
    expect(await h.stores.delivery.cursor("acme", "workers")).toBeNull();
  });
});

describe("the dispatcher, mode one with receipts", () => {
  it("sends deliveries with a lease, up to the prefetch, and the next once one is done", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    expect(h.sent.get("c1")?.[0]).toMatchObject({
      kind: "hello",
      hello: { receipts: { timeoutMs: 30_000, errors: true, retryMs: 1000 }, prefetch: 1 },
    });
    for (let index = 0; index < 3; index += 1) {
      await h.apply((await h.dispatcher.offer(await h.add())).effects);
    }
    expect(h.ids("c1")).toEqual(["e001"]);
    const first = h.events("c1")[0];
    expect(first?.kind === "event" ? first.delivery : undefined).toMatchObject({
      attempt: 1,
      leaseMs: 30_000,
    });
    expect((await h.log("e001"))[0]).toMatchObject({ status: "pending", instance: "a" });
    expect(h.wakes).toContain(T0 + 30_000);
    await h.receipt("a", h.deliveryOf("c1"), "done");
    expect(h.ids("c1")).toEqual(["e001", "e002"]);
    expect((await h.log("e001"))[0]).toMatchObject({ status: "done", durationMs: 5 });
    expect(h.meters.some((entry) => entry.counts.deliveriesDone === 1)).toBe(true);
    expect(h.dispatcher.instances("acme", "workers")[0]).toMatchObject({
      instance: "a",
      connections: 1,
      lastReceiptAt: T0,
    });
  });

  it("retries a failure on another instance after the backoff, then dead-letters it", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    await h.connect("c2", "b");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    expect(h.ids("c1")).toEqual(["e001"]);
    await h.receipt("a", h.deliveryOf("c1"), "failed", {
      error: { message: "db down", stack: "x".repeat(5000) },
    });
    const [retry] = await h.open(["retry"]);
    expect(retry).toMatchObject({ state: "retry", notBefore: T0 + 1000, attempt: 1 });
    expect(retry?.lastError?.stack?.length).toBeLessThan(2048);
    await h.tick(1000);
    expect(h.ids("c2")).toEqual(["e001"]);
    await h.receipt("b", h.deliveryOf("c2"), "failed", { retryIn: 0 });
    await h.tick(0);
    expect(h.ids("c1")).toEqual(["e001", "e001"]);
    await h.receipt("a", h.deliveryOf("c1"), "failed");
    const [dead] = await h.open(["dead"]);
    expect(dead).toMatchObject({ attempt: 3, lastError: { message: "db down" } });
    expect((await h.log("e001")).map((each) => each.status)).toEqual([
      "failed",
      "failed",
      "failed",
      "dead",
    ]);
    expect(h.meters.some((entry) => entry.counts.deadLetters === 1)).toBe(true);
  });

  it("ignores receipts that are settled, unknown, another subscriber's, or a failure after the timeout", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    const id = h.deliveryOf("c1");
    await h.receipt("a", "dl_unknown", "done");
    await h.apply(
      await h.dispatcher.receive(
        { tenant: "acme", subscriber: "tap", instance: "a" },
        { type: "receipts", receipts: [{ delivery: id, outcome: "done", durationMs: 1 }] },
      ),
    );
    await h.tick(30_000);
    expect(h.sent.get("c1")?.at(-1)).toEqual({ kind: "revoke", delivery: id, reason: "expired" });
    await h.receipt("a", id, "failed");
    expect(h.logged.some((line) => line.includes("ignored 1"))).toBe(true);
    expect((await h.open(["retry"]))[0]?.attempt).toBe(1);
  });

  it("settles a retry with a late done, and revokes the other holder", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    await h.connect("c2", "b");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    const first = h.deliveryOf("c1");
    await h.tick(30_000);
    await h.receipt("a", first, "done");
    expect(await h.open()).toEqual([]);
    expect((await h.log("e001"))[0]?.status).toBe("done");

    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    const second = h.deliveryOf("c2");
    await h.tick(30_000);
    await h.tick(1000);
    const third = h.deliveryOf("c1");
    expect(third).not.toBe(second);
    await h.receipt("b", second, "done");
    expect(h.sent.get("c1")?.at(-1)).toEqual({
      kind: "revoke",
      delivery: third,
      reason: "settled",
    });
    expect((await h.log("e002")).map((each) => each.status)).toEqual(["done", "abandoned"]);
  });

  it("takes a dead letter off the list with a late done", async () => {
    const h = harness({ ...ONE_RECEIPTS, receipts: { ...RECEIPTS, attempts: 1 } });
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    const id = h.deliveryOf("c1");
    await h.tick(30_000);
    expect((await h.open(["dead"])).length).toBe(1);
    await h.receipt("a", id, "done");
    expect(await h.open()).toEqual([]);
  });

  it("extends a lease, capped at ten timeouts, and ignores an extend it does not hold", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    const id = h.deliveryOf("c1");
    await h.apply(
      await h.dispatcher.receive(
        { tenant: "acme", subscriber: "workers", instance: "a" },
        { type: "extend", deliveries: [{ delivery: id }, { delivery: "dl_x" }] },
      ),
    );
    expect((await h.open(["inflight"]))[0]?.leaseUntil).toBe(T0 + 30_000);
    await h.apply(
      await h.dispatcher.receive(
        { tenant: "acme", subscriber: "workers", instance: "a" },
        { type: "extend", deliveries: [{ delivery: id, leaseMs: 10_000_000 }] },
      ),
    );
    expect((await h.open(["inflight"]))[0]?.leaseUntil).toBe(T0 + 300_000);
    await h.tick(200_000);
    expect(await h.open(["retry"])).toEqual([]);
  });

  it("keeps the leases of an instance back within the grace, and loses them after it", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    await h.connect("c2", "b");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.apply(await h.dispatcher.disconnect("c1"));
    expect((await h.open(["inflight"]))[0]?.goneSince).toBe(T0);
    expect(h.wakes).toContain(T0 + 10_000);
    await h.tick(5000);
    await h.connect("c3", "a");
    expect((await h.open(["inflight"]))[0]?.goneSince).toBeNull();
    await h.receipt("a", h.deliveryOf("c1"), "done");
    expect(await h.open()).toEqual([]);

    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    const holder = h.ids("c2").length > 0 ? "c2" : "c3";
    await h.apply(await h.dispatcher.disconnect(holder));
    await h.tick(10_000);
    expect((await h.log("e002"))[0]?.status).toBe("lost");
    await h.tick(1000);
    expect(h.ids(holder === "c2" ? "c3" : "c2")).toContain("e002");
  });

  it("marks what is open as gone after a restart, and drops a subscriber that went", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.stores.delivery.put({
      ...only(await h.open(["inflight"])),
      id: "dl_orphan",
      subscriber: "gone",
      eventId: "e000",
    });
    const fresh = createDispatcher({
      store: h.stores.delivery,
      events: h.stores.events,
      runtime: { now: () => h.clock.now, random: () => new Uint8Array(32) },
      tenant: (name) => (name === "acme" ? h.state.tenant : undefined),
    });
    const effects = await fresh.restore();
    expect(effects).toContainEqual({ kind: "wakeAt", at: T0 + 10_000 });
    expect((await h.open(["inflight"])).map((each) => [each.subscriber, each.goneSince])).toEqual([
      ["workers", T0],
    ]);
  });

  it("knows the events its open deliveries hold, and expires old dead letters", async () => {
    const h = harness({ ...ONE_RECEIPTS, receipts: { ...RECEIPTS, attempts: 1 } });
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    expect([...(await h.dispatcher.inUse("acme"))]).toEqual(["e001"]);
    await h.receipt("a", h.deliveryOf("c1"), "failed");
    await h.apply(await h.dispatcher.expire("acme", T0));
    expect((await h.open(["dead"])).length).toBe(1);
    await h.apply(await h.dispatcher.expire("acme", T0 + 1));
    expect(await h.open()).toEqual([]);
    expect((await h.log("e001")).at(-1)?.status).toBe("dropped");
  });

  it("replays and drops dead letters", async () => {
    const h = harness({ ...ONE_RECEIPTS, receipts: { ...RECEIPTS, attempts: 1 } });
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.receipt("a", h.deliveryOf("c1"), "failed");
    const replayed = await h.dispatcher.replay("acme", "workers", ["e001"]);
    await h.apply(replayed.effects);
    expect(replayed.count).toBe(1);
    const item = h.events("c1").at(-1);
    expect(item?.kind === "event" ? item.delivery?.attempt : 0).toBe(1);
    await h.receipt("a", h.deliveryOf("c1"), "failed");
    expect((await h.dispatcher.drop("acme", "workers", ["nope"])).count).toBe(0);
    const dropped = await h.dispatcher.drop("acme", "workers", "all");
    await h.apply(dropped.effects);
    expect(dropped.count).toBe(1);
    expect((await h.dispatcher.replay("acme", "nobody", "all")).count).toBe(0);
  });

  it("drops the oldest dead letter past the cap", async () => {
    const h = harness({ ...ONE_RECEIPTS, receipts: { ...RECEIPTS, attempts: 1 } });
    for (let index = 0; index < MAX_DEAD; index += 1) {
      await h.stores.delivery.put({
        id: `dl_${String(index).padStart(5, "0")}`,
        tenant: "acme",
        subscriber: "workers",
        eventId: `old${index}`,
        instance: "a",
        state: "dead",
        attempt: 1,
        stickyKey: null,
        leaseUntil: null,
        notBefore: null,
        goneSince: null,
        lastError: null,
        updated: index,
        past: [],
        redelivery: false,
      });
    }
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.receipt("a", h.deliveryOf("c1"), "failed");
    const dead = await h.open(["dead"]);
    expect(dead.length).toBe(MAX_DEAD);
    expect(dead.some((row) => row.eventId === "old0")).toBe(false);
  });

  it("drops a receipt's error when the subscriber keeps none", async () => {
    const h = harness({ ...ONE_RECEIPTS, receipts: { ...RECEIPTS, errors: false } });
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.receipt("a", h.deliveryOf("c1"), "failed", { error: { message: "secret" } });
    expect((await h.log("e001"))[0]?.error).toBeNull();
  });

  it("abandons what is open when receipts are switched off, and ignores receipts then", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    await h.connect("c2", "b");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.receipt("b", h.deliveryOf("c2"), "failed");
    const before = h.state.tenant;
    h.state.tenant = tenant("acme", {
      tokens: { workers: subscriber({ ...ONE, receipts: null }) },
    });
    await h.apply(await h.dispatcher.reconcile(before, h.state.tenant));
    expect(await h.open()).toEqual([]);
    expect((await h.log("e001")).at(-1)?.status).toBe("abandoned");
    expect((await h.log("e002")).at(-1)?.status).toBe("abandoned");
    await h.receipt("a", "dl_x", "done");
    const all = tenant("acme", {
      tokens: { workers: subscriber({ mode: "all", receipts: null }) },
    });
    await h.stores.delivery.setCursor("acme", "workers", "e002");
    await h.apply(await h.dispatcher.reconcile(h.state.tenant, all));
    expect(await h.stores.delivery.cursor("acme", "workers")).toBeUndefined();
  });

  it("keeps a lease to the least busy instance and picks at random", async () => {
    const busy = harness({ ...ONE_RECEIPTS, strategy: { kind: "least-busy" }, prefetch: 5 });
    await busy.connect("c1", "a");
    await busy.connect("c2", "b");
    await busy.apply((await busy.dispatcher.offer(await busy.add())).effects);
    await busy.apply((await busy.dispatcher.offer(await busy.add())).effects);
    expect([busy.ids("c1").length, busy.ids("c2").length]).toEqual([1, 1]);
    const random = harness({ ...ONE, strategy: { kind: "random" } });
    await random.connect("c1", "a");
    await random.apply((await random.dispatcher.offer(await random.add())).effects);
    expect(random.ids("c1")).toEqual(["e001"]);
  });

  it("delivers a pending event whose event was pruned to nobody", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    await h.apply(
      (await h.dispatcher.offer(await h.add({ at: new Date(T0 - 1).toISOString() }))).effects,
    );
    await h.receipt("a", h.deliveryOf("c1"), "failed");
    await h.stores.events.prune("acme", T0);
    await h.tick(1000);
    expect(await h.open()).toEqual([]);
  });
});

describe("the dispatcher, sticky keys", () => {
  it("keeps a key on one instance and in order, parking what waits", async () => {
    const h = harness(STICKY);
    await h.connect("c1", "a");
    await h.connect("c2", "b");
    await h.connect("c3", "c");
    for (const target of ["k1", "k2", "k1", "k3", "k1"]) {
      await h.apply((await h.dispatcher.offer(await h.add({ target }))).effects);
    }
    const holder = ["c1", "c2", "c3"].find((each) => h.ids(each).includes("e001")) ?? "";
    expect(h.ids(holder).filter((id) => ["e001", "e003", "e005"].includes(id))).toEqual(["e001"]);
    expect((await h.open(["parked"])).map((row) => row.eventId)).toEqual(["e003", "e005"]);
    const instance = holder === "c1" ? "a" : holder === "c2" ? "b" : "c";
    await h.receipt(instance, h.deliveryOf(holder, h.ids(holder).indexOf("e001")), "failed");
    await h.tick(1000);
    expect(h.ids(holder).filter((id) => id === "e001").length).toBe(2);
    await h.receipt(instance, h.deliveryOf(holder), "done");
    expect(h.ids(holder)).toContain("e003");
    expect((await h.open(["parked"])).map((row) => row.eventId)).toEqual(["e005"]);
  });

  it("goes round-robin without a key, parks when the owner is full, and stops at the parked cap", async () => {
    const h = harness({
      ...STICKY,
      strategy: { kind: "sticky", key: "{json:missing}" },
      prefetch: 1,
    });
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    expect(h.ids("c1")).toEqual(["e001"]);
    expect(await h.open(["parked"])).toEqual([]);

    const full = harness({ ...STICKY, prefetch: 1 });
    await full.connect("c1", "a");
    for (const target of ["k1", "k2", "k3"]) {
      await full.apply((await full.dispatcher.offer(await full.add({ target }))).effects);
    }
    expect(full.ids("c1")).toEqual(["e001"]);
    expect((await full.open(["parked"])).length).toBe(2);
    for (let index = 0; index < MAX_PARKED; index += 1) {
      await full.stores.delivery.put({
        ...only(await full.open(["parked"])),
        id: `dl_p${index}`,
        eventId: `p${index}`,
      });
    }
    await full.apply((await full.dispatcher.offer(await full.add({ target: "k9" }))).effects);
    expect(await full.stores.delivery.cursor("acme", "workers")).toBe("e003");
  });

  it("keeps sticky keys without receipts and never parks", async () => {
    const h = harness({ ...STICKY, prefetch: null, receipts: null });
    await h.connect("c1", "a");
    await h.connect("c2", "b");
    for (const target of ["k1", "k1", "k1"]) {
      await h.apply((await h.dispatcher.offer(await h.add({ target }))).effects);
    }
    expect([h.ids("c1").length + h.ids("c2").length, (await h.open()).length]).toEqual([3, 0]);
  });
});

describe("the dispatcher, mode all with receipts", () => {
  it("tracks each instance's copy, retries on the same instance, and catches up one connection", async () => {
    const h = harness(ALL_RECEIPTS);
    await h.connect("c1", "a");
    await h.connect("c2", "b", { wants: (event) => event.target !== "none" });
    const event = await h.add();
    const offered = await h.dispatcher.offer(event);
    await h.apply(offered.effects);
    expect(offered.count).toBe(2);
    await h.apply((await h.dispatcher.offer(event)).effects);
    expect([h.ids("c1"), h.ids("c2")]).toEqual([["e001"], ["e001"]]);
    await h.receipt("b", h.deliveryOf("c2"), "done");
    await h.receipt("a", h.deliveryOf("c1"), "failed");
    await h.tick(1000);
    expect([h.ids("c1"), h.ids("c2")]).toEqual([["e001", "e001"], ["e001"]]);
    await h.apply(await h.dispatcher.offerTo("c2", event));
    await h.apply(await h.dispatcher.offerTo("c1", event));
    const other = await h.add({ target: "none" });
    await h.apply(await h.dispatcher.offerTo("c1", other));
    await h.apply(await h.dispatcher.offerTo("c1", other));
    await h.apply(await h.dispatcher.offerTo("c9", other));
    expect(h.ids("c1")).toEqual(["e001", "e001", "e002"]);
    await h.apply((await h.dispatcher.offer(event, { redelivery: true })).effects);
    expect(h.ids("c2")).toEqual(["e001", "e001"]);
  });

  it("abandons the copies of an instance that left for good, and replays its dead letters elsewhere", async () => {
    const h = harness({ mode: "all", receipts: { ...RECEIPTS, attempts: 1 } });
    await h.connect("c1", "a");
    await h.connect("c2", "b");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.receipt("a", h.deliveryOf("c1"), "failed");
    await h.apply(await h.dispatcher.disconnect("c1"));
    await h.apply(await h.dispatcher.disconnect("c2"));
    await h.tick(10_000);
    expect((await h.log("e001")).map((each) => each.status)).toEqual([
      "failed",
      "abandoned",
      "dead",
    ]);
    await h.connect("c3", "c");
    const replayed = await h.dispatcher.replay("acme", "workers", "all");
    await h.apply(replayed.effects);
    expect(h.ids("c3")).toEqual(["e001"]);
  });

  it("abandons a retry whose instance did not come back", async () => {
    const h = harness(ALL_RECEIPTS);
    await h.connect("c1", "a");
    await h.apply((await h.dispatcher.offer(await h.add())).effects);
    await h.receipt("a", h.deliveryOf("c1"), "failed");
    await h.apply(await h.dispatcher.disconnect("c1"));
    await h.tick(1000);
    expect((await h.open(["retry"])).length).toBe(1);
    await h.tick(10_000);
    expect(await h.open()).toEqual([]);
    expect((await h.log("e001")).at(-1)?.status).toBe("abandoned");
  });
});

describe("the dispatcher, connections", () => {
  it("lets a second connection of an instance keep what it holds, and counts no one for an offer without instances", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.connect("c1", "a");
    const event = await h.add();
    await h.apply((await h.dispatcher.offer(event)).effects);
    await h.connect("c2", "a");
    expect(only(await h.open(["inflight"])).goneSince).toBeNull();

    const idle = harness(ONE_RECEIPTS);
    const lone = await idle.add();
    expect((await idle.dispatcher.offer(lone, { redelivery: true })).count).toBe(0);
  });
});
