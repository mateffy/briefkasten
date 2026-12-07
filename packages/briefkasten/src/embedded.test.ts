import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { defineBinding } from "./adapter";
import { briefkasten, type NodeRequest, type NodeResponse } from "./embedded";
import type { HandlerContext } from "./handlers";
import type { StoredEvent } from "./ports";
import { acme, acmeDeliveries, acmeSignature } from "./test/sdk";
import type { WebhookDelivery } from "./send";

const SECRET = "whsec_acme";
const runtime = { now: () => Date.parse("2026-12-04T12:00:00Z"), random: () => new Uint8Array(10) };

function app(options: { readonly attempts?: number; readonly max?: number } = {}) {
  const logs: string[] = [];
  const sleeps: number[] = [];
  const hooks = briefkasten({
    sources: { shop: acme({ secrets: [SECRET] }) },
    runtime,
    log: (line) => logs.push(line),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    retry: { attempts: options.attempts ?? 3, backoffMs: 10 },
    ...(options.max === undefined ? {} : { maxBodyBytes: options.max }),
  });
  return { hooks, logs, sleeps };
}

async function post(
  delivery: WebhookDelivery,
  secret = SECRET,
  path = "/webhooks/shop",
  headers: Readonly<Record<string, string>> = {},
): Promise<Request> {
  const signed = await delivery.sign(delivery.payload, { secret, now: runtime.now(), id: "d1" });
  return new Request(`https://app.example${path}`, {
    method: "POST",
    headers: { ...signed.headers, ...headers },
    body: signed.body,
  });
}

