import {
  WEBHOOK_HEADERS,
  challengeResponse,
  newWebhookKeyPair,
  verifyWebhook,
  type BriefkastenEvent,
  type Endpoint,
} from "briefkasten";
import { describe, expect, it } from "vitest";
import { hanging, offlinePush } from "../test/dispatch-kit";
import { T0 } from "../test/store-contract";
import {
  challengeEndpoint,
  pushEvent,
  pushRefusal,
  retryAfterSeconds,
  type PushDeps,
} from "./push";

const SECRET = `whsec_${btoa("s".repeat(32))}`;
const OLD = `whsec_${btoa("o".repeat(32))}`;

const ENDPOINT: Endpoint = {
  id: "ep_acme",
  url: "https://app.example.com/hook",
  secrets: [{ value: SECRET, expiresAt: null }],
};

const EVENT: BriefkastenEvent = {
  id: "01JFEVENT",
  tenant: "default",
  project: "acme-shop",
  adapter: "github",
  source: "github",
  target: "acme/shop:pull:1",
  event: "pull_request.opened",
  at: "2026-12-08T10:00:00.000Z",
  body: { number: 1 },
};

const DELIVERY = { id: "dl_1", leaseMs: 30_000 };

/** Push deps whose fetch answers with `answer`, and the requests it got. */
function pushing(
  answer: (request: Request) => Promise<Response> | Response,
  more: Partial<Omit<PushDeps, "runtime" | "fetch">> = {},
): { deps: PushDeps; requests: Request[] } {
  const requests: Request[] = [];
  const deps = offlinePush(
    { now: () => T0, random: (size) => new Uint8Array(size).fill(1) },
    {
      fetch: (request) => {
        requests.push(request.clone());
        return Promise.resolve(answer(request));
      },
      ...more,
    },
  );
  return { deps, requests };
}

