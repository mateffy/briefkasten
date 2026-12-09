import { adapterRegistry } from "@briefkasten/presets";
import {
  BriefkastenError,
  PUSH_DELIVERY,
  WS_PROTOCOL,
  readSse,
  type EventStore,
  type StreamItem,
} from "briefkasten";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGateway } from "./gateway";
import {
  delivery,
  echoAdapter,
  json,
  memoryConfig,
  multi,
  outbox,
  personal,
  settingsFor,
  tenant,
  tokenFor,
  type World,
} from "./test-kit";
import { memoryStores } from "./memory";

afterEach(() => {
  vi.useRealTimers();
});

function post(world: World, path: string, secret: string, events: unknown): Promise<Response> {
  const sent = delivery(secret, events);
  return world.gateway.publicFetch(
    new Request(`http://gateway.test${path}`, {
      method: "POST",
      headers: sent.headers,
      body: sent.body,
    }),
  );
}

/** The first items of a stream response. */
async function firstItems(
  response: Response,
  count: number,
  controller: AbortController,
): Promise<StreamItem[]> {
  const items: StreamItem[] = [];
  if (response.body === null) {
    return items;
  }
  for await (const item of readSse(response.body, controller.signal)) {
    items.push(item);
    if (items.length === count) {
      break;
    }
  }
  return items;
}

describe("the public routes", () => {
  it("answer health, with the version when there is one", async () => {
    const world = await personal({ deps: { version: "1.2.3" } });
    expect(await json(await world.http("GET", "/health"))).toEqual({ ok: true, version: "1.2.3" });
    const plain = await personal();
    expect(
      await json(await plain.gateway.publicFetch(new Request("http://gateway.test/health/"))),
    ).toEqual({ ok: true });
  });

  it("keep a delivery's raw body for an operator when asked", async () => {
    const captured: string[] = [];
    const world = await personal({
      deps: {
        capture: (source, body) => {
          captured.push(`${source}: ${new TextDecoder().decode(body)}`);
          return Promise.resolve();
        },
      },
    });
    await post(world, "/hooks/web/hook", "s3cret", { event: "ping", target: "a" });
    expect(captured).toEqual(['hook: {"event":"ping","target":"a"}']);
  });

  it("take a delivery on a hook path and say not found to anything else", async () => {
    const world = await personal();
    expect(
      (
        await post(world, "/hooks/web/hook", "s3cret", {
          event: "ping",
          target: "a",
          body: { n: 1 },
        })
      ).status,
    ).toBe(202);
    const other = await world.gateway.publicFetch(new Request("http://gateway.test/nowhere"));
    expect(other.status).toBe(404);
    expect(await json(other)).toEqual({ error: { code: "not_found", message: "not found" } });
    const api = await world.gateway.publicFetch(new Request("http://gateway.test/api/v1/whoami"));
    expect(api.status).toBe(404);
    expect((await world.http("GET", "/")).status).toBe(404);
    expect((await world.http("POST", "/not-a-hook", { body: {} })).status).toBe(404);
  });

  it("answer an adapter that cannot be loaded as the API's error", async () => {
    const world = await personal({ adapters: [] });
    const response = await post(world, "/hooks/web/hook", "s3cret", {});
    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ error: { code: "bad_request" } });
  });

  it("serve the device sign-in page", async () => {
    const world = await personal();
    const page = await world.http("GET", "/device");
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("briefkasten login --approve");
  });
});

