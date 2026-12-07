import { describe, expect, it } from "vitest";
import type { Delivery, EventStore, KeyValueStore, StoredEvent } from "briefkasten";
import { describeMeter } from "./meter-contract";

/**
 * The event store and key-value contract every adapter keeps: the memory ring and SQLite run
 * these same tests, so a store that passes them can stand in for the other.
 */

export interface StoresUnderTest {
  readonly events: EventStore;
  readonly kv: KeyValueStore;
  readonly close?: () => void;
}

/** A settable clock in epoch milliseconds. */
export interface TestClock {
  now: number;
}

export const T0 = Date.parse("2026-12-03T14:30:00.000Z");

export function storedEvent(overrides: Partial<StoredEvent> = {}): StoredEvent {
  return {
    id: "e1",
    tenant: "acme",
    project: "acme-shop",
    adapter: "github",
    source: "gh",
    target: "octo/repo:pull:1",
    event: "pull_request",
    at: new Date(T0).toISOString(),
    body: { action: "opened" },
    verification: { ok: true, method: "github", reason: null },
    held: false,
    sizeBytes: 12,
    headers: { "x-github-event": "pull_request" },
    ...overrides,
  };
}

function delivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: null,
    subscriber: "server",
    instance: null,
    attempt: 1,
    at: new Date(T0).toISOString(),
    status: "delivered",
    latencyMs: 4,
    durationMs: null,
    error: null,
    redelivery: false,
    ...overrides,
  };
}

const ids = (events: readonly StoredEvent[]): string[] => events.map((event) => event.id);

