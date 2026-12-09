import { describe, expect, it } from "vitest";
import { z } from "zod";
import { encode, hmac } from "./codec";
import { SpecInstance, type EngineOptions } from "./engine";
import { jwksCache } from "./jwt";
import { GenericSpec, type GenericSpecInput } from "./schema";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const SECRET = "engine-test-secret";

function engine(spec: GenericSpecInput, more: Partial<EngineOptions> = {}): SpecInstance {
  return new SpecInstance({
    name: "Acme",
    spec: GenericSpec.parse(spec),
    secrets: [SECRET],
    inputs: { verifyToken: "vt-1" },
    now: () => NOW,
    ...more,
  });
}

function post(
  body: string,
  headers: Record<string, string> = {},
  url = "https://hooks.example/hooks/x",
  method = "POST",
): Request {
  return new Request(url, {
    method,
    headers: { authorization: `Bearer ${SECRET}`, ...headers },
    ...(method === "GET" || method === "HEAD" ? {} : { body }),
  });
}

async function run(
  instance: SpecInstance,
  request: Request,
  rest = "",
): Promise<{
  readonly status: number;
  readonly text: string;
  readonly events: unknown;
  readonly type: string | null;
}> {
  const result = await instance.handleWebhook(request, { rest });
  return {
    status: result.response.status,
    text: await result.response.text(),
    events: result.events,
    type: result.response.headers.get("content-type"),
  };
}

async function sign(message: string): Promise<string> {
  return encode(
    await hmac("sha256", new TextEncoder().encode(SECRET), new TextEncoder().encode(message)),
    "hex",
  );
}

const SLACK: GenericSpecInput = {
  verify: {
    scheme: "hmac",
    signature: { from: { header: "x-slack-signature" }, format: { kind: "plain", prefix: "v0=" } },
    signed: "v0:{header:x-slack-request-timestamp}:{body}",
    timestamp: { from: { header: "x-slack-request-timestamp" } },
  },
  event: { template: "{json:event.type}" },
  challenges: [
    {
      when: { json: { path: "type", equals: "url_verification" } },
      verified: true,
      respond: { body: { challenge: "{json:challenge}" } },
    },
  ],
};

async function slack(body: string, at = NOW): Promise<Request> {
  const t = String(at / 1000);
  return post(body, {
    "x-slack-request-timestamp": t,
    "x-slack-signature": `v0=${await sign(`v0:${t}:${body}`)}`,
  });
}

describe("the generic defaults", () => {
  it("take a bearer token, the event and target from headers, and answer 202", async () => {
    const result = await run(
      engine({}),
      post('{"a":1}', { "x-briefkasten-event": "deploy" }),
      "/ci/run/",
    );
    expect(result).toEqual({
      status: 202,
      text: '{"accepted":true}',
      type: "application/json",
      events: [{ event: "deploy", target: "ci/run", body: { a: 1 } }],
    });
    expect((await run(engine({}), post("{}", { authorization: "Bearer no" }))).text).toBe(
      '{"error":"unauthorized"}',
    );
  });

  it("refuse a method they do not take", async () => {
    const result = await run(engine({}), post("", {}, "https://hooks.example/x", "GET"));
    expect(result.status).toBe(405);
    expect(result.text).toBe('{"error":"GET is not accepted here"}');
  });
});

/** A subscription check's URL with this verify token. */
const url = (token: string): string =>
  `https://hooks.example/x?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=42`;