describe("pushEvent", () => {
  it("POSTs the payload signed per Standard Webhooks; a 2xx is done", async () => {
    const { deps, requests } = pushing(() => new Response(null, { status: 204 }));
    const result = await pushEvent(deps, ENDPOINT, EVENT, DELIVERY);
    expect(result).toEqual({
      receipt: { delivery: "dl_1", outcome: "done", durationMs: 0 },
      gone: false,
    });
    const [request] = requests;
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe(ENDPOINT.url);
    expect(request?.redirect).toBe("manual");
    expect(request?.headers.get("content-type")).toBe("application/json");
    expect(request?.headers.get("user-agent")).toBe("briefkasten/test");
    expect(request?.headers.get(WEBHOOK_HEADERS.id)).toBe(EVENT.id);
    expect(request?.headers.get(WEBHOOK_HEADERS.timestamp)).toBe(String(T0 / 1000));
    const body = (await request?.text()) ?? "";
    expect(JSON.parse(body)).toEqual({
      type: "github.pull_request.opened",
      timestamp: EVENT.at,
      data: EVENT,
    });
    const verified = await verifyWebhook(request?.headers ?? new Headers(), body, {
      secrets: [SECRET],
      now: T0,
    });
    expect(verified).toMatchObject({ ok: true, id: EVENT.id });
  });

  it("signs with every live secret while one rotates out, and with the gateway's key", async () => {
    const pair = await newWebhookKeyPair((size) => new Uint8Array(size).fill(4));
    const { deps, requests } = pushing(() => new Response(null, { status: 200 }), {
      signing: () => ({ signingKey: pair.secretKey, publicKey: pair.publicKey }),
    });
    const rotating: Endpoint = {
      ...ENDPOINT,
      secrets: [
        { value: SECRET, expiresAt: null },
        { value: OLD, expiresAt: new Date(T0 + 60_000).toISOString() },
        { value: `whsec_${btoa("x".repeat(32))}`, expiresAt: new Date(T0 - 1).toISOString() },
      ],
    };
    await pushEvent(deps, rotating, EVENT, DELIVERY);
    const [request] = requests;
    const signature = request?.headers.get(WEBHOOK_HEADERS.signature) ?? "";
    expect(signature.split(" ").map((each) => each.split(",")[0])).toEqual(["v1", "v1", "v2a"]);
    const body = (await request?.text()) ?? "";
    const headers = request?.headers ?? new Headers();
    expect((await verifyWebhook(headers, body, { secrets: [OLD], now: T0 })).ok).toBe(true);
    expect(
      (
        await verifyWebhook(headers, body, {
          publicKeys: [pair.publicKey],
          endpointId: ENDPOINT.id,
          now: T0,
        })
      ).ok,
    ).toBe(true);
  });

  it("disables on 410 Gone", async () => {
    const { deps } = pushing(() => new Response("gone", { status: 410 }));
    const result = await pushEvent(deps, ENDPOINT, EVENT, DELIVERY);
    expect(result.gone).toBe(true);
    expect(result.receipt).toMatchObject({
      outcome: "failed",
      error: { type: "http_410", stack: "gone" },
    });
    expect(result.receipt.error?.message).toMatch(/410 Gone: it is disabled/);
  });

  it("waits what a throttling answer's Retry-After asks", async () => {
    const answer = (status: number, retryAfter?: string) =>
      pushing(
        () =>
          new Response(null, {
            status,
            headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
          }),
      ).deps;
    expect((await pushEvent(answer(429, "120"), ENDPOINT, EVENT, DELIVERY)).receipt).toMatchObject({
      outcome: "failed",
      retryIn: 120,
      error: { type: "http_429" },
    });
    const date = new Date(T0 + 30_000).toUTCString();
    expect((await pushEvent(answer(502, date), ENDPOINT, EVENT, DELIVERY)).receipt.retryIn).toBe(
      30,
    );
    expect(
      (await pushEvent(answer(504), ENDPOINT, EVENT, DELIVERY)).receipt.retryIn,
    ).toBeUndefined();
    expect(
      (await pushEvent(answer(503, "120"), ENDPOINT, EVENT, DELIVERY)).receipt.retryIn,
    ).toBeUndefined();
  });

  it("fails on any other answer, a redirect included, keeping the start of its body", async () => {
    const redirect = pushing(
      () => new Response(null, { status: 302, headers: { location: "https://x.example" } }),
    ).deps;
    expect((await pushEvent(redirect, ENDPOINT, EVENT, DELIVERY)).receipt.error).toEqual({
      message: "the endpoint answered 302, a redirect: redirects are not followed",
      type: "http_302",
    });
    const broken = pushing(() => new Response("x".repeat(5000), { status: 500 })).deps;
    const error = (await pushEvent(broken, ENDPOINT, EVENT, DELIVERY)).receipt.error;
    expect(error?.message).toBe("the endpoint answered 500");
    expect(error?.stack?.length).toBe(1024);
    const unreadable = pushing(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error("reset"));
            },
          }),
          { status: 500 },
        ),
    ).deps;
    expect((await pushEvent(unreadable, ENDPOINT, EVENT, DELIVERY)).receipt.error?.stack).toBe(
      undefined,
    );
  });

  it("fails on a network error, a timeout and a revoke", async () => {
    const down = pushing(() => Promise.reject(new Error("ECONNREFUSED"))).deps;
    expect((await pushEvent(down, ENDPOINT, EVENT, DELIVERY)).receipt.error).toEqual({
      message: "ECONNREFUSED",
      type: "network",
    });
    const odd = pushing(() => Promise.reject("odd")).deps;
    expect((await pushEvent(odd, ENDPOINT, EVENT, DELIVERY)).receipt.error?.message).toBe("odd");
    // The shortest a request waits: a second.
    const slow = pushEvent(pushing(hanging).deps, ENDPOINT, EVENT, { id: "dl_2", leaseMs: 100 });
    expect((await slow).receipt.error).toEqual({
      message: "no answer within 1000 ms",
      type: "timeout",
    });
    const revoke = new AbortController();
    const revoked = pushEvent(pushing(hanging).deps, ENDPOINT, EVENT, DELIVERY, revoke.signal);
    revoke.abort(new Error("the delivery was revoked"));
    expect((await revoked).receipt.error).toEqual({
      message: "the delivery was revoked",
      type: "network",
    });
  });

  it("refuses an endpoint the hosted service must not POST to, without sending", async () => {
    const { deps, requests } = pushing(() => new Response(null), { mode: () => "multi" });
    const result = await pushEvent(
      deps,
      { ...ENDPOINT, url: "https://127.0.0.1/hook" },
      EVENT,
      DELIVERY,
    );
    expect(result.receipt.error).toMatchObject({ type: "refused" });
    expect(requests).toEqual([]);
  });
});

