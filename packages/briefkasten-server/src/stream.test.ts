import type { EventStore, StoredEvent, StreamItem } from "briefkasten";
import { describe, expect, it } from "vitest";
import { memoryStores } from "./memory";
import type { DeliveryDriver, Output } from "./delivery/driver";
import {
  Fanout,
  openDispatchedSession,
  openSession,
  streamEvent,
  type Listener,
  type SessionDeps,
} from "./stream";

function stored(id: string, more: Partial<StoredEvent> = {}): StoredEvent {
  return {
    id,
    tenant: "t",
    project: "web",
    adapter: "echo",
    source: "hook",
    target: "a",
    event: "ping",
    at: "2026-12-03T10:00:00.000Z",
    body: { n: 1 },
    verification: { ok: true, method: "echo", reason: null },
    held: false,
    sizeBytes: 9,
    headers: { "x-signature": "s" },
    ...more,
  };
}

function deps(
  store: EventStore = memoryStores().events,
  logs: string[] = [],
): SessionDeps & { readonly delivered: (event: StoredEvent) => void; readonly counted: string[] } {
  const counted: string[] = [];
  return {
    store,
    fanout: new Fanout(),
    now: () => Date.parse("2026-12-03T10:00:01.000Z"),
    log: (line) => logs.push(line),
    delivered: (event) => counted.push(event.id),
    counted,
  };
}

async function take(items: AsyncIterable<StreamItem>, count: number): Promise<StreamItem[]> {
  const seen: StreamItem[] = [];
  for await (const item of items) {
    seen.push(item);
    if (seen.length === count) {
      break;
    }
  }
  return seen;
}

describe("streamEvent", () => {
  it("is the stored event without its headers, with its summary as it is when sent", () => {
    expect(streamEvent(stored("e1", { test: true }))).toEqual({
      id: "e1",
      tenant: "t",
      project: "web",
      adapter: "echo",
      source: "hook",
      target: "a",
      event: "ping",
      at: "2026-12-03T10:00:00.000Z",
      body: { n: 1 },
      sizeBytes: 9,
      verification: { ok: true, method: "echo", reason: null },
      held: false,
      test: true,
      deliveries: { delivered: 0, failed: 0, pending: 0 },
      latencyMs: null,
    });
    expect(streamEvent(stored("e2")).test).toBe(false);
  });
});

describe("Fanout", () => {
  it("hands an event to its tenant's sessions that want it, or one subscriber's, and ends a tenant's", () => {
    const fanout = new Fanout();
    const got: string[] = [];
    let ended = 0;
    let resets = 0;
    const listener = (tenant: string, subscriber?: string) => ({
      tenant,
      ...(subscriber === undefined ? {} : { subscriber }),
      wants: (event: { readonly target: string }) => event.target !== "skip",
      push: (entry: { readonly event: StoredEvent; readonly redelivery: boolean }) =>
        got.push(`${tenant}/${subscriber ?? "-"}:${entry.event.id}:${String(entry.redelivery)}`),
      end: () => {
        ended += 1;
      },
      reset: () => {
        resets += 1;
      },
    });
    fanout.add(listener("t", "a"));
    const remove = fanout.add(listener("t"));
    fanout.add(listener("u"));
    expect(fanout.publish(stored("e1"))).toBe(2);
    expect(fanout.publish(stored("e2"), { subscriber: "a", redelivery: true })).toBe(1);
    expect(fanout.publish(stored("e3", { target: "skip" }))).toBe(0);
    remove();
    expect(fanout.size()).toBe(2);
    fanout.reset("t", "a");
    fanout.reset("u", "a");
    expect(resets).toBe(1);
    fanout.closeTenant("t", "deleted");
    expect(ended).toBe(1);
    expect(got).toEqual(["t/a:e1:false", "t/-:e1:false", "t/a:e2:true"]);
  });
});

