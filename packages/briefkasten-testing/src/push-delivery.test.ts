import { describe, expect, it } from "vitest";
import {
  PUSH_ENDPOINT,
  PUSH_POLICY,
  PUSH_RETRY_SECONDS,
  PUSH_SIGNING_KEY,
  forwardDeliveryProblems,
  pushDeliveryProblems,
  pushEndpoint,
  type PushEndpoint,
  type PushRuntime,
  type PushVerify,
} from "./push-delivery";

/** What the fake runtime gets wrong. */
interface Faults {
  readonly method?: string;
  readonly contentType?: string;
  readonly id?: (id: string) => string;
  readonly timestamp?: string;
  readonly secrets?: readonly string[];
  readonly v2a?: false;
  readonly body?: (id: string, target: string) => string;
  /** Answers after this many POSTs stop. */
  readonly postsUntil?: number;
  /** Each event is POSTed this many times at once. */
  readonly copies?: number;
  /** A failed attempt is never retried. */
  readonly noRetry?: true;
  /** A 410 does not disable. */
  readonly ignore410?: true;
  /** A disabled endpoint is POSTed to anyway. */
  readonly pushWhileDisabled?: true;
  /** What waited is not sent once enabled. */
  readonly noResend?: true;
  /** The status it reports, whatever it is. */
  readonly status?: string;
}

const T0 = Date.parse("2026-12-08T10:00:00Z");

/** A fake signature: the key it is "made with", which the fake verify looks for. */
const verify: PushVerify = (headers, _payload, verifying) => {
  const signatures = (headers.get("webhook-signature") ?? "").split(" ");
  const bySecret = (verifying.secrets ?? []).some((secret) => signatures.includes(`v1,${secret}`));
  const byKey = (verifying.publicKeys ?? []).some((key) =>
    signatures.includes(`v2a,${key}:${verifying.endpointId ?? ""}`),
  );
  return Promise.resolve({ ok: bySecret || byKey });
};

interface Pending {
  readonly id: string;
  readonly target: string;
  dueAt: number;
}

/** A runtime that delivers like the gateway, except for its faults. */
function fakeRuntime(endpoint: PushEndpoint, faults: Faults = {}): PushRuntime {
  let now = T0;
  let count = 0;
  let disabled = false;
  let pending: Pending[] = [];

  function request(each: Pending): Request {
    const signatures = [
      ...(faults.secrets ?? PUSH_ENDPOINT.secrets).map((secret) => `v1,${secret}`),
      ...(faults.v2a === false ? [] : [`v2a,${PUSH_SIGNING_KEY.publicKey}:${PUSH_ENDPOINT.id}`]),
    ];
    return new Request(PUSH_ENDPOINT.url, {
      method: faults.method ?? "POST",
      headers: {
        "content-type": faults.contentType ?? "application/json",
        "webhook-id": faults.id?.(each.id) ?? each.id,
        "webhook-timestamp": faults.timestamp ?? String(Math.floor(now / 1000)),
        "webhook-signature": signatures.join(" "),
      },
      body:
        faults.body?.(each.id, each.target) ??
        JSON.stringify({
          type: "ci.job.done",
          timestamp: new Date(now).toISOString(),
          data: { id: each.id, target: each.target },
        }),
    });
  }

  async function post(each: Pending): Promise<boolean> {
    if (faults.postsUntil !== undefined && endpoint.requests.length >= faults.postsUntil) {
      return true;
    }
    let status = 204;
    for (let copy = 0; copy < (faults.copies ?? 1); copy += 1) {
      status = (await endpoint.outbound(request(each))).status;
    }
    if (status === 410 && faults.ignore410 !== true) {
      disabled = true;
    }
    each.dueAt = now + PUSH_RETRY_SECONDS * 1000;
    return status < 300 || faults.noRetry === true;
  }

  async function flush(): Promise<void> {
    const due = pending.filter(
      (each) => each.dueAt <= now && (!disabled || faults.pushWhileDisabled === true),
    );
    const done = new Set<Pending>();
    for (const each of due) {
      if (await post(each)) {
        done.add(each);
      }
    }
    pending = pending.filter((each) => !done.has(each));
  }

  return {
    type: "ci.job.done",
    verify,
    now: () => now,
    emit: async (target) => {
      count += 1;
      const id = `evt_${count}`;
      pending.push({ id, target, dueAt: now });
      await flush();
      return id;
    },
    advance: async (ms) => {
      now += ms;
      await flush();
    },
    endpointStatus: () => Promise.resolve(faults.status ?? (disabled ? "disabled" : "active")),
    enable: async () => {
      if (faults.noResend !== true) {
        disabled = false;
      }
      await flush();
    },
  };
}

