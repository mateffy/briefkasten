import type { DeliveryPolicy, Principal, StreamItem, Tenant } from "briefkasten";
import { describe, expect, it, vi } from "vitest";
import { memoryStores } from "./memory";
import { gatewayDelivery } from "./gateway-delivery";
import { ALL_RECEIPTS, offlinePush, subscriber } from "./test/dispatch-kit";
import { T0 } from "./test/store-contract";
import { multi, personal, tenant, tokenFor, type World } from "./test-kit";
import { Fanout, type StreamSession } from "./stream";

function deliveryParts() {
  const { events, delivery: store } = memoryStores();
  const acme = tenant("acme", { tokens: { workers: subscriber(ALL_RECEIPTS) } });
  const runtime = { now: () => T0, random: (size: number) => new Uint8Array(size) };
  return gatewayDelivery({
    store: events,
    delivery: store,
    fanout: new Fanout(),
    runtime,
    log: () => undefined,
    tenant: (name) => (name === "acme" ? acme : undefined),
    push: offlinePush(runtime),
  });
}

const SUBSCRIBER = {
  kind: "tenant",
  tenant: "acme",
  scope: "subscribe",
  name: "workers",
  project: null,
  filters: [],
} as const;

const post = (body: unknown): Request =>
  new Request("http://gw/api/v1/stream/receipts", {
    method: "POST",
    body: JSON.stringify(body),
  });

describe("the gateway's delivery", () => {
  it("takes an SSE client's receipts only from a subscriber, in the posted shape", async () => {
    const parts = deliveryParts();
    await expect(parts.receipts(post({}), undefined)).rejects.toThrow("a subscriber's token");
    await expect(parts.receipts(post({ instance: "a" }), SUBSCRIBER)).rejects.toThrow();
    const answer = await parts.receipts(
      post({
        instance: "a",
        messages: [
          { type: "receipts", receipts: [{ delivery: "dl_gone", outcome: "done", durationMs: 1 }] },
        ],
      }),
      SUBSCRIBER,
    );
    expect(answer.status).toBe(204);
    parts.close();
  });

  it("refuses a session without the receipts its subscriber needs, or with a bad instance", () => {
    const parts = deliveryParts();
    const acme = tenant("acme", { tokens: { workers: subscriber(ALL_RECEIPTS) } });
    const session = (query: string) => () =>
      parts.session(new URL(`http://gw/api/v1/stream${query}`), acme, "workers", ALL_RECEIPTS, {
        wants: () => true,
      });
    expect(session("")).toThrow("connect with the SDK");
    expect(session("?receipts=1&instance=%20")).toThrow("instance");
    expect(session("?receipts=1&instance=box").call(undefined).ended()).toBeUndefined();
  });

  it("refuses a stream to a subscriber whose events are POSTed to its endpoint", () => {
    const parts = deliveryParts();
    const endpoint = {
      id: "ep_hooks",
      url: "https://app.example.com/hook",
      secrets: [{ value: "whsec_x", expiresAt: null }],
    };
    const acme = tenant("acme", { tokens: { hooks: subscriber(ALL_RECEIPTS, { endpoint }) } });
    expect(() =>
      parts.session(new URL("http://gw/api/v1/stream?receipts=1"), acme, "hooks", ALL_RECEIPTS, {
        wants: () => true,
      }),
    ).toThrow("subscriber hooks has an endpoint");
  });
});

/**
 * The gateway with subscribers in mode `one` and with receipts: the stream refuses a client
 * that does not declare receipts, says hello, hands out deliveries, takes receipts over the
 * socket and over the SSE POST, keeps to the plan's caps, and answers the delivery operations.
 */

const MANAGER: Principal = {
  kind: "tenant",
  tenant: "default",
  scope: "manage",
  name: "admin",
  project: null,
  filters: [],
};

const RECEIPTS = {
  timeoutSeconds: 5,
  attempts: 2,
  backoff: { kind: "fixed", initialSeconds: 1, maxSeconds: 60 },
  errors: true,
} as const;