describe("briefkasten() embedded", () => {
  it("hands out a delivery the provider sent again only once, and answers what has no event itself", async () => {
    const { hooks } = app();
    let ran = 0;
    hooks.on("**", () => {
      ran += 1;
    });
    const again = (): Promise<Request> =>
      post(acmeDeliveries.ping(), SECRET, "/webhooks/shop", { "x-acme-dedupe": "dlv-1" });
    expect((await hooks.fetch(await again())).status).toBe(202);
    const repeat = await hooks.fetch(await again());
    expect(repeat.status).toBe(202);
    await hooks.idle();
    expect(ran).toBe(1);
    const quiet = briefkasten({
      sources: {
        ping: defineBinding({
          id: "quiet",
          events: {},
          options: {},
          secrets: [SECRET],
          definition: {
            id: "quiet",
            optionsSchema: z.object({}),
            events: {},
            create: () => ({
              handleWebhook: () =>
                Promise.resolve({ response: new Response("pong", { status: 200 }), events: [] }),
            }),
          },
        }),
      },
      log: () => undefined,
    });
    const pong = await quiet.fetch(
      new Request("https://app.example/webhooks/ping", { method: "POST", body: "{}" }),
    );
    expect(pong.status).toBe(200);
    expect(await pong.text()).toBe("pong");
  });

  it("verifies a signed delivery, answers 202 at once, then runs every matching handler with a context", async () => {
    const { hooks } = app();
    const seen: string[] = [];
    let context: HandlerContext | undefined;
    hooks.on("shop:order.created", (event, given) => {
      expectTypeOf(event.body.order.total).toEqualTypeOf<number>();
      seen.push(`created ${event.body.order.customer}`);
      context = given;
    });
    hooks.on("shop:order.*", (event) => {
      expectTypeOf(event.body.action).toEqualTypeOf<string>();
      seen.push(`any ${event.event}`);
    });
    hooks.on("shop:ping", (event) => {
      expectTypeOf(event.body.zen).toEqualTypeOf<string>();
      seen.push("ping");
    });
    hooks.on(["default:acme:shop:acme/shop:order.created", "*:refund"], (event) => {
      expectTypeOf(event.body).toEqualTypeOf<Readonly<Record<string, unknown>>>();
      seen.push(`address ${event.project}:${event.target}`);
    });
    const response = await hooks.fetch(
      await post(acmeDeliveries.order.created({ author: "grace" })),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      accepted: true,
      events: ["01a240ecf20000000000000000000000"],
    });
    await hooks.idle();
    expect(seen).toEqual(["created grace", "any order.created", "address default:acme/shop"]);
    expect(context?.actions["acme"]?.names).toEqual(["refund"]);
    await expect(
      context?.actions["acme"]?.call("refund", { target: "acme/shop", args: { amount: 5 } }),
    ).resolves.toEqual({ refunded: { amount: 5 } });
    expect(context?.signal.aborted).toBe(false);
  });

  it("refuses a wrong signature with 401 and runs nothing, an unknown source with 404, a large body with 413", async () => {
    const { hooks, logs } = app({ max: 2000 });
    let ran = 0;
    hooks.on("**", () => {
      ran += 1;
    });
    const forged = await hooks.fetch(await post(acmeDeliveries.ping(), "other"));
    expect(forged.status).toBe(401);
    expect(await forged.json()).toMatchObject({ error: { code: "unauthorized" } });
    expect(logs).toEqual(["briefkasten: shop: refused a delivery: bad signature"]);
    expect(
      (await hooks.fetch(await post(acmeDeliveries.ping(), SECRET, "/webhooks/elsewhere"))).status,
    ).toBe(404);
    expect((await hooks.fetch(new Request("https://app.example/webhooks/shop"))).status).toBe(404);
    const large = await hooks.fetch(
      new Request("https://app.example/webhooks/shop", { method: "POST", body: "x".repeat(2001) }),
    );
    expect(large.status).toBe(413);
    const bad = await post({ ...acmeDeliveries.ping(), payload: { other: true } });
    expect((await hooks.fetch(bad)).status).toBe(400);
    await hooks.idle();
    expect(ran).toBe(0);
  });

  it("runs a handler that throws again with backoff, and logs it when it fails for good", async () => {
    const { hooks, logs, sleeps } = app({ attempts: 3 });
    let calls = 0;
    hooks.on("shop:ping", () => {
      calls += 1;
      throw new Error(`down ${calls}`);
    });
    await hooks.fetch(await post(acmeDeliveries.ping()));
    await hooks.idle();
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
    expect(logs.at(-1)).toBe(
      "briefkasten: a handler for shop:ping 01a240ecf20000000000000000000000 failed: down 3",
    );
    expect(logs[0]).toContain("attempt 1 failed (down 1); again in 10 ms");
  });

  it("replays a kept event, refuses an unknown one, and keeps events in the store it is given", async () => {
    const kept: StoredEvent[] = [];
    const hooks = briefkasten({
      sources: { shop: acme({ secrets: [SECRET] }) },
      runtime,
      store: {
        append: (event) => {
          kept.push(event);
          return Promise.resolve();
        },
        get: (_tenant, id) => Promise.resolve(kept.find((each) => each.id === id)),
      },
    });
    const seen: string[] = [];
    hooks.on("shop:*", (event) => {
      seen.push(event.id);
    });
    await hooks.fetch(await post(acmeDeliveries.ping()));
    await hooks.idle();
    const [first] = kept;
    expect(first).toMatchObject({
      tenant: "default",
      project: "default",
      adapter: "acme",
      source: "shop",
      event: "ping",
      verification: { ok: true, method: "acme", reason: null },
      headers: expect.objectContaining({ "x-acme-delivery": "d1" }),
    });
    await hooks.replay(first?.id ?? "");
    expect(seen).toEqual([first?.id, first?.id]);
    await expect(hooks.replay("nope")).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps the last thousand events in memory by default, and replays them", async () => {
    let tick = 0;
    const hooks = briefkasten({
      sources: { shop: acme({ secrets: [SECRET] }) },
      runtime: { now: () => 1_000 + tick, random: () => new Uint8Array(10) },
      log: () => undefined,
    });
    const ids: string[] = [];
    for (tick = 0; tick < 1001; tick += 1) {
      const answer: unknown = await (await hooks.fetch(await post(acmeDeliveries.ping()))).json();
      ids.push(String(Reflect.get(Reflect.get(Object(answer), "events"), 0)));
    }
    let replayed = 0;
    hooks.on("shop:ping", () => {
      replayed += 1;
    });
    await hooks.idle();
    await hooks.replay(ids[1000] ?? "");
    expect(replayed).toBe(1);
    await expect(hooks.replay(ids[0] ?? "")).rejects.toMatchObject({ code: "not_found" });
  });

  it("stops on close: running handlers see the signal, queued events and retries do not run", async () => {
    const { hooks } = app({ attempts: 5 });
    const signals: boolean[] = [];
    let release: (() => void) | undefined;
    hooks.on("shop:ping", async (_event, context) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      signals.push(context.signal.aborted);
      throw new Error("after close");
    });
    await hooks.fetch(await post(acmeDeliveries.ping()));
    await hooks.fetch(await post(acmeDeliveries.ping()));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const closing = hooks.close();
    release?.();
    await closing;
    expect(signals).toEqual([true]);
  });

  it("hands a handler no delivery to answer: ack and nack do nothing", async () => {
    const { hooks } = app();
    const seen: unknown[] = [];
    hooks.on("shop:ping", (_event, context) => {
      seen.push(context.delivery, context.ack(), context.nack());
    });
    await hooks.fetch(await post(acmeDeliveries.ping()));
    await hooks.idle();
    expect(seen).toEqual([null, undefined, undefined]);
  });

  it("logs to the console by default", async () => {
    const hooks = briefkasten({ sources: { shop: acme({ secrets: [SECRET] }) }, runtime });
    const warned: unknown[] = [];
    const original = console.warn;
    console.warn = (line: unknown) => warned.push(line);
    try {
      await hooks.fetch(await post(acmeDeliveries.ping(), "other"));
    } finally {
      console.warn = original;
    }
    expect(warned).toEqual(["briefkasten: shop: refused a delivery: bad signature"]);
  });

  it("uses the platform's clock, randomness and timer by default", async () => {
    const hooks = briefkasten({
      sources: { shop: acme({ secrets: [SECRET] }) },
      retry: { attempts: 2, backoffMs: 1 },
      log: () => undefined,
    });
    let calls = 0;
    hooks.on("shop:ping", () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("once");
      }
    });
    const answer = await hooks.fetch(await post(acmeDeliveries.ping()));
    expect(answer.status).toBe(202);
    await hooks.idle();
    expect(calls).toBe(2);
  });
});