function problemsOf(faults: Faults = {}): Promise<string[]> {
  const endpoint = pushEndpoint();
  return pushDeliveryProblems(fakeRuntime(endpoint, faults), endpoint);
}

describe("the push delivery scenario", () => {
  it("passes a runtime that delivers as Standard Webhooks says", async () => {
    expect(await problemsOf()).toEqual([]);
  });

  it("sets up a push subscriber with two live secrets, a signing key and a short schedule", () => {
    expect(PUSH_ENDPOINT.secrets).toHaveLength(2);
    expect(PUSH_SIGNING_KEY.secretKey).toMatch(/^whsk_/u);
    expect(PUSH_POLICY.receipts.backoff).toEqual({
      kind: "schedule",
      seconds: [PUSH_RETRY_SECONDS],
      jitter: 0,
    });
  });

  it("answers 204 unless told otherwise, and records what it got", async () => {
    const endpoint = pushEndpoint();
    endpoint.answer(410);
    const first = await endpoint.outbound(
      new Request("https://app.example.com/a", { method: "POST", body: "x" }),
    );
    const second = await endpoint.outbound(
      new Request("https://app.example.com/b", { method: "POST" }),
    );
    expect([first.status, second.status]).toEqual([410, 204]);
    expect(endpoint.requests.map((each) => [each.url, each.body])).toEqual([
      ["https://app.example.com/a", "x"],
      ["https://app.example.com/b", ""],
    ]);
  });

  it.each<[string, Faults, string]>([
    ["a PUT", { method: "PUT" }, "is PUT https://app.example.com/hooks/briefkasten, not POST"],
    ["text", { contentType: "text/plain" }, "has the content type text/plain"],
    ["another webhook-id", { id: (id) => `${id}x` }, "no POST has the webhook-id evt_1"],
    [
      "a date as the timestamp",
      { timestamp: "2026-12-08" },
      "has the webhook-timestamp 2026-12-08",
    ],
    ["an old timestamp", { timestamp: "1000" }, "has the webhook-timestamp 1000"],
    [
      "one secret only",
      { secrets: [PUSH_ENDPOINT.secrets[0]] },
      "does not verify with the live secret whsec_Y29uZm…",
    ],
    ["no v2a", { v2a: false }, "has no v2a signature by the gateway's key for ep_push"],
    ["no JSON", { body: () => "{" }, "the body is not JSON: {"],
    ["an array", { body: () => "[]" }, "the body is not { type, timestamp, data }: []"],
    [
      "no data",
      { body: () => '{"data":1}' },
      'the body is not { type, timestamp, data }: {"data":1}',
    ],
    [
      "more keys",
      {
        body: (id) =>
          JSON.stringify({
            type: "ci.job.done",
            timestamp: "2026-12-08T10:00:00Z",
            data: { id },
            extra: 1,
          }),
      },
      "the body has the keys data,extra,timestamp,type",
    ],
    [
      "another type",
      {
        body: (id) =>
          JSON.stringify({ type: "job.done", timestamp: "2026-12-08T10:00:00Z", data: { id } }),
      },
      "the type is job.done, not ci.job.done",
    ],
    [
      "a number as the timestamp",
      { body: (id) => JSON.stringify({ type: "ci.job.done", timestamp: 1, data: { id } }) },
      "the timestamp 1 is not a date",
    ],
    [
      "no date",
      { body: (id) => JSON.stringify({ type: "ci.job.done", timestamp: "soon", data: { id } }) },
      "the timestamp soon is not a date",
    ],
    [
      "another target",
      {
        body: (id) =>
          JSON.stringify({
            type: "ci.job.done",
            timestamp: "2026-12-08T10:00:00Z",
            data: { id, target: "x" },
          }),
      },
      "the data is event evt_1 for x, not evt_1 for first",
    ],
    [
      "another event",
      {
        body: (_id, target) =>
          JSON.stringify({
            type: "ci.job.done",
            timestamp: "2026-12-08T10:00:00Z",
            data: { id: "evt_0", target },
          }),
      },
      "the data is event evt_0 for first, not evt_1 for first",
    ],
  ])("finds %s", async (_title, faults, problem) => {
    const problems = await problemsOf(faults);
    expect(problems.join("\n")).toContain(problem);
  });

  it.each<[string, Faults, string]>([
    ["no POST", { postsUntil: 0 }, "the endpoint got no POST for an event"],
    ["each event twice", { copies: 2 }, "the endpoint got 2 POSTs, not 1"],
    [
      "a disabled endpoint after a 204",
      { status: "disabled" },
      "after a 204 the endpoint is disabled",
    ],
    ["no retry", { noRetry: true }, "an event answered 500 was POSTed 1 times, not twice"],
    [
      "no POST at the 410",
      { postsUntil: 3 },
      "the endpoint got no POST for the event it answers 410",
    ],
    [
      "a 410 that does not disable",
      { ignore410: true },
      "after a 410 the endpoint is active, not disabled",
    ],
    [
      "POSTs to a disabled endpoint",
      { pushWhileDisabled: true },
      "a disabled endpoint got 2 more POSTs",
    ],
    [
      "nothing sent once enabled",
      { noResend: true },
      "an enabled endpoint got 0 of its 2 held events",
    ],
  ])("finds %s", async (_title, faults, problem) => {
    expect(await problemsOf(faults)).toEqual([problem]);
  });

  it("finds an endpoint still disabled once enabled, though what waited went out", async () => {
    const endpoint = pushEndpoint();
    const runtime = fakeRuntime(endpoint);
    let enabled = false;
    const problems = await pushDeliveryProblems(
      {
        ...runtime,
        enable: async () => {
          enabled = true;
          await runtime.enable();
        },
        endpointStatus: () => (enabled ? Promise.resolve("disabled") : runtime.endpointStatus()),
      },
      endpoint,
    );
    expect(problems).toEqual(["once enabled the endpoint is disabled"]);
  });
});