/** The limits of a world's one tenant. */
function limitsOf(world: World): Tenant["limits"] {
  const [first] = world.config.tenantsNow();
  if (first === undefined) {
    throw new Error("no tenant");
  }
  return first.limits;
}

async function withPolicy(
  delivery: DeliveryPolicy,
  maxInstances: number | null = null,
): Promise<World> {
  const base = await personal();
  return personal({
    tenants: [
      tenant("default", {
        projects: base.config.tenantsNow()[0]?.projects ?? {},
        limits: {
          ...limitsOf(base),
          delivery: { modes: ["all", "one"], receipts: true, maxInstances, maxInFlight: 50 },
        },
        tokens: {
          admin: await tokenFor("manage-token", "manage"),
          watcher: await tokenFor("sub-token", "subscribe", { delivery }),
        },
      }),
    ],
  });
}

async function open(world: World, query: string): Promise<StreamSession> {
  const opening = await world.gateway.openStream(
    new Request(`http://gateway.test/api/v1/stream${query}`, {
      headers: { authorization: "Bearer sub-token" },
    }),
  );
  if (opening.kind === "refused") {
    throw new Error(`${opening.response.status} ${await opening.response.text()}`);
  }
  return opening.session;
}

/** The next `count` items of a session. */
async function next(session: StreamSession, count: number): Promise<StreamItem[]> {
  const iterator = session.items[Symbol.asyncIterator]();
  const items: StreamItem[] = [];
  while (items.length < count) {
    const step = await iterator.next();
    if (step.done === true) {
      break;
    }
    items.push(step.value);
  }
  return items;
}

async function emit(world: World, target = "t"): Promise<string> {
  const { id } = await world.gateway.call(
    "events.emit",
    { project: "web", source: "hook", event: "ping", target },
    MANAGER,
  );
  return id;
}

