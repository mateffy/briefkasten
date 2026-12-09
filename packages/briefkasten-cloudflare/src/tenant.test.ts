import { PUSH_DELIVERY, verifyWebhook, type DesiredConfig } from "briefkasten";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Directory, directoryClient } from "./directory";
import {
  FakeSocket,
  SUBSCRIBER_TOKEN,
  desiredConfig,
  fakeEnv,
  fakeFactory,
  fakeNamespace,
  fakeSql,
  fakeState,
  githubDelivery,
  signingKeys,
  type FakeState,
  type Keys,
} from "./test/fakes";
import type { Env } from "./runtime";
import { INSTANCE, OBJECT_HEADER, TenantHost } from "./tenant";

const ADMIN = "admin-token-for-tests";
const T0 = Date.parse("2026-12-03T14:00:00Z");
const DAY = 86_400_000;

interface Setup {
  readonly host: TenantHost;
  readonly state: FakeState;
  readonly env: Env;
  readonly keys: Keys;
  readonly logs: string[];
  readonly clock: { now: number };
}

async function setup(
  options: {
    readonly directory?: Env["DIRECTORY"];
    readonly state?: FakeState;
    readonly keys?: Keys;
    readonly outbound?: (request: Request) => Promise<Response>;
  } = {},
): Promise<Setup> {
  const keys = options.keys ?? (await signingKeys());
  const directory = options.directory ?? fakeNamespace(() => new Directory(fakeState()));
  const env = fakeEnv({
    DIRECTORY: directory,
    ADMIN_TOKEN: ADMIN,
    CONFIG_VERIFY_KEY: keys.publicKey,
    VERSION: "1.2.3",
  });
  const state = options.state ?? fakeState();
  const logs: string[] = [];
  const clock = { now: T0 };
  const host = new TenantHost({
    state,
    env,
    factory: fakeFactory,
    now: () => clock.now,
    log: (line) => logs.push(line),
    ...(options.outbound === undefined ? {} : { outbound: options.outbound }),
  });
  return { host, state, env, keys, logs, clock };
}

async function push(s: Setup, config: DesiredConfig): Promise<Response> {
  const envelope = {
    config,
    signature: { alg: "Ed25519", keyId: "k1", value: await s.keys.sign(config) },
  };
  return s.host.fetch(
    new Request(`https://inbox.example/api/v1/tenants/${config.tenant}/config`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ADMIN}`,
        "content-type": "application/json",
        [OBJECT_HEADER]: config.tenant,
      },
      body: JSON.stringify(envelope),
    }),
  );
}

async function deliver(s: Setup): Promise<Response> {
  const delivery = await githubDelivery();
  return s.host.fetch(
    new Request("https://inbox.example/t/acme/hooks/acme-shop/github", {
      method: "POST",
      headers: { ...delivery.headers, [OBJECT_HEADER]: "acme" },
      body: delivery.body,
    }),
  );
}

function streamRequest(query = ""): Request {
  return new Request(`https://inbox.example/t/acme/api/v1/stream${query}`, {
    headers: {
      authorization: `Bearer ${SUBSCRIBER_TOKEN}`,
      upgrade: "websocket",
      [OBJECT_HEADER]: "acme",
    },
  });
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