describe("challenges", () => {
  it("are answered after verification when they must be, and never become events", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "c-123" });
    const answered = await run(engine(SLACK), await slack(body));
    expect(answered).toEqual({
      status: 200,
      text: '{"challenge":"c-123"}',
      type: "application/json",
      events: [],
    });
    const forged = await run(engine(SLACK), post(body, { "x-slack-signature": "v0=00" }));
    expect(forged.status).toBe(401);
    expect(forged.text).toBe('{"error":"invalid signature"}');
  });

  it("are checked by value when unsigned, answered as text with headers, or with no body", async () => {
    const meta = engine({
      verify: { scheme: "hmac", signature: { from: { header: "x-hub-signature-256" } } },
      challenges: [
        {
          when: { method: "GET", query: { name: "hub.mode", equals: "subscribe" } },
          verified: false,
          check: { value: "{query:hub.verify_token}", equals: "{input:verifyToken}" },
          respond: {
            contentType: "text/plain",
            headers: { "x-content-type-options": "nosniff", "x-none": "{query:none}" },
            body: "{query:hub.challenge}",
          },
        },
        { when: { method: "HEAD" }, verified: false, respond: {} },
        { when: { header: { name: "x-ping" } }, verified: false, respond: { status: 204 } },
      ],
    });
    const ok = await meta.handleWebhook(post("", {}, url("vt-1"), "GET"), { rest: "" });
    expect(await ok.response.text()).toBe("42");
    expect(ok.response.headers.get("content-type")).toBe("text/plain");
    expect(ok.response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ok.response.headers.get("x-none")).toBe("");
    const wrong = await run(meta, post("", {}, url("vt-2"), "GET"));
    expect(wrong).toMatchObject({ status: 401, text: '{"error":"the challenge does not match"}' });
    const missing = await run(
      meta,
      post("", {}, "https://hooks.example/x?hub.mode=subscribe", "GET"),
    );
    expect(missing.status).toBe(401);
    expect(await run(meta, post("", {}, "https://hooks.example/x", "HEAD"))).toMatchObject({
      status: 200,
      text: "",
    });
    expect(await run(meta, post("{}", { "x-ping": "1" }))).toMatchObject({ status: 204, text: "" });
  });

  it("can answer with the HMAC of a value (Zoom's URL validation)", async () => {
    const zoom = engine({
      verify: {
        scheme: "hmac",
        signature: { from: { header: "x-zm-signature" }, format: { kind: "plain", prefix: "v0=" } },
        signed: "v0:{header:x-zm-request-timestamp}:{body}",
      },
      challenges: [
        {
          when: { json: { path: "event", equals: "endpoint.url_validation" } },
          verified: true,
          respond: {
            body: {
              plainToken: "{json:payload.plainToken}",
              encryptedToken: "{hmac:{json:payload.plainToken}}",
            },
          },
        },
      ],
    });
    const body = JSON.stringify({
      event: "endpoint.url_validation",
      payload: { plainToken: "abc" },
    });
    const request = post(body, {
      "x-zm-request-timestamp": "1",
      "x-zm-signature": `v0=${await sign(`v0:1:${body}`)}`,
    });
    expect(JSON.parse((await run(zoom, request)).text)).toEqual({
      plainToken: "abc",
      encryptedToken: await sign("abc"),
    });
  });
});

describe("reading the body", () => {
  it("refuses a body that is not JSON, unless text is taken too", async () => {
    expect(await run(engine({}), post("not json"))).toMatchObject({
      status: 400,
      text: '{"error":"payload is not JSON"}',
    });
    const text = await run(engine({ accepts: { contentTypes: ["json", "text"] } }), post("plain"));
    expect(text.events).toEqual([{ event: "hook", target: "hook", body: { text: "plain" } }]);
    const only = await run(engine({ accepts: { contentTypes: ["text"] } }), post('{"a":1}'));
    expect(only.events).toEqual([{ event: "hook", target: "hook", body: { text: '{"a":1}' } }]);
  });

  it("reads a form, and a form's JSON field", async () => {
    const form = engine({
      accepts: { contentTypes: ["form"] },
      event: { template: "command{form:command}" },
      target: { template: "{form:team_id}:{json:channel_id}" },
    });
    const command = await run(form, post("command=%2Fdeploy&team_id=T1&channel_id=C2"));
    expect(command.events).toEqual([
      {
        event: "command/deploy",
        target: "T1:C2",
        body: { command: "/deploy", team_id: "T1", channel_id: "C2" },
      },
    ]);
    const interactive = engine({
      accepts: { contentTypes: ["json", "form"], formJsonField: "payload" },
      event: { template: "interaction.{json:type}" },
    });
    const payload = encodeURIComponent(JSON.stringify({ type: "block_actions" }));
    const headers = { "content-type": "application/x-www-form-urlencoded" };
    expect((await run(interactive, post(`payload=${payload}`, headers))).events).toEqual([
      { event: "interaction.block_actions", target: "hook", body: { type: "block_actions" } },
    ]);
    expect(await run(interactive, post("payload=nope", headers))).toMatchObject({
      status: 400,
      text: '{"error":"the form field payload is not JSON"}',
    });
    expect((await run(interactive, post("other=1", headers))).status).toBe(400);
  });
});

