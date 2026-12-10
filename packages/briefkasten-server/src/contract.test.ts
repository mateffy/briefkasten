import { adapter as generic } from "@briefkasten/adapter-generic";
import {
  WEBHOOK_HEADERS,
  canonicalJson,
  challengeResponse,
  sha256Hex,
  toBase64Url,
  type DesiredConfig,
} from "briefkasten";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { UNLIMITED, multi, type World } from "./test-kit";

/**
 * The contract between a control plane (briefkasten cloud) and a `multi` instance, as one fixture
 * both sides test against (briefkasten cloud keeps a byte-identical copy in
 * `src/dataplane/data-plane.fixture.json`; see its `docs/contract.md`). Each exchange is the
 * request the control plane's HTTP data plane sends and the answer this gateway gives: this test
 * sends every request to a gateway in memory and expects exactly the recorded answer; the cloud's
 * test runs its data plane against the recorded answers and expects exactly the recorded requests.
 *
 * `BRIEFKASTEN_CONTRACT_WRITE=1` records the answers again (after a deliberate contract change).
 */

const TestAnswer = z.object({ event: z.object({ id: z.string() }) });

const FIXTURE = join(import.meta.dirname, "contract", "data-plane.fixture.json");
/** The fixture's content (canonical JSON), the same in briefkasten cloud's copy and its test. */
const FIXTURE_SHA256 = "d357422af4cc0e39b4170d6a3fa01b2c82a0377c63f2775f548ec638b260053a";
const TENANT = "t_hyc93ahxacw4";
const ADMIN_TOKEN = "admin-token";
const SUBSCRIBER_TOKEN = "bk_sub_0123456789abcdefghijABCDEFGHIJ0123456789";
const WORKERS_TOKEN = "bk_sub_workers6789abcdefghijABCDEFGHIJ0123456789";
/** The push subscriber's endpoint secret: a test value, the same in the fixture. */
const HOOKS_SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const HOOKS_TOKEN = "bk_sub_hooks456789abcdefghijABCDEFGHIJ0123456789";
/** A key for this test only: the private half is here so either side can sign the fixture again. */
const TEST_SIGNING_KEY = "MC4CAQAwBQYDK2VwBCIEIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";

interface Exchange {
  readonly name: string;
  readonly request: {
    readonly method: string;
    readonly path: string;
    readonly tenant: string | null;
    readonly accept?: string;
    readonly body?: unknown;
  };
  readonly response: { readonly status: number; readonly body: unknown };
}

interface Fixture {
  readonly about: string;
  readonly tenantHeader: string;
  readonly adminToken: string;
  readonly testSigningKey: string;
  readonly verifyKeys: Readonly<Record<string, string>>;
  readonly hookUrl: string;
  readonly streamUrl: string;
  readonly exchanges: readonly Exchange[];
}

async function signer(): Promise<{
  readonly publicKey: string;
  sign(config: DesiredConfig): Promise<string>;
}> {
  const der = Uint8Array.from(atob(TEST_SIGNING_KEY), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", key);
  return {
    publicKey: String(jwk.x),
    sign: async (config) =>
      toBase64Url(
        new Uint8Array(
          await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(canonicalJson(config))),
        ),
      ),
  };
}