describe("the management API", () => {
  it("needs a token, and a manage token for a manager's operation", async () => {
    const world = await personal();
    const none = await world.http("GET", "/api/v1/projects");
    expect(none.status).toBe(401);
    expect(await json(none)).toEqual({
      error: { code: "unauthorized", message: "a bearer token is required" },
    });
    const subscriber = await world.http("GET", "/api/v1/projects", { token: "sub-token" });
    expect(subscriber.status).toBe(403);
    const unknown = await world.http("GET", "/api/v1/projects", { token: "nope" });
    expect(unknown.status).toBe(401);
    const manager = await world.http("GET", "/api/v1/projects/", { token: "manage-token" });
    expect(await json(manager)).toEqual({
      projects: [
        { name: "default", sources: 0 },
        { name: "web", sources: 1 },
      ],
    });
    expect(await json(await world.http("GET", "/api/v1/auth/methods"))).toEqual({
      instance: "self-hosted",
      methods: ["token"],
    });
  });

  it("reads the input from the query, the body and the path", async () => {
    const world = await personal();
    const created = await world.http("POST", "/api/v1/projects/web/sources", {
      token: "manage-token",
      body: { adapter: "echo", name: "second" },
    });
    expect(await json(created)).toMatchObject({ project: "web", name: "second", adapter: "echo" });
    const listed = await world.http("GET", "/api/v1/events?limit=5&project=web", {
      token: "manage-token",
    });
    expect(await json(listed)).toEqual({ events: [], next: null });
    const missing = await world.http("GET", "/api/v1/projects/no%20such/sources", {
      token: "manage-token",
    });
    expect(missing.status).toBe(400);
  });

  it("refuses a body that is not a JSON object, an input that does not parse, and a route nobody serves", async () => {
    const world = await personal();
    const broken = await world.http("POST", "/api/v1/projects", {
      token: "manage-token",
      body: "{",
    });
    expect(await json(broken)).toEqual({
      error: { code: "bad_request", message: "the body must be JSON" },
    });
    const list = await world.http("POST", "/api/v1/projects", { token: "manage-token", body: [] });
    expect(await json(list)).toEqual({
      error: { code: "bad_request", message: "the body must be a JSON object" },
    });
    const invalid = await world.http("POST", "/api/v1/projects", {
      token: "manage-token",
      body: { name: "Bad Name" },
    });
    expect(invalid.status).toBe(400);
    const nowhere = await world.http("GET", "/api/v1/nowhere", { token: "manage-token" });
    expect(await json(nowhere)).toEqual({
      error: { code: "not_found", message: "no route GET /nowhere" },
    });
  });

  it("answers an unexpected failure as internal, and a device sign-in's state in RFC 8628's words", async () => {
    const failing = await personal({
      deps: {
        verifiers: [
          {
            verify: () => Promise.reject(new Error("the verifier broke")),
          },
        ],
      },
    });
    const broken = await failing.http("GET", "/api/v1/whoami", { token: "unknown" });
    expect(broken.status).toBe(500);
    expect(await json(broken)).toEqual({
      error: { code: "internal", message: "the verifier broke" },
    });
    const device = await personal({ document: { auth: { device: true } } });
    const started = await json(await device.http("POST", "/api/v1/auth/device", { body: {} }));
    const code =
      typeof started === "object" && started !== null && "device_code" in started
        ? String(started.device_code)
        : "";
    const pending = await device.http("POST", "/api/v1/auth/token", {
      body: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: code },
    });
    expect(pending.status).toBe(400);
    expect(await json(pending)).toEqual({ error: "authorization_pending" });
  });

  it("offers email sign-in when it has a mailer", async () => {
    const world = await personal({
      document: { auth: { email: true } },
      deps: { mailer: outbox() },
    });
    expect(await json(await world.http("GET", "/api/v1/auth/methods"))).toEqual({
      instance: "self-hosted",
      methods: ["email_code", "token"],
    });
  });

  it("refuses tenants outside multi mode, even to an admin", async () => {
    const world = await personal({
      deps: {
        verifiers: [{ verify: () => Promise.resolve({ kind: "admin" as const, name: "root" }) }],
      },
    });
    const refused = await world.http("GET", "/api/v1/tenants", { token: "anything" });
    expect(refused.status).toBe(501);
    const tenantsOnly = await multi();
    const manager = await tenantsOnly.http("GET", "/api/v1/tenants", { token: "acme-manage" });
    expect(await json(manager)).toEqual({
      error: { code: "forbidden", message: "this needs an admin token" },
    });
  });

  it("lets an admin act on a tenant it names in the Briefkasten-Tenant header", async () => {
    const world = await multi();
    const named = await world.http("GET", "/api/v1/projects", {
      token: "admin-token",
      tenant: "t_acme",
    });
    expect(await json(named)).toEqual({
      projects: [
        { name: "default", sources: 0 },
        { name: "shop", sources: 1 },
      ],
    });
    const unnamed = await world.http("GET", "/api/v1/projects", { token: "admin-token" });
    expect(await json(unnamed)).toEqual({
      error: {
        code: "bad_request",
        message: "an admin token names the tenant: the briefkasten-tenant header",
      },
    });
    const own = await world.http("GET", "/api/v1/projects", {
      token: "acme-manage",
      tenant: "t_acme",
    });
    expect(own.status).toBe(200);
    const other = await world.http("GET", "/api/v1/projects", {
      token: "acme-manage",
      tenant: "t_other",
    });
    expect(other.status).toBe(403);
    // An operation that acts on no tenant ignores the header.
    const tenants = await world.http("GET", "/api/v1/tenants", {
      token: "admin-token",
      tenant: "t_acme",
    });
    expect(await json(tenants)).toMatchObject({ tenants: [{ name: "t_acme" }] });
    // The literal path wins over a tenant's.
    const usage = await world.http("GET", "/api/v1/tenants/usage?by=day", { token: "admin-token" });
    expect(await json(usage)).toMatchObject({ by: ["day"], rows: [] });
  });

  it("runs an operation in process as a principal, on a tenant when named", async () => {
    const world = await multi();
    const admin = { kind: "admin" as const, name: "root" };
    expect(await world.gateway.call("projects.list", {}, admin, "t_acme")).toEqual({
      projects: [
        { name: "default", sources: 0 },
        { name: "shop", sources: 1 },
      ],
    });
    await expect(
      world.gateway.call("projects.create", { name: "Bad" }, admin, "t_acme"),
    ).rejects.toThrow(BriefkastenError);
  });
});