describe("checks", () => {
  it("refuse a missing required value, a delivery of another shape, and a stale one", async () => {
    const checked = engine(
      {
        ...SLACK,
        require: [{ value: "{json:team_id}", error: "no team" }],
      },
      { checks: { delivery: z.object({ team_id: z.string() }) } },
    );
    expect((await run(checked, await slack('{"x":1}'))).text).toBe('{"error":"no team"}');
    expect((await run(checked, await slack('{"team_id":1}'))).text).toBe(
      '{"error":"payload is not a Acme delivery"}',
    );
    const stale = await run(checked, await slack('{"team_id":"T1"}', NOW - 301_000));
    expect(stale).toMatchObject({ status: 401, text: '{"error":"stale delivery"}' });
    expect((await run(checked, await slack('{"team_id":"T1"}', NOW - 299_000))).status).toBe(202);
  });

  it("refuse a timestamp that does not read, and answer with the status the spec says", async () => {
    const spec: GenericSpecInput = {
      ...SLACK,
      respond: { rejectedStatus: 400 },
    };
    const body = '{"a":1}';
    const request = post(body, {
      "x-slack-request-timestamp": "soon",
      "x-slack-signature": `v0=${await sign(`v0:soon:${body}`)}`,
    });
    expect(await run(engine(spec), request)).toMatchObject({
      status: 400,
      text: '{"error":"stale delivery"}',
    });
  });

  it("take a missing timestamp as now when it is not required", async () => {
    const spec: GenericSpecInput = {
      verify: {
        scheme: "hmac",
        signature: { from: { header: "x-sig" } },
        timestamp: { from: { json: "sentAt" }, unit: "ms", required: false },
      },
      body: { mode: "pick", fields: { at: "{timestamp}" } },
    };
    const body = '{"a":1}';
    const result = await run(engine(spec), post(body, { "x-sig": await sign(body) }));
    expect(result.events).toEqual([{ event: "hook", target: "hook", body: {} }]);
  });
});

/** A preset's refinement: drops `drop`, refuses `bad`, and sets every other event's target. */
const refined = (result: Parameters<NonNullable<EngineOptions["refine"]>>[0]) =>
  result.event === "drop"
    ? { ignored: "dropped" }
    : result.event === "bad"
      ? { refused: 422, body: { error: "bad" } }
      : [{ ...result, target: "refined" }];