describe("pushRefusal", () => {
  it("checks where a name resolves, on the hosted service, where the runtime can tell", async () => {
    const resolving = (addresses: readonly string[] | Error, mode: "multi" | "single" = "multi") =>
      pushing(() => new Response(null), {
        mode: () => mode,
        resolve: () =>
          addresses instanceof Error ? Promise.reject(addresses) : Promise.resolve(addresses),
      }).deps;
    expect(await pushRefusal(resolving(["10.0.0.5"]), ENDPOINT.url)).toBe(
      "an endpoint must be on the internet: app.example.com resolves to 10.0.0.5",
    );
    expect(await pushRefusal(resolving(["93.184.215.14"]), ENDPOINT.url)).toBeUndefined();
    expect(await pushRefusal(resolving(new Error("NXDOMAIN")), ENDPOINT.url)).toBeUndefined();
    expect(await pushRefusal(resolving(["10.0.0.5"], "single"), ENDPOINT.url)).toBeUndefined();
    expect(await pushRefusal(resolving([]), "http://app.example.com")).toBe(
      "an endpoint is an https URL",
    );
  });
});

describe("retryAfterSeconds", () => {
  it("reads seconds and dates, and nothing else", () => {
    expect(retryAfterSeconds(null, T0)).toBeUndefined();
    expect(retryAfterSeconds(" 7 ", T0)).toBe(7);
    expect(retryAfterSeconds(new Date(T0 - 5000).toUTCString(), T0)).toBe(0);
    expect(retryAfterSeconds("soon", T0)).toBeUndefined();
  });
});

describe("challengeEndpoint", () => {
  /** An endpoint that answers a challenge with `key`, or with what `respond` gives. */
  const answering = (respond: (challenge: string) => Promise<Response>) =>
    pushing((request) => respond(request.headers.get(WEBHOOK_HEADERS.challenge) ?? ""));

  it("passes when the endpoint answers the challenge with its secret, signed like a delivery", async () => {
    const { deps, requests } = answering(
      async (challenge) =>
        new Response(null, {
          status: 204,
          headers: {
            [WEBHOOK_HEADERS.challengeResponse]: await challengeResponse(
              { secret: SECRET },
              challenge,
            ),
          },
        }),
    );
    expect(await challengeEndpoint(deps, ENDPOINT)).toEqual({
      verified: true,
      status: 204,
      error: null,
    });
    const [request] = requests;
    expect(request?.headers.get(WEBHOOK_HEADERS.challenge)).toBe(btoa("\u0001".repeat(32)));
    const body = (await request?.text()) ?? "";
    expect(
      (await verifyWebhook(request?.headers ?? new Headers(), body, { secrets: [SECRET], now: T0 }))
        .ok,
    ).toBe(true);
  });

  it("passes with the gateway's public key and the endpoint id", async () => {
    const pair = await newWebhookKeyPair((size) => new Uint8Array(size).fill(5));
    const { deps } = pushing(
      async (request) =>
        new Response(null, {
          headers: {
            [WEBHOOK_HEADERS.challengeResponse]: await challengeResponse(
              { publicKey: pair.publicKey, endpointId: ENDPOINT.id },
              request.headers.get(WEBHOOK_HEADERS.challenge) ?? "",
            ),
          },
        }),
      { signing: () => ({ signingKey: pair.secretKey, publicKey: pair.publicKey }) },
    );
    expect((await challengeEndpoint(deps, ENDPOINT)).verified).toBe(true);
  });

  it("fails on a wrong answer, a missing one, an error status, no answer, or a refused URL", async () => {
    const wrong = answering(() =>
      Promise.resolve(
        new Response(null, { headers: { [WEBHOOK_HEADERS.challengeResponse]: "v1,AAAA" } }),
      ),
    ).deps;
    expect(await challengeEndpoint(wrong, ENDPOINT)).toMatchObject({
      verified: false,
      status: 200,
      error: expect.stringMatching(/does not answer the challenge/),
    });
    const bare = answering(() => Promise.resolve(new Response(null))).deps;
    expect((await challengeEndpoint(bare, ENDPOINT)).error).toBe(
      "the answer has no webhook-challenge-response header",
    );
    const failing = answering(() => Promise.resolve(new Response(null, { status: 404 }))).deps;
    expect(await challengeEndpoint(failing, ENDPOINT)).toEqual({
      verified: false,
      status: 404,
      error: "the endpoint answered 404",
    });
    const down = answering(() => Promise.reject(new Error("ECONNREFUSED"))).deps;
    expect(await challengeEndpoint(down, ENDPOINT)).toEqual({
      verified: false,
      status: null,
      error: "ECONNREFUSED",
    });
    const hosted = pushing(() => new Response(null), { mode: () => "multi" }).deps;
    expect(await challengeEndpoint(hosted, { ...ENDPOINT, url: "http://app.example.com" })).toEqual(
      { verified: false, status: null, error: "an endpoint is an https URL" },
    );
  });
});