describe("the stream", () => {
  it("needs a token, and an admin names the tenant", async () => {
    const world = await multi();
    expect((await world.http("GET", "/api/v1/stream")).status).toBe(401);
    const unnamed = await world.http("GET", "/api/v1/stream", { token: "admin-token" });
    expect(await json(unnamed)).toMatchObject({ error: { code: "bad_request" } });
    const unknown = await world.http("GET", "/api/v1/stream", {
      token: "admin-token",
      tenant: "t_none",
    });
    expect(unknown.status).toBe(404);
    const other = await world.http("GET", "/api/v1/stream", {
      token: "acme-sub",
      tenant: "t_none",
    });
    expect(other.status).toBe(403);
  });

  it("refuses a suspended tenant's stream as tenant_suspended", async () => {
    const world = await multi({
      tenants: [
        tenant("t_acme", { status: "suspended", tokens: { s: await tokenFor("s", "subscribe") } }),
      ],
    });
    const refused = await world.http("GET", "/api/v1/stream", { token: "s" });
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({ error: { code: "tenant_suspended" } });
  });

  it("sends a subscriber the stored events after since, then live ones, as named frames", async () => {
    const world = await personal();
    await post(world, "/hooks/web/hook", "s3cret", [
      { event: "ping", target: "one", body: { n: 1 } },
      { event: "ping", target: "two", body: { n: 2 } },
    ]);
    const [first] = await world.store
      .list("default", { limit: 10 })
      .then((events) => events.toReversed());
    const controller = new AbortController();
    const response = await world.gateway.fetch(
      new Request("http://gateway.test/api/v1/stream?project=web&filter=web:*:*:**", {
        headers: { authorization: "Bearer sub-token", "last-event-id": first?.id ?? "" },
        signal: controller.signal,
      }),
    );
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const reading = firstItems(response, 2, controller);
    await post(world, "/hooks/web/hook", "s3cret", {
      event: "ping",
      target: "three",
      body: { n: 3 },
    });
    const items = await reading;
    controller.abort();
    expect(
      items.map((item) =>
        item.kind === "event" ? item.event.target : item.kind === "gap" ? item.since : item.kind,
      ),
    ).toEqual(["two", "three"]);
    expect(items[0]).toMatchObject({
      kind: "event",
      event: { tenant: "default", project: "web", adapter: "echo", source: "hook", test: false },
    });
  });

  it("sends an admin everything of the tenant it names, and a tenant's own stream at /t/<tenant>/api/v1/stream", async () => {
    const world = await multi();
    const controller = new AbortController();
    const admin = await world.gateway.fetch(
      new Request("http://gateway.test/api/v1/stream", {
        headers: { authorization: "Bearer admin-token", "briefkasten-tenant": "t_acme" },
        signal: controller.signal,
      }),
    );
    const subscriber = await world.gateway.publicFetch(
      new Request("http://gateway.test/t/t_acme/api/v1/stream?since=", {
        headers: { authorization: "Bearer acme-sub" },
        signal: controller.signal,
      }),
    );
    const both = Promise.all([
      firstItems(admin, 1, controller),
      firstItems(subscriber, 1, controller),
    ]);
    await post(world, "/t/t_acme/hooks/shop/github", "s3cret", {
      event: "ping",
      target: "a",
      body: { n: 1 },
    });
    const [seen, delivered] = await both;
    controller.abort();
    expect(seen[0]).toMatchObject({ kind: "event", event: { target: "a" } });
    expect(delivered[0]).toMatchObject({ kind: "event", event: { target: "a" } });
    const personalWorld = await personal();
    const notServed = await personalWorld.gateway.publicFetch(
      new Request("http://gateway.test/t/default/api/v1/stream", {
        headers: { authorization: "Bearer sub-token" },
      }),
    );
    expect(notServed.status).toBe(404);
  });

  it("opens a WebSocket's session with the protocol it offers, or refuses it", async () => {
    const world = await personal();
    const opening = await world.gateway.openStream(
      new Request("http://gateway.test/api/v1/stream", {
        headers: { "sec-websocket-protocol": `${WS_PROTOCOL}, bearer.sub-token` },
      }),
    );
    expect(opening.kind).toBe("session");
    if (opening.kind === "session") {
      expect(opening.protocol).toBe(WS_PROTOCOL);
      opening.session.close();
    }
    const plain = await world.gateway.openStream(
      new Request("http://gateway.test/api/v1/stream", {
        headers: { "sec-websocket-protocol": "bearer.sub-token" },
      }),
    );
    expect(plain.kind === "session" ? plain.protocol : "refused").toBeUndefined();
    if (plain.kind === "session") {
      plain.session.close();
    }
    const empty = await world.gateway.openStream(
      new Request("http://gateway.test/api/v1/stream", {
        headers: { authorization: "Bearer \u00a0" },
      }),
    );
    expect(empty.kind).toBe("refused");
  });

  it("keeps an idle stream open with heartbeats, and ends when the reader goes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const world = await personal();
    const response = await world.http("GET", "/api/v1/stream", { token: "sub-token" });
    const reader = response.body?.getReader();
    const reading = reader?.read();
    vi.advanceTimersByTime(25_000);
    const chunk = await reading;
    expect(new TextDecoder().decode(chunk?.value)).toBe(": ping\n\n");
    await reader?.cancel();
    vi.advanceTimersByTime(25_000);
  });

  it("closes the stream when its session ends", async () => {
    const world = await multi();
    const response = await world.http("GET", "/api/v1/stream", { token: "acme-sub" });
    const text = response.text();
    await world.gateway.call(
      "tenants.update",
      { tenant: "t_acme", status: "suspended" },
      { kind: "admin", name: "root" },
    );
    expect(await text).toBe("");
  });
});