describe("events", () => {
  const spec: GenericSpecInput = {
    event: {
      template: "{json:kind}[.{json:action}]",
      default: "unknown",
      rename: { "issue.*": "error", ping: "pong" },
    },
    target: {
      template: "{json:repo}",
      byEvent: { "pull.*": "{json:repo}:pull:{json:number}" },
      default: "none",
    },
    dedupe: { id: "{header:x-delivery}" },
    filter: { ignore: ["meta"], only: ["issue.*", "pull.*", "ping", "unknown"] },
    respond: {
      accepted: { status: 200, body: { ok: true, kind: "{json:kind}" } },
      ignored: { fields: { ok: true } },
    },
  };

  it("are named, addressed, deduplicated and renamed", async () => {
    const pull = await run(
      engine(spec),
      post('{"kind":"pull","action":"opened","repo":"acme/shop","number":4}', {
        "x-delivery": "d1",
      }),
    );
    expect(pull).toMatchObject({ status: 200, text: '{"ok":true,"kind":"pull"}' });
    expect(pull.events).toEqual([
      {
        event: "pull.opened",
        target: "acme/shop:pull:4",
        body: { kind: "pull", action: "opened", repo: "acme/shop", number: 4 },
        dedupe: { id: "d1", ttlSeconds: 86_400 },
      },
    ]);
    const issue = await run(engine(spec), post('{"kind":"issue","action":"closed"}'));
    expect(issue.events).toEqual([
      { event: "error", target: "none", body: { kind: "issue", action: "closed" } },
    ]);
    expect((await run(engine(spec), post('{"kind":"ping"}'))).events).toMatchObject([
      { event: "pong" },
    ]);
    expect((await run(engine(spec), post("{}"))).events).toMatchObject([{ event: "unknown" }]);
  });

  it("are ignored by the filter, with the spec's answer", async () => {
    expect(await run(engine(spec), post('{"kind":"meta"}'))).toMatchObject({
      status: 202,
      text: '{"ok":true,"ignored":"meta"}',
      events: [],
    });
    expect((await run(engine(spec), post('{"kind":"star"}'))).text).toBe(
      '{"ok":true,"ignored":"star"}',
    );
  });

  it("are checked against their payload's schema, its parse read from then on", async () => {
    const checked = engine(
      { event: { template: "{json:kind}" }, target: { template: "{json:data.id}" } },
      {
        checks: {
          payloads: [
            {
              match: "issue",
              label: "issue",
              schema: z
                .object({ data: z.object({ id: z.number().transform(String) }) })
                .passthrough(),
            },
            { match: "flat", label: "flat thing", schema: z.object({ id: z.string() }) },
          ],
        },
      },
    );
    const issue = await run(checked, post('{"kind":"issue","data":{"id":7}}'));
    expect(issue.events).toEqual([
      { event: "issue", target: "7", body: { kind: "issue", data: { id: "7" } } },
    ]);
    expect(
      JSON.parse((await run(checked, post('{"kind":"issue","data":{"title":"t"}}'))).text),
    ).toEqual({
      error: "unreadable issue",
      at: ["data.id: Invalid input: expected number, received undefined"],
      keys: ["title"],
    });
    expect(JSON.parse((await run(checked, post('{"kind":"flat"}'))).text)).toEqual({
      error: "unreadable flat thing",
      at: ["id: Invalid input: expected string, received undefined"],
    });
    expect((await run(checked, post('{"kind":"other"}'))).events).toMatchObject([
      { event: "other" },
    ]);
  });

  it("are split from a batched body, each item read on its own", async () => {
    const batch = engine(
      {
        split: { json: "events" },
        event: { template: "{item:resource}.{item:action}" },
        target: { template: "{item:id}" },
        filter: { ignore: ["x.*"] },
        body: { mode: "pick", fields: { id: "{item:id}", envelope: "{json:hook}" } },
      },
      {
        checks: {
          payloads: [
            { match: "task.*", label: "task", schema: z.object({ id: z.string() }).passthrough() },
          ],
        },
      },
    );
    const body = JSON.stringify({
      hook: "h1",
      events: [
        { resource: "task", action: "added", id: "1" },
        { resource: "x", action: "y", id: "2" },
        { resource: "task", action: "changed", id: "3" },
      ],
    });
    expect((await run(batch, post(body))).events).toEqual([
      { event: "task.added", target: "1", body: { id: "1", envelope: "h1" } },
      { event: "task.changed", target: "3", body: { id: "3", envelope: "h1" } },
    ]);
    expect(await run(batch, post('{"events":[]}'))).toMatchObject({ status: 202, events: [] });
    expect(await run(batch, post('{"events":"none"}'))).toMatchObject({ status: 202, events: [] });
    expect((await run(batch, post('{"events":[{"resource":"x","action":"z"}]}'))).text).toBe(
      '{"ignored":"x.z"}',
    );
    expect(
      (await run(batch, post('{"events":[{"resource":"task","action":"added"}]}'))).status,
    ).toBe(400);
    const raw = engine({ split: { json: "$" } });
    expect((await run(raw, post('[{"a":1},2]'))).events).toEqual([
      { event: "hook", target: "hook", body: { a: 1 } },
      { event: "hook", target: "hook", body: { text: '[{"a":1},2]' } },
    ]);
  });

  it("project the body: one placeholder keeps its type, a prefix can go, a missing one is left out", async () => {
    const picked = engine({
      event: { template: "{json:event}" },
      body: {
        mode: "pick",
        fields: {
          action: { template: "{json:event}", dropPrefix: "issue." },
          ref: "{json:ref}",
          title: "{json:title}",
          label: "#{json:ref}",
          other: { template: "{json:ref}", dropPrefix: "x" },
        },
      },
    });
    expect((await run(picked, post('{"event":"issue.opened","ref":42}'))).events).toEqual([
      {
        event: "issue.opened",
        target: "hook",
        body: { action: "opened", ref: 42, label: "#42", other: 42 },
      },
    ]);
  });

  it("are refined by a preset's code: rewritten, dropped or refused", async () => {
    const seen: unknown[] = [];
    const withCode = engine(
      { event: { template: "{json:kind}" } },
      {
        refine: (event, context) => {
          seen.push([
            context.json,
            context.item,
            context.timestamp,
            context.now,
            context.headers.get("x-a"),
          ]);
          return refined(event);
        },
      },
    );
    expect((await run(withCode, post('{"kind":"ok"}', { "x-a": "1" }))).events).toEqual([
      { event: "ok", target: "refined", body: { kind: "ok" } },
    ]);
    expect(seen).toEqual([[{ kind: "ok" }, { kind: "ok" }, undefined, NOW, "1"]]);
    expect((await run(withCode, post('{"kind":"drop"}'))).text).toBe('{"ignored":"dropped"}');
    expect(await run(withCode, post('{"kind":"bad"}'))).toMatchObject({
      status: 422,
      text: '{"error":"bad"}',
    });
    const items: unknown[] = [];
    const split = engine(
      {
        split: { json: "list" },
        respond: { accepted: { status: 200, contentType: "text/plain", body: "" } },
      },
      {
        refine: (event, context) => {
          items.push(context.item);
          return [event];
        },
      },
    );
    expect(await run(split, post('{"list":[{"n":1}]}'))).toMatchObject({
      status: 200,
      text: "",
      type: "text/plain",
    });
    expect(items).toEqual([{ n: 1 }]);
  });

  it("use the platform's clock and fetch when given none, else the ones given", async () => {
    const plain = new SpecInstance({
      name: "Acme",
      spec: GenericSpec.parse({}),
      secrets: [SECRET],
      inputs: {},
    });
    expect((await run(plain, post("{}"))).status).toBe(202);
    const given = engine(
      {},
      { fetch: () => Promise.reject(new Error("unused")), jwks: jwksCache() },
    );
    expect((await run(given, post("{}"))).status).toBe(202);
  });
});