async function pushed(): Promise<Setup> {
  const s = await setup();
  expect((await push(s, await desiredConfig("acme", 1))).status).toBe(200);
  return s;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TenantHost", () => {
  it("asks the runtime to answer ping with pong without waking the object", async () => {
    const { state } = await setup();
    expect(state.autoResponse).toEqual({ request: "ping", response: "pong" });
  });

  it("answers a tenant nobody pushed with 404 and creates nothing", async () => {
    const s = await setup();
    await s.host.wake();
    const response = await deliver(s);
    expect(response.status).toBe(404);
    expect(s.state.storage.sql.exec("SELECT name FROM sqlite_master").toArray()).toEqual([]);
  });

  it("opens the object without a tenant for requests that name none", async () => {
    const s = await setup();
    const response = await s.host.fetch(
      new Request("https://inbox.example/health", { headers: { [OBJECT_HEADER]: INSTANCE } }),
    );
    expect(await response.json()).toEqual({ ok: true, version: "1.2.3" });
  });

  it("takes a pushed config and tells the directory the tenant and its tokens", async () => {
    const s = await pushed();
    const directory = directoryClient(s.env);
    expect(await directory.tenants()).toEqual([{ name: "acme", status: "active" }]);
    expect(await directory.tenantOf("0".repeat(64))).toBeUndefined();
  });

  it("keeps a delivery, hands it to a WebSocket subscriber, and sets the retention alarm once", async () => {
    const s = await pushed();
    const upgraded = await s.host.fetch(streamRequest());
    expect(upgraded.headers.get("x-upgraded")).toBe("yes");
    expect((await deliver(s)).status).toBeLessThan(300);
    expect((await deliver(s)).status).toBeLessThan(300);
    await tick();
    const [socket] = s.state.sockets;
    expect(socket?.messages()).toHaveLength(2);
    expect(s.state.alarm).toBe(T0 + 60 * 60 * 1000);
  });

  it("hands a socket's text messages to its session, ignores binary ones, and the alarm runs the dispatcher", async () => {
    const s = await pushed();
    await s.host.fetch(streamRequest());
    const [socket] = s.state.sockets;
    if (socket === undefined) {
      throw new Error("a socket");
    }
    await s.host.message(socket, '{"type":"extend","deliveries":[{"delivery":"x"}]}');
    await s.host.message(socket, new ArrayBuffer(2));
    await (await setup()).host.message(socket, "{}");
    s.state.alarm = null;
    await s.host.alarm();
    expect(s.state.alarm).toBe(T0 + 60 * 60 * 1000);
  });

  it("sets the alarm to a delivery's lease when its subscriber has receipts", async () => {
    const s = await setup();
    const base = await desiredConfig("acme", 1);
    const receipts = {
      timeoutSeconds: 30,
      attempts: 3,
      backoff: { kind: "fixed", initialSeconds: 1, maxSeconds: 10 },
      errors: true,
    } as const;
    await push(s, {
      ...base,
      subscribers: base.subscribers.map((each) => ({
        ...each,
        delivery: { mode: "all", receipts },
      })),
    });
    await s.host.fetch(streamRequest("?receipts=1&instance=box"));
    expect((await deliver(s)).status).toBeLessThan(300);
    await tick();
    expect(s.state.alarm).toBe(T0 + 30_000);
  });

  it("POSTs to a push subscriber's endpoint, signed, and retries on the alarm", async () => {
    const requests: Request[] = [];
    const answers = [500];
    const s = await setup({
      outbound: (request) => {
        requests.push(request);
        return Promise.resolve(new Response(null, { status: answers.shift() ?? 204 }));
      },
    });
    const secret = `whsec_${btoa("e".repeat(32))}`;
    const base = await desiredConfig("acme", 1);
    await push(s, {
      ...base,
      subscribers: base.subscribers.map((each) => ({
        ...each,
        delivery: PUSH_DELIVERY,
        endpoint: {
          id: "ep_acme",
          url: "https://app.example.com/hook",
          secrets: [{ value: secret, expiresAt: null }],
        },
      })),
    });
    expect((await deliver(s)).status).toBeLessThan(300);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    const [first] = requests;
    const body = (await first?.text()) ?? "";
    expect(
      await verifyWebhook(first?.headers ?? new Headers(), body, { secrets: [secret], now: T0 }),
    ).toMatchObject({ ok: true });
    await vi.waitFor(() => {
      expect(s.state.alarm).toBeGreaterThan(T0);
    });
    s.clock.now = s.state.alarm ?? T0;
    await s.host.alarm();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.headers.get("webhook-id")).toBe(first?.headers.get("webhook-id"));
  });

  it("serves the stream as SSE without an upgrade", async () => {
    const s = await pushed();
    const response = await s.host.fetch(
      new Request("https://inbox.example/api/v1/stream", {
        headers: { authorization: `Bearer ${SUBSCRIBER_TOKEN}`, [OBJECT_HEADER]: "acme" },
      }),
    );
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await response.body?.cancel();
  });

  it("reopens the sockets it kept while it slept, and misses no event", async () => {
    const s = await pushed();
    await s.host.fetch(streamRequest());
    expect((await deliver(s)).status).toBeLessThan(300);
    await tick();
    const [socket] = s.state.sockets;
    if (socket === undefined) {
      throw new Error("a socket");
    }
    // The object is evicted: a new host on the same storage and the same sockets.
    const woken = await setup({
      state: fakeState(s.state.storage.sql, [socket]),
      keys: s.keys,
      directory: s.env.DIRECTORY,
    });
    await woken.host.wake();
    expect((await deliver(woken)).status).toBeLessThan(300);
    await tick();
    expect(socket.messages()).toHaveLength(2);
  });

  it("closes the streams of a suspended tenant and of a deleted one", async () => {
    const s = await pushed();
    await s.host.fetch(streamRequest());
    expect((await push(s, await desiredConfig("acme", 2, { status: "suspended" }))).status).toBe(
      200,
    );
    await tick();
    expect(s.state.sockets[0]?.closedWith).toEqual({ code: 4403, reason: "tenant suspended" });
    const directory = directoryClient(s.env);
    expect(await directory.tenants()).toEqual([{ name: "acme", status: "suspended" }]);

    expect((await push(s, await desiredConfig("acme", 3))).status).toBe(200);
    await s.host.fetch(streamRequest());
    const deleted = await s.host.fetch(
      new Request("https://inbox.example/api/v1/tenants/acme", {
        method: "DELETE",
        headers: { authorization: `Bearer ${ADMIN}`, [OBJECT_HEADER]: "acme" },
      }),
    );
    expect(deleted.status).toBe(200);
    await tick();
    expect(s.state.sockets[1]?.closedWith).toEqual({ code: 4404, reason: "tenant deleted" });
    expect(await directory.tenants()).toEqual([]);
  });

  it("keeps working when the directory refuses a change", async () => {
    const broken = fakeNamespace(() => ({
      fetch: () => Promise.resolve(new Response("", { status: 500 })),
    }));
    const s = await setup({ directory: broken });
    expect((await push(s, await desiredConfig("acme", 1))).status).toBe(200);
    expect(s.logs).toContain("acme: the directory refused the change: the directory answered 500");
  });

  it("drops events past the retention when the alarm rings, and rings again", async () => {
    const s = await pushed();
    expect((await deliver(s)).status).toBeLessThan(300);
    s.state.alarm = null;
    s.clock.now = T0 + 4 * DAY;
    await s.host.alarm();
    expect(s.logs).toContain("acme: dropped 1 event(s) past retention");
    expect(s.state.alarm).toBe(T0 + 4 * DAY + 60 * 60 * 1000);
    s.state.alarm = 42;
    await s.host.alarm();
    expect(s.state.alarm).toBe(42);
  });

  it("does nothing when the alarm rings for an object without a tenant", async () => {
    const s = await setup();
    await s.host.alarm();
    await s.host.fetch(
      new Request("https://inbox.example/health", { headers: { [OBJECT_HEADER]: INSTANCE } }),
    );
    await s.host.alarm();
    expect(s.state.alarm).toBeNull();
  });

  it("forgets a socket the runtime closed, also before it opened", async () => {
    const s = await setup();
    s.host.closed(new FakeSocket());
    const opened = await pushed();
    await opened.host.fetch(streamRequest());
    const [socket] = opened.state.sockets;
    if (socket === undefined) {
      throw new Error("a socket");
    }
    opened.host.closed(socket);
    socket.close(1000, "bye");
    expect((await deliver(opened)).status).toBeLessThan(300);
    await tick();
    expect(socket.sent).toEqual([]);
  });

  it("warns on the console and reads the platform's clock by default", async () => {
    const lines: unknown[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      lines.push(line);
    });
    const keys = await signingKeys();
    const env = fakeEnv({
      DIRECTORY: fakeNamespace(() => new Directory(fakeState())),
      ADMIN_TOKEN: ADMIN,
      CONFIG_VERIFY_KEY: keys.publicKey,
    });
    const host = new TenantHost({ state: fakeState(fakeSql()), env, factory: fakeFactory });
    const config = await desiredConfig("acme", 1);
    const envelope = {
      config,
      signature: { alg: "Ed25519", keyId: "k1", value: await keys.sign(config) },
    };
    await host.fetch(
      new Request("https://inbox.example/api/v1/tenants/acme/config", {
        method: "PUT",
        headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
        body: JSON.stringify(envelope),
      }),
    );
    const delivery = await githubDelivery();
    await host.fetch(
      new Request("https://inbox.example/t/acme/hooks/acme-shop/github", {
        method: "POST",
        headers: delivery.headers,
        body: delivery.body,
      }),
    );
    expect(lines.some((line) => String(line).startsWith("acme/acme-shop/github"))).toBe(true);
  });
});