describe("a session", () => {
  it("reads the stored events after since, then the live ones, each once", async () => {
    const store = memoryStores().events;
    for (const id of ["a1", "a2", "a3"]) {
      await store.append(stored(id));
    }
    const d = deps(store);
    const session = openSession(d, { tenant: "t", allowed: () => true, filters: [], since: "a1" });
    const reading = take(session.items, 3);
    await new Promise((resolve) => setTimeout(resolve, 5));
    d.fanout.publish(stored("a3"));
    d.fanout.publish(stored("a4"));
    const items = await reading;
    expect(
      items.map((item) =>
        item.kind === "event" ? item.event.id : item.kind === "gap" ? item.since : item.kind,
      ),
    ).toEqual(["a2", "a3", "a4"]);
    session.close();
    expect(d.fanout.size()).toBe(0);
  });

  it("says when since is gone, reads the store in pages, and keeps to the project, filters and scope", async () => {
    const store = memoryStores().events;
    for (let index = 0; index < 205; index++) {
      await store.append(
        stored(`b${String(index).padStart(3, "0")}`, { project: index === 3 ? "api" : "web" }),
      );
    }
    const d = deps(store);
    const session = openSession(d, {
      tenant: "t",
      allowed: (event) => event.id !== "b004",
      filters: ["web:**:**"],
      project: "web",
      since: "gone",
    });
    const items = await take(session.items, 204);
    session.close();
    expect(items[0]).toEqual({ kind: "gap", since: "gone" });
    const ids = items.slice(1).map((item) => (item.kind === "event" ? item.event.id : ""));
    expect(ids).toHaveLength(203);
    expect(ids).not.toContain("b003");
    expect(ids).not.toContain("b004");
    expect(ids.at(-1)).toBe("b204");
  });

  it("records each delivery to a subscriber, a redelivery too, and logs a record that fails", async () => {
    const store = memoryStores().events;
    await store.append(stored("c1"));
    const logs: string[] = [];
    const d = deps(store, logs);
    const session = openSession(d, {
      tenant: "t",
      subscriber: "laptop",
      allowed: () => true,
      filters: [],
      since: "c0",
    });
    // A gap (c0 was never kept), c1 from the store, c1 again as a redelivery, then c2.
    const reading = take(session.items, 4);
    await new Promise((resolve) => setTimeout(resolve, 5));
    d.fanout.publish(stored("c1"), { redelivery: true });
    d.fanout.publish(stored("c1"));
    d.fanout.publish(stored("c2"));
    await reading;
    session.close();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(d.counted).toEqual(["c1", "c1", "c2"]);
    expect(
      (await store.deliveries("t", "c1")).map(
        (each) => `${each.attempt}:${String(each.redelivery)}:${String(each.latencyMs)}`,
      ),
    ).toEqual(["1:false:1000", "2:true:1000"]);
    const broken: EventStore = {
      ...store,
      deliveries: () => Promise.reject(new Error("store down")),
    };
    const failing = deps(broken, logs);
    const other = openSession(failing, {
      tenant: "t",
      subscriber: "laptop",
      allowed: () => true,
      filters: [],
    });
    const next = take(other.items, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    failing.fanout.publish(stored("c3"));
    await next;
    other.close();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(logs).toEqual(["recording a delivery failed: store down"]);
  });

  it("ends when closed while it waits, and when its tenant's sessions are ended", async () => {
    const d = deps();
    const session = openSession(d, { tenant: "t", allowed: () => true, filters: [] });
    const reading = take(session.items, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(session.ended()).toBeUndefined();
    d.fanout.closeTenant("t", "suspended");
    expect(await reading).toEqual([]);
    expect(session.ended()).toBe("suspended");
    const closed = openSession(d, { tenant: "t", allowed: () => true, filters: [] });
    closed.close();
    expect(await take(closed.items, 1)).toEqual([]);
    expect(closed.ended()).toBeUndefined();
  });
});

/** A fanout that keeps the listeners it was given, to call them as the gateway would. */
class Spy extends Fanout {
  readonly added: Listener[] = [];

  override add(listener: Listener): () => void {
    this.added.push(listener);
    return super.add(listener);
  }
}

/** A driver that answers nothing and remembers the session's output and what it was offered. */
function fakeDriver(): DeliveryDriver & { output?: Output; offered: string[]; received: number } {
  const fake: DeliveryDriver & { output?: Output; offered: string[]; received: number } = {
    offered: [],
    received: 0,
    connect: (_request, output) => {
      fake.output = output;
      return Promise.resolve();
    },
    disconnect: () => Promise.resolve(),
    offer: () => Promise.resolve(0),
    offerTo: (_connection, event) => {
      fake.offered.push(event.id);
      return Promise.resolve();
    },
    receive: () => {
      fake.received += 1;
      return Promise.resolve();
    },
    tick: () => Promise.resolve(),
    restore: () => Promise.resolve(),
    replay: () => Promise.resolve(0),
    drop: () => Promise.resolve(0),
    reconcile: () => Promise.resolve(),
    expire: () => Promise.resolve(),
    inUse: () => Promise.resolve(new Set()),
    instances: () => [],
  };
  return fake;
}

const DISPATCHED = {
  tenant: "t",
  subscriber: "workers",
  connection: "c1",
  instance: "a",
  prefetch: null,
  wants: (event: { readonly target: string | null }) => event.target !== "skip",
  catchUp: true,
} as const;

describe("a dispatched session", () => {
  it("catches up page by page through the driver, past what it does not want", async () => {
    const store = memoryStores().events;
    await store.append(stored("a000"));
    for (let index = 1; index <= 201; index += 1) {
      await store.append(
        stored(`a${String(index).padStart(3, "0")}`, { target: index === 5 ? "skip" : "a" }),
      );
    }
    const driver = fakeDriver();
    const session = openDispatchedSession(
      { store, fanout: new Fanout(), driver },
      { ...DISPATCHED, since: "a000" },
    );
    const iterator = session.items[Symbol.asyncIterator]();
    const waiting = iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(driver.offered).toHaveLength(200);
    driver.output?.push({ kind: "gap", since: "x" });
    expect((await waiting).value).toEqual({ kind: "gap", since: "x" });
    await session.receive("not json");
    await session.receive(JSON.stringify({ type: "extend", deliveries: [{ delivery: "dl_1" }] }));
    expect(driver.received).toBe(1);
    session.close();
    expect((await iterator.next()).done).toBe(true);
  });

  it("reads no catch-up once closed, and ignores what the fanout pushes it", async () => {
    const fanout = new Spy();
    const driver = fakeDriver();
    const session = openDispatchedSession(
      { store: memoryStores().events, fanout, driver },
      { ...DISPATCHED, since: "a000" },
    );
    const [listener] = fanout.added;
    expect(listener?.wants(stored("e1"))).toBe(false);
    listener?.push({ event: stored("e1"), redelivery: false });
    session.close();
    session.close();
    expect(await take(session.items, 1)).toEqual([]);
    expect(driver.offered).toEqual([]);
  });
});

describe("a plain session's listener", () => {
  it("closes on a reset, and takes no client messages", async () => {
    const d = deps();
    const fanout = new Spy();
    const session = openSession(
      { ...d, fanout },
      { tenant: "t", subscriber: "s", allowed: () => true, filters: [] },
    );
    await session.receive("anything");
    fanout.added[0]?.reset();
    expect(await take(session.items, 1)).toEqual([]);
    expect(session.ended()).toBeUndefined();
  });
});
