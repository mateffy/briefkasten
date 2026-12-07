import type { Adapter } from "briefkasten";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { UNLIMITED, delivery, personal, tenant, tokenFor, type World } from "./test-kit";

function post(
  world: World,
  path: string,
  body: string,
  headers: Record<string, string>,
): Promise<Response> {
  return world.gateway.publicFetch(
    new Request(`https://hooks.example.com${path}`, { method: "POST", headers, body }),
  );
}

function send(
  world: World,
  events: unknown,
  secret = "s3cret",
  headers: Record<string, string> = {},
): Promise<Response> {
  const sent = delivery(secret, events, headers);
  return post(world, "/hooks/web/hook", sent.body, sent.headers);
}

async function limited(
  limits: Partial<typeof UNLIMITED>,
  more: { readonly maxBodyBytes?: number } = {},
): Promise<World> {
  return personal({
    document: { server: { port: 3000, publicUrl: "https://hooks.example.com" }, ...more },
    tenants: [
      tenant("default", {
        limits: { ...UNLIMITED, ...limits },
        projects: {
          web: {
            sources: {
              hook: {
                adapter: "echo",
                options: {},
                secrets: [{ value: "s3cret", expiresAt: null }],
              },
            },
            routes: [],
          },
        },
        tokens: { watcher: await tokenFor("sub-token", "subscribe") },
      }),
    ],
  });
}