/** An Express-like request: a stream of chunks, its headers lower-cased, the URL under the mount. */
async function nodeRequest(
  delivery: WebhookDelivery,
  url = "/shop",
  method = "POST",
): Promise<NodeRequest> {
  const signed = await delivery.sign(delivery.payload, { secret: SECRET, now: 0, id: "n1" });
  const half = Math.floor(signed.body.length / 2);
  return {
    method,
    url,
    headers: {
      ...signed.headers,
      host: "app.example",
      "x-forwarded-for": ["10.0.0.1", "10.0.0.2"],
      "x-unset": undefined,
    },
    async *[Symbol.asyncIterator]() {
      yield signed.body.slice(0, half);
      yield new TextEncoder().encode(signed.body.slice(half));
    },
  };
}

function nodeResponse(): NodeResponse & {
  readonly done: Promise<void>;
  status?: number;
  headers?: Readonly<Record<string, string>>;
  body?: string | undefined;
} {
  let finish: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const response: NodeResponse & {
    readonly done: Promise<void>;
    status?: number;
    headers?: Readonly<Record<string, string>>;
    body?: string | undefined;
  } = {
    done,
    writeHead(status, headers) {
      response.status = status;
      response.headers = headers;
    },
    end(body) {
      response.body = body;
      finish?.();
    },
  };
  return response;
}

describe("hooks.node", () => {
  it("reads the raw body of an Express-like request, verifies it and answers through the response", async () => {
    const { hooks } = app();
    const seen: number[] = [];
    hooks.on("shop:order.created", (event) => {
      seen.push(event.body.order.id);
    });
    const response = nodeResponse();
    hooks.node(await nodeRequest(acmeDeliveries.order.created({ number: 7 })), response);
    await response.done;
    await hooks.idle();
    expect(response.status).toBe(202);
    expect(response.headers).toEqual({ "content-type": "application/json" });
    expect(seen).toEqual([7]);
  });

  it("answers a GET without a body, a request without a URL or host, and a failure", async () => {
    const { hooks, logs } = app();
    const get = nodeResponse();
    hooks.node({ ...(await nodeRequest(acmeDeliveries.ping())), method: undefined }, get);
    await get.done;
    expect(get.status).toBe(404);
    const bare = nodeResponse();
    hooks.node(
      {
        headers: {},
        url: undefined,
        method: "POST",
        async *[Symbol.asyncIterator]() {
          yield "";
        },
      },
      bare,
    );
    await bare.done;
    expect(bare.status).toBe(404);
    const broken = nodeResponse();
    hooks.node(
      {
        headers: {},
        method: "POST",
        url: "/shop",
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("socket hang up")) }),
      },
      broken,
    );
    await broken.done;
    expect(broken.status).toBe(400);
    expect(broken.body).toContain("socket hang up");
    expect(logs).toEqual(["briefkasten: a delivery failed: socket hang up"]);
  });
});

describe("the signatures the docs show", () => {
  it("a signature of the test adapter is the HMAC of the body", () => {
    expect(acmeSignature("k", "{}")).toHaveLength(64);
  });
});