describe("standard webhooks", () => {
  const WHSEC = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const STANDARD: GenericSpecInput = {
    verify: {
      scheme: "standard-webhooks",
      headers: "either",
      publicKeys: "{input:publicKey}",
      endpointId: "{input:endpointId}",
    },
    event: { template: "{json:type}" },
  };
  const at = Date.parse("2021-02-25T15:02:10.000Z");
  const svix = {
    "svix-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
    "svix-timestamp": "1614265330",
    "svix-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
  };
  const standard = (more: Partial<EngineOptions> = {}): SpecInstance =>
    engine(STANDARD, { secrets: [WHSEC], inputs: {}, now: () => at, ...more });

  it("publishes a verified delivery once per webhook-id, within the tolerance", async () => {
    expect(await run(standard(), post('{"test": 2432232314}', svix))).toMatchObject({
      status: 202,
      events: [
        {
          event: "hook",
          dedupe: { id: "msg_p5jXN8AQM9LWM0D4loKWxJek", ttlSeconds: 86_400 },
        },
      ],
    });
    const late = standard({ now: () => at + 301_000 });
    expect(await run(late, post('{"test": 2432232314}', svix))).toMatchObject({
      status: 401,
      text: '{"error":"stale delivery"}',
    });
    expect(await run(standard(), post('{"test": 1}', svix))).toMatchObject({
      status: 401,
      text: '{"error":"invalid signature"}',
    });
  });

  it("answers an endpoint verification challenge with the newest secret, or the provider's key", async () => {
    const challenge = { "webhook-challenge": "0njH7N3kV5eXPB+/eh+eoA2Ahvz2JgNp0iC/BLOl6yM=" };
    const bySecret = await standard().handleWebhook(post("{}", challenge), { rest: "" });
    expect(bySecret.response.status).toBe(204);
    expect(bySecret.events).toEqual([]);
    expect(bySecret.response.headers.get("webhook-challenge-response")).toBe(
      "v1,2WoO4Z1kjgoudcvk4PX/8LDD6FNJDEUHMtYqZpNx/FA=",
    );
    const byKey = await standard({
      inputs: {
        publicKey: "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=",
        endpointId: "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb",
      },
    }).handleWebhook(post("{}", challenge), { rest: "" });
    expect(byKey.response.headers.get("webhook-challenge-response")).toBe(
      "v2a,t0RDFhzk7OtVzgvMsjuXnodSWuby2BVX+zPqw2/ksUk=",
    );
    for (const inputs of [
      { publicKey: "whpk_bad", endpointId: "ep_1" },
      { publicKey: "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=", endpointId: "ep.1" },
      { publicKey: "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=" },
    ]) {
      const fallback = await standard({ inputs }).handleWebhook(post("{}", challenge), {
        rest: "",
      });
      expect(fallback.response.headers.get("webhook-challenge-response")).toMatch(/^v1,/);
    }
    for (const secrets of [[], ["not-a-whsec"]]) {
      expect(await run(standard({ secrets }), post("{}", challenge))).toMatchObject({
        status: 401,
        text: '{"error":"no key to answer the challenge with"}',
      });
    }
  });

  it("leaves a challenge header alone for another scheme", async () => {
    expect(await run(engine({}), post("{}", { "webhook-challenge": "c" }))).toMatchObject({
      status: 202,
    });
  });
});