async function desired(version: number, status: "active" | "suspended"): Promise<DesiredConfig> {
  return {
    schema: 4,
    tenant: TENANT,
    version,
    issuedAt: "2026-12-03T09:00:00.000Z",
    status,
    plan: "free",
    limits: {
      ...UNLIMITED,
      eventsPerMonth: 100_000,
      sources: 20,
      subscribers: 10,
      ratePerSourcePerMinute: 600,
      delivery: { modes: ["all", "one"], receipts: true, maxInstances: 10, maxInFlight: 100 },
    },
    projects: [
      {
        name: "acme-shop",
        sources: [
          {
            name: "ci",
            adapter: "generic",
            options: {},
            secrets: [{ value: "whsec_contract-secret", expiresAt: null }],
          },
        ],
        routes: [{ match: { source: "ci" }, to: ["my-server", "workers"] }],
      },
    ],
    subscribers: [
      {
        id: "sub_n40tvsev8daynxdc",
        name: "my-server",
        project: "acme-shop",
        tokenSha256: await sha256Hex(SUBSCRIBER_TOKEN),
        filters: [],
        endpoint: null,
        // The default: every connection gets every event, nothing more on the wire.
        delivery: { mode: "all", receipts: null },
      },
      {
        id: "sub_w0rk3rs0000000000",
        name: "workers",
        project: null,
        tokenSha256: await sha256Hex(WORKERS_TOKEN),
        filters: [],
        endpoint: null,
        delivery: {
          mode: "one",
          strategy: { kind: "sticky", key: "{target}" },
          prefetch: 10,
          receipts: {
            timeoutSeconds: 60,
            attempts: 5,
            backoff: { kind: "exponential", initialSeconds: 10, maxSeconds: 900 },
            errors: true,
          },
        },
      },
      {
        // A push subscriber: the gateway POSTs its events to its endpoint (Standard Webhooks).
        id: "sub_h00ks00000000000",
        name: "hooks",
        project: "acme-shop",
        tokenSha256: await sha256Hex(HOOKS_TOKEN),
        filters: [],
        endpoint: {
          id: "ep_h00ks00000000000",
          url: "https://app.example.com/webhooks/briefkasten",
          secrets: [{ value: HOOKS_SECRET, expiresAt: null }],
        },
        delivery: {
          mode: "one",
          strategy: { kind: "round-robin" },
          prefetch: 10,
          receipts: {
            timeoutSeconds: 30,
            attempts: 10,
            backoff: {
              kind: "schedule",
              seconds: [5, 300, 1800, 7200, 18_000, 36_000, 50_400, 72_000, 86_400],
              jitter: 0.1,
            },
            errors: true,
          },
        },
      },
    ],
  };
}

/** The requests a control plane sends, in order; the answers are what the gateway gave. */
async function requests(): Promise<Omit<Exchange, "response">[]> {
  const keys = await signer();
  const envelope = async (version: number, status: "active" | "suspended") => {
    const config = await desired(version, status);
    return { config, signature: { alg: "Ed25519", keyId: "k1", value: await keys.sign(config) } };
  };
  const active = await envelope(7, "active");
  return [
    { name: "health", request: { method: "GET", path: "/health", tenant: null } },
    {
      name: "putConfig",
      request: {
        method: "PUT",
        path: `/api/v1/tenants/${TENANT}/config`,
        tenant: null,
        body: active,
      },
    },
    {
      name: "putConfig.older",
      request: {
        method: "PUT",
        path: `/api/v1/tenants/${TENANT}/config`,
        tenant: null,
        body: await envelope(6, "active"),
      },
    },
    {
      name: "putConfig.badSignature",
      request: {
        method: "PUT",
        path: `/api/v1/tenants/${TENANT}/config`,
        tenant: null,
        body: { ...active, config: { ...active.config, version: 9, plan: "pro" } },
      },
    },
    {
      name: "testEvent",
      request: {
        method: "POST",
        path: "/api/v1/projects/acme-shop/sources/ci/test",
        tenant: TENANT,
        body: { event: "cron.ran" },
      },
    },
    {
      name: "testEvent.unknownSource",
      request: {
        method: "POST",
        path: "/api/v1/projects/acme-shop/sources/nope/test",
        tenant: TENANT,
        body: {},
      },
    },
    {
      name: "listEvents",
      request: { method: "GET", path: "/api/v1/events?project=acme-shop&limit=50", tenant: TENANT },
    },
    {
      name: "getEvent",
      request: { method: "GET", path: "/api/v1/events/{first}", tenant: TENANT },
    },
    {
      name: "getEvent.missing",
      request: { method: "GET", path: "/api/v1/events/nope", tenant: TENANT },
    },
    {
      name: "redeliver",
      request: {
        method: "POST",
        path: "/api/v1/events/{first}/redeliver",
        tenant: TENANT,
        body: {},
      },
    },
    {
      name: "deliveryStatus",
      request: { method: "GET", path: "/api/v1/subscribers/workers/status", tenant: TENANT },
    },
    {
      name: "deliveryStatus.missing",
      request: { method: "GET", path: "/api/v1/subscribers/nobody/status", tenant: TENANT },
    },
    {
      name: "enableEndpoint",
      request: {
        method: "POST",
        path: "/api/v1/subscribers/hooks/endpoint/enable",
        tenant: TENANT,
        body: {},
      },
    },
    {
      name: "enableEndpoint.missing",
      request: {
        method: "POST",
        path: "/api/v1/subscribers/my-server/endpoint/enable",
        tenant: TENANT,
        body: {},
      },
    },
    {
      name: "verifyEndpoint",
      request: {
        method: "POST",
        path: "/api/v1/subscribers/hooks/endpoint/verify",
        tenant: TENANT,
        body: {},
      },
    },
    {
      name: "verifyEndpoint.missing",
      request: {
        method: "POST",
        path: "/api/v1/subscribers/my-server/endpoint/verify",
        tenant: TENANT,
        body: {},
      },
    },
    {
      name: "deadLetters",
      request: {
        method: "GET",
        path: "/api/v1/dead-letters?subscriber=workers&limit=50",
        tenant: TENANT,
      },
    },
    {
      name: "replayDeadLetters",
      request: {
        method: "POST",
        path: "/api/v1/dead-letters/replay",
        tenant: TENANT,
        body: { subscriber: "workers", all: true },
      },
    },
    {
      name: "dropDeadLetters",
      request: {
        method: "POST",
        path: "/api/v1/dead-letters/drop",
        tenant: TENANT,
        body: { subscriber: "workers", ids: ["nope"] },
      },
    },
    {
      name: "stream",
      request: {
        method: "GET",
        path: "/api/v1/stream?since={first}&project=acme-shop",
        tenant: TENANT,
        accept: "text/event-stream",
      },
    },
    {
      name: "usage",
      request: {
        method: "GET",
        path: `/api/v1/tenants/usage?from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-04T00%3A00%3A00.000Z&by=day%2Csource&tenant=${TENANT}`,
        tenant: null,
      },
    },
    {
      name: "usage.subscriber",
      request: {
        method: "GET",
        path: `/api/v1/tenants/usage?from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-04T00%3A00%3A00.000Z&by=hour%2Csubscriber&tenant=${TENANT}`,
        tenant: null,
      },
    },
    {
      name: "putConfig.suspended",
      request: {
        method: "PUT",
        path: `/api/v1/tenants/${TENANT}/config`,
        tenant: null,
        body: await envelope(8, "suspended"),
      },
    },
    {
      name: "deleteTenant",
      request: { method: "DELETE", path: `/api/v1/tenants/${TENANT}`, tenant: null },
    },
    {
      name: "deleteTenant.missing",
      request: { method: "DELETE", path: `/api/v1/tenants/${TENANT}`, tenant: null },
    },
  ];
}