export function describeEventStore(
  name: string,
  make: () => Promise<StoresUnderTest>,
  clock: TestClock,
): void {
  function open(): Promise<StoresUnderTest> {
    clock.now = T0;
    return make();
  }

  describe(`${name}: events`, () => {
    it("keeps a refused delivery, which has no target", async () => {
      const { events, close } = await open();
      const refused = storedEvent({
        id: "r1",
        target: "",
        event: "unverified",
        body: {},
        verification: { ok: false, method: "github", reason: "bad signature" },
      });
      await events.append(refused);
      expect(await events.get("acme", "r1")).toEqual(refused);
      expect(ids(await events.list("acme", { limit: 10 }))).toEqual(["r1"]);
      close?.();
    });

    it("keeps events in arrival order and resumes after an id", async () => {
      const { events, close } = await open();
      await events.append(storedEvent({ id: "a" }));
      await events.append(storedEvent({ id: "b" }));
      await events.append(storedEvent({ id: "c" }));
      expect(ids((await events.after("acme", undefined, 10)).events)).toEqual(["a", "b", "c"]);
      const resumed = await events.after("acme", "a", 10);
      expect(resumed.found).toBe(true);
      expect(ids(resumed.events)).toEqual(["b", "c"]);
      expect(ids((await events.after("acme", "a", 1)).events)).toEqual(["b"]);
      close?.();
    });

    it("says when the id to resume after is not kept, and replays what it has", async () => {
      const { events, close } = await open();
      await events.append(storedEvent({ id: "a" }));
      const missing = await events.after("acme", "gone", 10);
      expect(missing.found).toBe(false);
      expect(ids(missing.events)).toEqual(["a"]);
      expect((await events.after("acme", undefined, 10)).found).toBe(true);
      close?.();
    });

    it("never delivers unverified or held events, nor another tenant's", async () => {
      const { events, close } = await open();
      await events.append(storedEvent({ id: "ok" }));
      await events.append(
        storedEvent({ id: "bad", verification: { ok: false, method: "github", reason: "sig" } }),
      );
      await events.append(storedEvent({ id: "held", held: true }));
      await events.append(storedEvent({ id: "other", tenant: "else" }));
      expect(ids((await events.after("acme", undefined, 10)).events)).toEqual(["ok"]);
      expect(ids((await events.after("else", undefined, 10)).events)).toEqual(["other"]);
      close?.();
    });

    it("lists history newest first, filtered and bounded", async () => {
      const { events, close } = await open();
      await events.append(storedEvent({ id: "a", project: "p1", source: "s1", event: "push" }));
      await events.append(storedEvent({ id: "b", project: "p2", source: "s1", event: "push" }));
      await events.append(
        storedEvent({
          id: "c",
          project: "p1",
          source: "s2",
          event: "issues",
          verification: { ok: false, method: "github", reason: "sig" },
        }),
      );
      await events.append(storedEvent({ id: "d", project: "p1", source: "s1", event: "issues" }));
      const all = { limit: 10 };
      expect(ids(await events.list("acme", all))).toEqual(["d", "c", "b", "a"]);
      expect(ids(await events.list("acme", { ...all, project: "p1" }))).toEqual(["d", "c", "a"]);
      expect(ids(await events.list("acme", { ...all, source: "s2" }))).toEqual(["c"]);
      expect(ids(await events.list("acme", { ...all, event: "push" }))).toEqual(["b", "a"]);
      expect(ids(await events.list("acme", { ...all, verified: false }))).toEqual(["c"]);
      expect(ids(await events.list("acme", { ...all, verified: true }))).toEqual(["d", "b", "a"]);
      expect(ids(await events.list("acme", { ...all, since: "b" }))).toEqual(["d", "c"]);
      expect(ids(await events.list("acme", { ...all, before: "c" }))).toEqual(["b", "a"]);
      expect(ids(await events.list("acme", { ...all, since: "a", before: "d" }))).toEqual([
        "c",
        "b",
      ]);
      expect(ids(await events.list("acme", { limit: 2 }))).toEqual(["d", "c"]);
      expect(ids(await events.list("acme", { ...all, since: "x", before: "y" }))).toEqual([
        "d",
        "c",
        "b",
        "a",
      ]);
      close?.();
    });

    it("gets one event, as it was stored", async () => {
      const { events, close } = await open();
      const event = storedEvent({ id: "a" });
      await events.append(event);
      expect(await events.get("acme", "a")).toEqual(event);
      expect(await events.get("acme", "b")).toBeUndefined();
      expect(await events.get("else", "a")).toBeUndefined();
      close?.();
    });

    it("holds events until they are released", async () => {
      const { events, close } = await open();
      await events.append(storedEvent({ id: "a", held: true }));
      await events.append(storedEvent({ id: "b" }));
      await events.append(storedEvent({ id: "c", held: true }));
      expect(ids(await events.held("acme", 10))).toEqual(["a", "c"]);
      expect(ids(await events.held("acme", 1))).toEqual(["a"]);
      await events.release("acme", "a");
      await events.release("acme", "missing");
      expect(ids(await events.held("acme", 10))).toEqual(["c"]);
      expect((await events.get("acme", "a"))?.held).toBe(false);
      expect(ids((await events.after("acme", undefined, 10)).events)).toEqual(["a", "b"]);
      close?.();
    });

    it("keeps an event's deliveries in order", async () => {
      const { events, close } = await open();
      await events.append(storedEvent({ id: "a" }));
      await events.recordDelivery("acme", "a", delivery());
      await events.recordDelivery(
        "acme",
        "a",
        delivery({
          attempt: 2,
          status: "failed",
          latencyMs: null,
          error: { message: "gone" },
          redelivery: true,
        }),
      );
      const log = await events.deliveries("acme", "a");
      expect(log.map((each) => each.attempt)).toEqual([1, 2]);
      expect(log[1]).toEqual(
        delivery({
          attempt: 2,
          status: "failed",
          latencyMs: null,
          error: { message: "gone" },
          redelivery: true,
        }),
      );
      expect(await events.deliveries("acme", "b")).toEqual([]);
      expect(await events.deliveries("else", "a")).toEqual([]);
      close?.();
    });

    it("updates one delivery's row with its outcome", async () => {
      const { events, close } = await open();
      await events.append(storedEvent({ id: "a" }));
      await events.recordDelivery("acme", "a", delivery({ id: "dl_1", status: "pending" }));
      await events.recordDelivery("acme", "a", delivery({ id: "dl_2", status: "pending" }));
      await events.updateDelivery("acme", "a", "dl_2", {
        status: "failed",
        durationMs: 5,
        error: { message: "boom" },
      });
      await events.updateDelivery("acme", "missing", "dl_2", { status: "done" });
      expect((await events.deliveries("acme", "a")).map((each) => each.status)).toEqual([
        "pending",
        "failed",
      ]);
      expect((await events.deliveries("acme", "a"))[1]).toMatchObject({
        durationMs: 5,
        error: { message: "boom" },
      });
      close?.();
    });

    it("knows the newest deliverable event", async () => {
      const { events, close } = await open();
      expect(await events.newest("acme")).toBeUndefined();
      await events.append(storedEvent({ id: "a" }));
      await events.append(storedEvent({ id: "b" }));
      await events.append(storedEvent({ id: "c", held: true }));
      expect(await events.newest("acme")).toBe("b");
      close?.();
    });

    it("keeps an old event an open delivery still holds", async () => {
      const { events, close } = await open();
      const old = new Date(T0 - 10_000).toISOString();
      await events.append(storedEvent({ id: "old", at: old }));
      await events.append(storedEvent({ id: "held", at: old }));
      expect(await events.prune("acme", T0 - 1, new Set(["held"]))).toBe(1);
      expect(ids(await events.list("acme", { limit: 10 }))).toEqual(["held"]);
      close?.();
    });

    it("prunes events older than the retention with their deliveries", async () => {
      const { events, close } = await open();
      const old = new Date(T0 - 10_000).toISOString();
      await events.append(storedEvent({ id: "old", at: old }));
      await events.append(storedEvent({ id: "new" }));
      await events.append(storedEvent({ id: "other", tenant: "else", at: old }));
      await events.recordDelivery("acme", "old", delivery());
      await events.recordDelivery("acme", "new", delivery());
      expect(await events.prune("acme", T0 - 1)).toBe(1);
      expect(ids(await events.list("acme", { limit: 10 }))).toEqual(["new"]);
      expect(await events.deliveries("acme", "old")).toEqual([]);
      expect(await events.deliveries("acme", "new")).toHaveLength(1);
      expect(ids(await events.list("else", { limit: 10 }))).toEqual(["other"]);
      expect(await events.prune("acme", T0 - 1)).toBe(0);
      close?.();
    });

    it("drops everything a tenant has", async () => {
      const { events, close } = await open();
      await events.append(storedEvent({ id: "a" }));
      await events.append(storedEvent({ id: "b", tenant: "else" }));
      await events.recordDelivery("acme", "a", delivery());
      await events.meter({
        tenant: "acme",
        at: T0,
        project: "p",
        source: "s",
        event: "e",
        subscriber: "",
        counts: { events: 1 },
      });
      await events.dropTenant("acme");
      expect(await events.list("acme", { limit: 10 })).toEqual([]);
      expect(await events.deliveries("acme", "a")).toEqual([]);
      expect(await events.usage("acme", { from: 0, to: T0 * 2, by: [] })).toEqual([]);
      expect(ids(await events.list("else", { limit: 10 }))).toEqual(["b"]);
      close?.();
    });
  });

  describeMeter(name, open);

  describe(`${name}: key-value`, () => {
    it("reads, replaces and deletes values", async () => {
      const { kv, close } = await open();
      expect(await kv.get("a")).toBeUndefined();
      await kv.put("a", "1");
      await kv.put("a", "2");
      expect(await kv.get("a")).toBe("2");
      await kv.delete("a");
      expect(await kv.get("a")).toBeUndefined();
      close?.();
    });

    it("forgets a value once it expires", async () => {
      const { kv, close } = await open();
      await kv.put("code", "x", T0 + 1000);
      expect(await kv.get("code")).toBe("x");
      expect(await kv.list("co")).toEqual([{ key: "code", value: "x" }]);
      clock.now = T0 + 1000;
      expect(await kv.get("code")).toBeUndefined();
      expect(await kv.list("co")).toEqual([]);
      await kv.put("code", "y");
      expect(await kv.get("code")).toBe("y");
      close?.();
    });

    it("lists by prefix, sorted by key", async () => {
      const { kv, close } = await open();
      await kv.put("tenant:b", "B");
      await kv.put("tenant:a", "A");
      await kv.put("session:x", "X");
      expect(await kv.list("tenant:")).toEqual([
        { key: "tenant:a", value: "A" },
        { key: "tenant:b", value: "B" },
      ]);
      expect(await kv.list("nothing")).toEqual([]);
      close?.();
    });
  });
}