describe("a listener's forward", () => {
  const event = {
    id: "e1",
    project: "acme-shop",
    source: "shop",
    target: "acme/shop:pull:1",
    event: "pull_request.opened",
  };
  const expected = {
    url: "http://127.0.0.1:3000/hooks",
    forward: "default",
    event,
    type: "shop.pull_request.opened",
    now: T0,
    secrets: [PUSH_ENDPOINT.secrets[0]],
  };
  function forwarded(overrides: Readonly<Record<string, string>> = {}): {
    method: string;
    url: string;
    headers: Headers;
    body: string;
  } {
    return {
      method: "POST",
      url: expected.url,
      headers: new Headers({
        "content-type": "application/json",
        "webhook-id": "e1",
        "webhook-timestamp": String(T0 / 1000),
        "webhook-signature": `v1,${PUSH_ENDPOINT.secrets[0]}`,
        "x-briefkasten-source": "shop",
        "x-briefkasten-event": "pull_request.opened",
        "x-briefkasten-project": "acme-shop",
        "x-briefkasten-target": "acme/shop:pull:1",
        "x-briefkasten-forward": "default",
        ...overrides,
      }),
      body: JSON.stringify({
        type: "shop.pull_request.opened",
        timestamp: "2026-12-08T10:00:00.000Z",
        data: { id: "e1", target: "acme/shop:pull:1" },
      }),
    };
  }

  it("passes the push endpoint's delivery with the forward's headers, without a v2a", async () => {
    expect(await forwardDeliveryProblems(verify, forwarded(), expected)).toEqual([]);
  });

  it("finds a wrong webhook-id, a missing x-briefkasten header and a bad signature", async () => {
    expect(
      await forwardDeliveryProblems(
        verify,
        forwarded({
          "webhook-id": "e2",
          "x-briefkasten-forward": "other",
          "webhook-signature": "v1,nope",
        }),
        expected,
      ),
    ).toEqual([
      "the POST of acme/shop:pull:1 has the webhook-id e2",
      "the POST of acme/shop:pull:1 has x-briefkasten-forward: other, not default",
      `the POST of acme/shop:pull:1 does not verify with the live secret ${PUSH_ENDPOINT.secrets[0].slice(0, 12)}…`,
    ]);
  });
});