describe("the gateway's life", () => {
  it("starts every source with its hook URL, logs a start that fails, and lists the hooks", async () => {
    const world = await personal({
      tenants: [
        tenant("default", {
          projects: {
            web: {
              sources: {
                hook: { adapter: "echo", options: {}, secrets: [{ value: "a", expiresAt: null }] },
                broken: {
                  adapter: "echo",
                  options: {},
                  secrets: [{ value: "b", expiresAt: null }],
                },
              },
              routes: [],
            },
          },
        }),
      ],
    });
    await world.gateway.start();
    await world.gateway.close();
    expect(world.started).toEqual([
      "hook:https://hooks.example.com/hooks/web/hook",
      "broken:https://hooks.example.com/hooks/web/broken",
    ]);
    expect(world.logs).toContain("default/web/broken: start failed: no provider");
    expect(world.gateway.hooks()).toEqual([
      {
        tenant: "default",
        project: "web",
        source: "hook",
        adapter: "echo",
        hookUrl: "https://hooks.example.com/hooks/web/hook",
      },
      {
        tenant: "default",
        project: "web",
        source: "broken",
        adapter: "echo",
        hookUrl: "https://hooks.example.com/hooks/web/broken",
      },
    ]);
  });

  it("starts a source without a hook URL when the instance has no public URL", async () => {
    const world = await personal({ document: { server: { port: 3000 } } });
    await world.gateway.start();
    await world.gateway.close();
    expect(world.started).toEqual(["hook:-"]);
  });

  it("prunes each tenant's events past its retention, now and every ten minutes, and logs a failure", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const settings = await settingsFor({ mode: "personal" });
    const { events, kv, delivery: deliveryStore } = memoryStores();
    const pruned: number[] = [];
    let fail = false;
    const store: EventStore = {
      ...events,
      prune: (tenantName, before) => {
        pruned.push(before);
        return fail ? Promise.reject(new Error("disk full")) : events.prune(tenantName, before);
      },
    };
    const logs: string[] = [];
    const gateway = await createGateway({
      config: memoryConfig(settings, [tenant("default")]),
      store,
      kv,
      delivery: deliveryStore,
      adapters: adapterRegistry([echoAdapter()]),
      runtime: { now: () => 10 * 86_400_000, random: (size) => new Uint8Array(size) },
      log: (line) => logs.push(line),
    });
    await gateway.start();
    fail = true;
    vi.advanceTimersByTime(10 * 60 * 1000);
    await vi.waitFor(() => {
      expect(logs).toContain("pruning failed: disk full");
    });
    await gateway.close();
    expect(pruned).toEqual([7 * 86_400_000, 7 * 86_400_000]);
  });

  it("loads the config again on reload, and runs on the platform's clock and randomness by default", async () => {
    const settings = await settingsFor({ mode: "personal" });
    const config = memoryConfig(settings, [tenant("default")]);
    const { events, kv, delivery: deliveryStore } = memoryStores();
    const gateway = await createGateway({
      config,
      store: events,
      kv,
      delivery: deliveryStore,
      adapters: adapterRegistry([]),
    });
    expect(gateway.hooks()).toEqual([]);
    await config.apply("default", { kind: "project.create", project: "web" });
    await config.apply("default", {
      kind: "source.create",
      project: "web",
      source: "hook",
      adapter: "echo",
      options: {},
      secret: "s",
      at: 0,
    });
    await gateway.reload();
    expect(gateway.hooks()).toHaveLength(1);
    // Pushes go out over the platform's fetch: here to a port nothing listens on.
    await config.apply("default", {
      kind: "token.create",
      name: "hooks",
      token: {
        scope: "subscribe",
        project: null,
        filters: [],
        tokenSha256: "0".repeat(64),
        createdAt: "",
        delivery: PUSH_DELIVERY,
      },
      endpoint: {
        id: "ep_hooks",
        url: "http://127.0.0.1:9/hook",
        secret: `whsec_${btoa("k".repeat(32))}`,
        at: 0,
      },
    });
    await gateway.reload();
    const checked = await gateway.call(
      "subscribers.verifyEndpoint",
      { subscriber: "hooks" },
      {
        kind: "tenant",
        tenant: "default",
        scope: "manage",
        name: "ops",
        project: null,
        filters: [],
      },
    );
    expect(checked).toMatchObject({ verified: false, status: null });
    // Without a log, a failed start is silent.
    await gateway.start();
    await gateway.close();
  });
});