/** The first SSE frame of a stream, as text. */
async function firstFrame(response: Response): Promise<string> {
  let text = "";
  if (response.body === null) {
    return text;
  }
  const reader = response.body.getReader();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    text += new TextDecoder().decode(chunk.value);
    if (text.includes("\n\n")) {
      break;
    }
  }
  await reader.cancel();
  return text.slice(0, text.indexOf("\n\n") + 2);
}

/** Sends one recorded request to the gateway and answers what it gave. */
async function answer(
  world: World,
  exchange: Omit<Exchange, "response">,
  first: string,
): Promise<Exchange["response"]> {
  const { request } = exchange;
  const response = await world.http(request.method, request.path.replace("{first}", first), {
    token: ADMIN_TOKEN,
    ...(request.tenant === null ? {} : { tenant: request.tenant }),
    ...(request.body === undefined ? {} : { body: request.body }),
    ...(request.accept === undefined ? {} : { headers: { accept: request.accept } }),
  });
  const body: unknown =
    request.accept === "text/event-stream" ? await firstFrame(response) : await response.json();
  return { status: response.status, body };
}

describe("the data plane's contract with a control plane", () => {
  it("answers every request of the shared fixture exactly as recorded", async () => {
    const keys = await signer();
    const world = await multi({
      document: {
        server: { port: 3000, publicUrl: "https://hooks.example.com" },
        tokens: { cloud: { scope: "admin", token: ADMIN_TOKEN } },
        controlPlane: { keys: { k1: keys.publicKey } },
      },
      tenants: [],
      adapters: [generic],
      // The push subscriber's endpoint, offline: it answers the verification challenge with its
      // secret, and every other POST with 204.
      deps: {
        outbound: async (request) => {
          const challenge = request.headers.get(WEBHOOK_HEADERS.challenge);
          if (challenge === null) return new Response(null, { status: 204 });
          const proof = await challengeResponse({ secret: HOOKS_SECRET }, challenge);
          return new Response("{}", {
            status: 200,
            headers: { [WEBHOOK_HEADERS.challengeResponse]: proof },
          });
        },
      },
    });
    const sent: Exchange[] = [];
    let first = "";
    for (const exchange of await requests()) {
      if (exchange.name === "listEvents") {
        // A provider's delivery, through the hook URL a source has in a multi instance.
        const hook = await world.gateway.publicFetch(
          new Request(`https://hooks.example.com/t/${TENANT}/hooks/acme-shop/ci`, {
            method: "POST",
            headers: {
              authorization: "Bearer whsec_contract-secret",
              "x-briefkasten-event": "deploy.finished",
              "x-briefkasten-target": "acme/shop:production",
              "content-type": "application/json",
            },
            body: JSON.stringify({ status: "succeeded" }),
          }),
        );
        expect(hook.status).toBe(202);
      }
      const response = await answer(world, exchange, first);
      if (exchange.name === "testEvent") {
        first = TestAnswer.parse(response.body).event.id;
      }
      sent.push({
        ...exchange,
        request: { ...exchange.request, path: exchange.request.path.replace("{first}", first) },
        response,
      });
    }
    const fixture: Fixture = {
      about:
        "The contract between briefkasten cloud (control plane) and a briefkasten multi instance (data plane). Byte-identical in both repositories; see docs/contract.md.",
      tenantHeader: "briefkasten-tenant",
      adminToken: ADMIN_TOKEN,
      testSigningKey: TEST_SIGNING_KEY,
      verifyKeys: { k1: keys.publicKey },
      hookUrl: `https://hooks.example.com/t/${TENANT}/hooks/acme-shop/ci`,
      streamUrl: `https://hooks.example.com/t/${TENANT}/api/v1/stream`,
      exchanges: sent,
    };
    if (process.env["BRIEFKASTEN_CONTRACT_WRITE"] === "1") {
      await writeFile(FIXTURE, `${JSON.stringify(fixture, undefined, 2)}\n`);
    }
    expect(fixture).toEqual(JSON.parse(await readFile(FIXTURE, "utf8")));
  });

  it("is the fixture both repositories share", async () => {
    const fixture: unknown = JSON.parse(await readFile(FIXTURE, "utf8"));
    expect(await sha256Hex(canonicalJson(fixture))).toBe(FIXTURE_SHA256);
  });

  it("serves a subscriber's stream at the stream URL the fixture names", async () => {
    const fixture: Fixture = JSON.parse(await readFile(FIXTURE, "utf8"));
    const world = await multi({
      document: { controlPlane: { keys: fixture.verifyKeys } },
      tenants: [],
      adapters: [generic],
    });
    const put = fixture.exchanges.find((each) => each.name === "putConfig");
    await world.http("PUT", put?.request.path ?? "", {
      token: "admin-token",
      body: put?.request.body,
    });
    const stream = await world.gateway.publicFetch(
      new Request(fixture.streamUrl, { headers: { authorization: `Bearer ${SUBSCRIBER_TOKEN}` } }),
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    await stream.body?.cancel();
  });

  it("sends a default subscriber the stream byte for byte as recorded: no hello, no delivery", async () => {
    const fixture: Fixture = JSON.parse(await readFile(FIXTURE, "utf8"));
    const world = await multi({
      document: { controlPlane: { keys: fixture.verifyKeys } },
      tenants: [],
      adapters: [generic],
    });
    const put = fixture.exchanges.find((each) => each.name === "putConfig");
    await world.http("PUT", put?.request.path ?? "", {
      token: ADMIN_TOKEN,
      body: put?.request.body,
    });
    const test = fixture.exchanges.find((each) => each.name === "testEvent");
    await world.http("POST", test?.request.path ?? "", {
      token: ADMIN_TOKEN,
      tenant: TENANT,
      body: test?.request.body,
    });
    await world.gateway.publicFetch(
      new Request(fixture.hookUrl, {
        method: "POST",
        headers: {
          authorization: "Bearer whsec_contract-secret",
          "x-briefkasten-event": "deploy.finished",
          "x-briefkasten-target": "acme/shop:production",
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "succeeded" }),
      }),
    );
    const recorded = fixture.exchanges.find((each) => each.name === "stream");
    const since = new URL(`https://x${recorded?.request.path ?? ""}`).searchParams.get("since");
    const stream = await world.gateway.publicFetch(
      new Request(`${fixture.streamUrl}?since=${since ?? ""}&project=acme-shop`, {
        headers: { authorization: `Bearer ${SUBSCRIBER_TOKEN}` },
      }),
    );
    expect(await firstFrame(stream)).toBe(recorded?.response.body);
  });
});