describe("a delivery", () => {
  it("is published once per delivery id within its window, and a repeat only acknowledged", async () => {
    const world = await personal();
    const repeated = {
      event: "ping",
      target: "a",
      body: {},
      dedupe: { id: "dlv-1", ttlSeconds: 60 },
    };
    expect((await send(world, repeated)).status).toBe(202);
    expect((await send(world, repeated)).status).toBe(202);
    expect(
      (await send(world, { ...repeated, dedupe: { id: "dlv-2", ttlSeconds: 60 } })).status,
    ).toBe(202);
    const kept = await world.store.list("default", { limit: 10 });
    expect(kept.map((each) => each.event)).toEqual(["ping", "ping"]);
  });

  it("is verified by its source's adapter, kept without credentials, counted and handed out", async () => {
    const world = await personal();
    const response = await send(world, { event: "ping", target: "a", body: { n: 1 } }, "s3cret", {
      authorization: "Bearer secret",
      "x-github-delivery": "d1",
    });
    expect(response.status).toBe(202);
    const [event] = await world.store.list("default", { limit: 5 });
    expect(event).toMatchObject({
      source: "hook",
      adapter: "echo",
      event: "ping",
      target: "a",
      body: { n: 1 },
      held: false,
    });
    expect(event?.headers["authorization"]).toBeUndefined();
    expect(event?.headers["x-github-delivery"]).toBe("d1");
    expect(world.logs).toEqual(["default/web/hook: POST /hooks/web/hook -> 202, 1 event(s) ping"]);
    const usage = await world.store.usage("default", {
      from: 0,
      to: Date.now() * 2,
      by: ["event"],
    });
    expect(usage).toMatchObject([{ event: "ping", events: 1 }]);
  });

  it("passes what follows the source's hook path to the adapter", async () => {
    const world = await personal();
    const sent = delivery("s3cret", { event: "ping", target: "a" });
    await post(world, "/hooks/web/hook/ci/main", sent.body, sent.headers);
    const [event] = await world.store.list("default", { limit: 5 });
    expect(event?.body).toEqual({ rest: "ci/main" });
  });

  it("that fails verification is kept as unverified, counted, and the adapter's answer is passed on", async () => {
    const world = await personal();
    const response = await send(world, { event: "ping", target: "a" }, "wrong");
    expect(response.status).toBe(401);
    const [event] = await world.store.list("default", { limit: 5 });
    expect(event).toMatchObject({
      event: "unverified",
      target: "",
      verification: { ok: false, method: "echo", reason: "bad signature" },
    });
    expect(world.logs[0]).toBe(
      "default/web/hook: POST /hooks/web/hook -> 401, 0 event(s) — bad signature",
    );
    const usage = await world.store.usage("default", { from: 0, to: Date.now() * 2, by: [] });
    expect(usage).toMatchObject([{ verificationFailures: 1 }]);
  });

  it("that the adapter refuses otherwise is answered as the adapter says, and kept nowhere", async () => {
    const world = await personal();
    const response = await send(world, [], "s3cret", { "x-status": "400" });
    expect(response.status).toBe(400);
    expect(await world.store.list("default", { limit: 5 })).toEqual([]);
    const thrown = await send(world, [], "s3cret", { "x-throw": "1" });
    expect(thrown.status).toBe(400);
    expect(await thrown.json()).toEqual({
      error: { code: "bad_request", message: "the adapter broke" },
    });
    expect(world.logs.at(-1)).toBe(
      "default/web/hook: POST /hooks/web/hook -> refused: the adapter broke",
    );
  });

  it("to a suspended tenant is refused, and a path that is no hook is none of ingest's", async () => {
    const world = await personal({
      tenants: [
        tenant("default", {
          status: "suspended",
          projects: {
            web: {
              sources: {
                hook: {
                  adapter: "echo",
                  options: {},
                  secrets: [{ value: "s3cret", expiresAt: null }],
                },
              },
              routes: [],
            },
          },
        }),
      ],
    });
    const refused = await send(world, { event: "ping", target: "a" });
    expect(await refused.json()).toEqual({
      error: { code: "tenant_suspended", message: "this tenant is suspended" },
    });
    expect((await post(world, "/elsewhere", "{}", {})).status).toBe(404);
  });

  it("to a source nobody has is not found", async () => {
    const world = await personal();
    const response = await post(world, "/hooks/web/none", "{}", {});
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: "not_found", message: "unknown source none" },
    });
    expect(world.logs).toEqual(["/hooks/web/none: no such source"]);
  });

  it("over the size limit is refused before the adapter reads it, declared or not", async () => {
    const world = await limited({}, { maxBodyBytes: 10 });
    const declared = await post(world, "/hooks/web/hook", "x".repeat(20), {
      "content-length": "20",
    });
    expect(declared.status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode("x".repeat(20)));
        controller.close();
      },
    });
    const undeclared = await world.gateway.publicFetch(
      new Request("https://hooks.example.com/hooks/web/hook", {
        method: "POST",
        body: stream,
        duplex: "half",
      }),
    );
    expect(undeclared.status).toBe(413);
    expect(world.logs).toContain("default/web/hook: refused a body over 10 bytes");
  });

  it("over the rate per source is refused for a minute", async () => {
    const world = await limited({ ratePerSourcePerMinute: 1 });
    expect((await send(world, { event: "ping", target: "a" })).status).toBe(202);
    const refused = await send(world, { event: "ping", target: "b" });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    world.clock.now += 60_000;
    expect((await send(world, { event: "ping", target: "c" })).status).toBe(202);
  });

  it("over the month's budget is refused, or kept and held, as the tenant's policy says", async () => {
    const refusing = await limited({ eventsPerMonth: 1 });
    await send(refusing, { event: "ping", target: "a" });
    const refused = await send(refusing, { event: "ping", target: "b" });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({
      error: { message: "this tenant used its events for the month" },
    });
    const holding = await limited({ eventsPerMonth: 1, overLimit: "hold" });
    await send(holding, { event: "ping", target: "a" });
    expect((await send(holding, { event: "ping", target: "b" })).status).toBe(202);
    expect(await holding.store.held("default", 5)).toMatchObject([{ target: "b", held: true }]);
  });

  it("is kept even when keeping its raw body for the operator fails", async () => {
    const world = await personal({
      deps: { capture: () => Promise.reject(new Error("disk full")) },
    });
    expect((await send(world, { event: "ping", target: "a" })).status).toBe(202);
    expect(world.logs[0]).toBe("default/web/hook: capture failed: disk full");
  });

  it("is logged without a reason when the adapter's refusal cannot be read", async () => {
    const unreadable: Adapter<unknown> = {
      id: "broken",
      optionsSchema: z.unknown(),
      events: {},
      create: () => ({
        handleWebhook: () =>
          Promise.resolve({
            response: new Response(
              new ReadableStream<Uint8Array>({
                pull: (controller) => {
                  controller.error(new Error("gone"));
                },
              }),
              { status: 403 },
            ),
            events: [],
          }),
      }),
    };
    const world = await personal({
      adapters: [unreadable],
      tenants: [
        tenant("default", {
          projects: {
            web: {
              sources: {
                hook: {
                  adapter: "broken",
                  options: {},
                  secrets: [{ value: "s", expiresAt: null }],
                },
              },
              routes: [],
            },
          },
        }),
      ],
    });
    expect((await send(world, {})).status).toBe(403);
    expect(world.logs).toEqual(["default/web/hook: POST /hooks/web/hook -> 403, 0 event(s)"]);
    expect((await world.store.list("default", { limit: 1 }))[0]?.verification).toEqual({
      ok: false,
      method: "broken",
      reason: "",
    });
  });

  it("is published as if a source received it, and a sample is sent through it marked as a test", async () => {
    const world = await personal();
    const admin = { kind: "admin" as const, name: "root" };
    const { id } = await world.gateway.call(
      "events.emit",
      { project: "web", source: "hook", event: "ping", target: "x", body: { n: 2 } },
      admin,
    );
    expect(await world.store.get("default", id)).toMatchObject({
      sizeBytes: 7,
      verification: { method: "emit" },
    });
    const { event } = await world.gateway.call(
      "sources.test",
      { project: "web", source: "hook" },
      admin,
    );
    expect(event.test).toBe(true);
    expect(world.logs.at(-1)).toBe(
      "default/web/hook: test POST /hooks/web/hook -> 202, 1 event(s) ping",
    );
  });
});