describe("a subscriber with delivery receipts", () => {
  it("is refused without receipts=1, and with a bad instance id", async () => {
    const world = await withPolicy({ mode: "all", receipts: RECEIPTS });
    await expect(open(world, "")).rejects.toThrow("receipts_required");
    await expect(open(world, "?receipts=1&instance=no%20spaces")).rejects.toThrow("instance:");
    const response = await world.http("GET", "/api/v1/stream", { token: "sub-token" });
    expect(response.status).toBe(400);
  });

  it("says hello, hands a delivery, and settles it with a receipt over the socket", async () => {
    const world = await withPolicy({ mode: "all", receipts: RECEIPTS });
    const session = await open(world, "?receipts=1&instance=box&prefetch=0");
    const [hello] = await next(session, 1);
    expect(hello).toMatchObject({
      kind: "hello",
      hello: { instance: "box", mode: "all", prefetch: null },
    });
    const id = await emit(world);
    const [item] = await next(session, 1);
    const delivery = item?.kind === "event" ? item.delivery : undefined;
    expect(delivery?.attempt).toBe(1);
    await session.receive("ping");
    await session.receive(
      JSON.stringify({
        type: "receipts",
        receipts: [{ delivery: delivery?.id, outcome: "done", durationMs: 3 }],
      }),
    );
    const detail = await world.gateway.call("events.get", { id }, MANAGER);
    expect(detail.deliveryLog.map((each) => each.status)).toEqual(["done"]);
    expect(detail.deliveries).toMatchObject({ done: 1, pending: 0 });
    session.close();
    await session.receive("{}");
  });

  it("takes an SSE client's receipts over the POST, and refuses anyone but a subscriber", async () => {
    const world = await withPolicy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 1,
      receipts: RECEIPTS,
    });
    const session = await open(world, "?receipts=1");
    const [hello] = await next(session, 1);
    const instance = hello?.kind === "hello" ? hello.hello.instance : "";
    expect(instance).toMatch(/^i_[A-Za-z0-9]{12}$/);
    const id = await emit(world);
    const [item] = await next(session, 1);
    const delivery = item?.kind === "event" ? (item.delivery?.id ?? "") : "";
    const posted = await world.http("POST", "/api/v1/stream/receipts", {
      token: "sub-token",
      body: {
        instance,
        messages: [
          {
            type: "receipts",
            receipts: [{ delivery, outcome: "failed", durationMs: 1, error: { message: "no" } }],
          },
        ],
      },
    });
    expect(posted.status).toBe(204);
    expect((await world.gateway.call("events.get", { id }, MANAGER)).deliveryLog[0]).toMatchObject({
      status: "failed",
      error: { message: "no" },
    });
    expect(
      (await world.http("POST", "/api/v1/stream/receipts", { token: "manage-token", body: {} }))
        .status,
    ).toBe(401);
    expect(
      (
        await world.http("POST", "/api/v1/stream/receipts", {
          token: "sub-token",
          body: { instance },
        })
      ).status,
    ).toBe(400);
    const status = await world.gateway.call("delivery.status", { subscriber: "watcher" }, MANAGER);
    expect(status).toMatchObject({ subscriber: "watcher", backlog: 0, retrying: 1, dead: 0 });
    expect(status.instances[0]).toMatchObject({ instance, inFlight: 0 });
    expect(status.instances[0]?.lastReceiptAt).not.toBeNull();
    session.close();
  });

  it("keeps to the plan's cap of connected instances", async () => {
    const world = await withPolicy(
      { mode: "one", strategy: { kind: "random" }, prefetch: null, receipts: null },
      1,
    );
    const first = await open(world, "?instance=a");
    await next(first, 1);
    await expect(open(world, "?instance=b")).rejects.toThrow(
      "the plan allows 1 connected instance",
    );
    const again = await open(world, "?instance=a");
    again.close();
    first.close();
  });

  it("reconnects a subscriber's streams when its policy changes, and lists and handles its dead letters", async () => {
    const world = await withPolicy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 1,
      receipts: { ...RECEIPTS, attempts: 1 },
    });
    const session = await open(world, "?receipts=1&instance=box");
    await next(session, 1);
    const id = await emit(world);
    const [item] = await next(session, 1);
    const delivery = item?.kind === "event" ? (item.delivery?.id ?? "") : "";
    await session.receive(
      JSON.stringify({
        type: "receipts",
        receipts: [{ delivery, outcome: "failed", durationMs: 1 }],
      }),
    );
    const page = await world.gateway.call("deadLetters.list", { subscriber: "watcher" }, MANAGER);
    expect(page.deadLetters.map((each) => [each.id, each.attempts])).toEqual([[id, 1]]);
    expect((await world.gateway.call("deadLetters.list", { limit: 1 }, MANAGER)).next).toBe(id);
    expect(
      (await world.gateway.call("deadLetters.list", { before: id }, MANAGER)).deadLetters,
    ).toEqual([]);
    expect(
      await world.gateway.call("deadLetters.replay", { subscriber: "watcher", ids: [id] }, MANAGER),
    ).toEqual({ replayed: 1 });
    const [again] = await next(session, 1);
    expect(again?.kind === "event" ? again.delivery?.attempt : 0).toBe(1);
    expect(
      await world.gateway.call("deadLetters.drop", { subscriber: "watcher", all: true }, MANAGER),
    ).toEqual({ dropped: 0 });
    await expect(
      world.gateway.call("delivery.status", { subscriber: "admin" }, MANAGER),
    ).rejects.toThrow("no subscriber admin");
    await expect(
      world.gateway.call("deadLetters.list", { subscriber: "nobody" }, MANAGER),
    ).rejects.toThrow("no subscriber nobody");
    const updated = await world.gateway.call(
      "tokens.update",
      { id: "watcher", delivery: { mode: "all", receipts: null } },
      MANAGER,
    );
    expect(updated).toMatchObject({
      kind: "subscriber",
      delivery: { mode: "all", receipts: null },
    });
    // The session ends: its client reconnects under the new policy.
    expect(await next(session, 1)).toEqual([]);
    await expect(
      world.gateway.call(
        "tokens.update",
        { id: "admin", delivery: { mode: "all", receipts: null } },
        MANAGER,
      ),
    ).rejects.toThrow("no subscriber admin");
  });

  it("refuses a policy the plan does not allow, at its field", async () => {
    const world = await withPolicy({ mode: "all", receipts: null });
    const limited = await personal({
      tenants: [
        tenant("default", {
          limits: {
            ...limitsOf(world),
            delivery: { modes: ["all"], receipts: false, maxInstances: null, maxInFlight: null },
          },
          tokens: {
            admin: await tokenFor("manage-token", "manage"),
            watcher: await tokenFor("sub-token", "subscribe"),
          },
        }),
      ],
    });
    await expect(
      limited.gateway.call(
        "tokens.update",
        { id: "watcher", delivery: { mode: "all", receipts: RECEIPTS } },
        MANAGER,
      ),
    ).rejects.toThrow("delivery.receipts: the plan does not allow delivery receipts");
    await expect(
      limited.gateway.call(
        "tokens.create",
        {
          kind: "subscriber",
          name: "workers",
          delivery: { mode: "one", strategy: { kind: "random" }, prefetch: null, receipts: null },
        },
        MANAGER,
      ),
    ).rejects.toThrow("delivery.mode");
  });

  it("runs the timers on its own clock, and prunes what is past the retention", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const world = await withPolicy({
        mode: "one",
        strategy: { kind: "round-robin" },
        prefetch: 1,
        receipts: RECEIPTS,
      });
      const session = await open(world, "?receipts=1&instance=box");
      await next(session, 1);
      const id = await emit(world);
      await next(session, 1);
      world.clock.now += 5000;
      await vi.advanceTimersByTimeAsync(5000);
      const [revoke] = await next(session, 1);
      expect(revoke).toMatchObject({ kind: "revoke", reason: "expired" });
      expect((await world.gateway.call("events.get", { id }, MANAGER)).deliveryLog[0]?.status).toBe(
        "timeout",
      );
      await world.gateway.tick();
      world.clock.now += 10 * 86_400_000;
      await world.gateway.prune();
      session.close();
      await world.gateway.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks the runtime to wake it when given a waker, and takes receipts on a tenant's public stream", async () => {
    const wakes: number[] = [];
    const base = await withPolicy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 1,
      receipts: RECEIPTS,
    });
    const world = await personal({
      tenants: base.config.tenantsNow(),
      deps: { wake: (at) => wakes.push(at) },
    });
    const session = await open(world, "?receipts=1&instance=box");
    await next(session, 1);
    await emit(world);
    await next(session, 1);
    expect(wakes.length).toBeGreaterThan(0);
    const status = await world.gateway.call("delivery.status", { subscriber: "watcher" }, MANAGER);
    expect(status.instances[0]).toMatchObject({ inFlight: 1, lastReceiptAt: null });
    // A dead letter whose event is gone is left out of the list.
    await world.delivery.put({
      id: "dl_gone",
      tenant: "default",
      subscriber: "watcher",
      eventId: "gone",
      instance: null,
      state: "dead",
      attempt: 1,
      stickyKey: null,
      leaseUntil: null,
      notBefore: null,
      goneSince: null,
      lastError: null,
      updated: 0,
      past: [],
      redelivery: false,
    });
    expect((await world.gateway.call("deadLetters.list", {}, MANAGER)).deadLetters).toEqual([]);
    session.close();

    const hosted = await multi({
      tenants: [
        tenant("t_acme", {
          tokens: {
            laptop: await tokenFor("acme-sub", "subscribe", {
              delivery: { mode: "all", receipts: RECEIPTS },
            }),
          },
        }),
      ],
    });
    const response = await hosted.gateway.publicFetch(
      new Request("https://hooks.example.com/t/t_acme/api/v1/stream/receipts", {
        method: "POST",
        headers: { authorization: "Bearer acme-sub" },
        body: JSON.stringify({
          instance: "a",
          messages: [{ type: "extend", deliveries: [{ delivery: "x" }] }],
        }),
      }),
    );
    expect(response.status).toBe(204);
  });

  it("catches an all subscriber up after since, with a gap when since is gone", async () => {
    const world = await withPolicy({ mode: "all", receipts: RECEIPTS });
    const first = await emit(world);
    const second = await emit(world);
    const session = await open(world, `?receipts=1&instance=box&since=${first}`);
    const items = await next(session, 2);
    expect(items.map((item) => (item.kind === "event" ? item.event.id : item.kind))).toEqual([
      "hello",
      second,
    ]);
    session.close();
    // The same instance holds the second already: only the first comes again.
    const lost = await open(world, "?receipts=1&instance=box&since=gone");
    expect((await next(lost, 3)).map((item) => item.kind)).toEqual(["hello", "gap", "event"]);
    lost.close();
    expect(lost.ended()).toBeUndefined();
  });

  it("ends a dispatched session with its tenant's suspension", async () => {
    const hosted = await multi({
      tenants: [
        tenant("t_acme", {
          tokens: {
            laptop: await tokenFor("acme-sub", "subscribe", {
              delivery: { mode: "all", receipts: RECEIPTS },
            }),
          },
        }),
      ],
    });
    const opening = await hosted.gateway.openStream(
      new Request("http://gateway.test/t/t_acme/api/v1/stream?receipts=1", {
        headers: { authorization: "Bearer acme-sub" },
      }),
    );
    if (opening.kind === "refused") {
      throw new Error("refused");
    }
    await next(opening.session, 1);
    await hosted.gateway.call(
      "tenants.update",
      { tenant: "t_acme", status: "suspended" },
      { kind: "admin", name: "root" },
    );
    expect(await next(opening.session, 1)).toEqual([]);
    expect(opening.session.ended()).toBe("suspended");
  });

  it("reports a subscriber's failure rate and backlog, replays by id, and takes a project and a prefetch", async () => {
    const world = await withPolicy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 5,
      receipts: RECEIPTS,
    });
    const session = await open(world, "?receipts=1&instance=box&prefetch=2&project=web");
    const [hello] = await next(session, 1);
    expect(hello).toMatchObject({ kind: "hello", hello: { prefetch: 2 } });
    const answer = async (outcome: "done" | "failed"): Promise<void> => {
      await emit(world);
      const [item] = await next(session, 1);
      const delivery = item?.kind === "event" ? (item.delivery?.id ?? "") : "";
      await session.receive(
        JSON.stringify({ type: "receipts", receipts: [{ delivery, outcome, durationMs: 1 }] }),
      );
    };
    await answer("failed");
    await answer("done");
    session.close();
    await emit(world);
    const status = await world.gateway.call("delivery.status", { subscriber: "watcher" }, MANAGER);
    expect(status.errorRate.lastHour).toEqual({ done: 1, failed: 1, rate: 0.5 });
    expect(status.backlog).toBe(1);
    expect(
      await world.gateway.call(
        "deadLetters.replay",
        { subscriber: "watcher", ids: ["nothing"] },
        MANAGER,
      ),
    ).toEqual({ replayed: 0 });
    const bad = await world.gateway.fetch(
      new Request("http://gateway.test/api/v1/stream/receipts", {
        method: "POST",
        headers: { authorization: "Bearer sub-token" },
        body: "{",
      }),
    );
    expect(bad.status).toBe(400);

    expect(
      await world.gateway.call("deadLetters.replay", { subscriber: "watcher", all: true }, MANAGER),
    ).toEqual({ replayed: 0 });
    const fresh = await withPolicy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: null,
      receipts: null,
    });
    expect(
      (await fresh.gateway.call("delivery.status", { subscriber: "watcher" }, MANAGER)).backlog,
    ).toBe(0);
    const all = await withPolicy({ mode: "all", receipts: RECEIPTS });
    expect(
      (await all.gateway.call("delivery.status", { subscriber: "watcher" }, MANAGER)).backlog,
    ).toBeNull();
  });

  it("meters a redelivery to a default subscriber as one, like the dispatcher does", async () => {
    const world = await withPolicy({ mode: "all", receipts: null });
    const session = await open(world, "");
    const id = await emit(world);
    await next(session, 1);
    await world.gateway.call("events.redeliver", { id }, MANAGER);
    await next(session, 1);
    session.close();
    await vi.waitFor(async () => {
      const usage = await world.gateway.call("usage", { by: ["subscriber"] }, MANAGER);
      expect(usage.rows.find((row) => row.subscriber === "watcher")).toMatchObject({
        deliveries: 2,
        redeliveries: 1,
      });
    });
  });
});
