/**
 * The push delivery scenario: a runtime with a push subscriber POSTs each event to its endpoint,
 * signed per Standard Webhooks, and follows the endpoint's answers. Every runtime (the Node
 * gateway, the Cloudflare Worker's tenant object, and so the hosted service, which runs the same
 * gateway) runs the same scenario against a fake endpoint ({@link pushEndpoint}): it sets up the
 * subscriber with {@link PUSH_ENDPOINT}, {@link PUSH_SIGNING_KEY} and {@link PUSH_POLICY}, and
 * hands {@link pushDeliveryProblems} the few operations the scenario needs ({@link PushRuntime}).
 *
 * What it checks: the request (POST, JSON, `webhook-id` the event id, `webhook-timestamp` the
 * runtime's now), its signatures (`v1` with every live secret, `v2a` with the gateway's key and
 * the endpoint id), the `{ type, timestamp, data }` payload, a retry with the same `webhook-id`
 * after a failed attempt, and `410 Gone` disabling the endpoint until it is enabled, its events
 * held and then delivered.
 *
 * A listener's forward (`briefkasten listen --forward-to`) sends the same delivery, so
 * {@link forwardDeliveryProblems} holds one of its requests to the same checks, without the `v2a`
 * signature (a listener has no gateway key) and with the `x-briefkasten-*` headers it adds.
 */

/** A test-only key as the scenario writes it: its prefix and the base64 of its bytes. */
function testKey(prefix: string, bytes: Uint8Array): string {
  return `${prefix}${btoa(String.fromCharCode(...bytes))}`;
}

/** The push subscriber's endpoint: its id, URL and two live secrets (a rotation's grace). */
export const PUSH_ENDPOINT = {
  id: "ep_push",
  url: "https://app.example.com/hooks/briefkasten",
  secrets: [
    testKey("whsec_", new TextEncoder().encode("conformance-push-secret-01234567")),
    testKey("whsec_", new TextEncoder().encode("conformance-push-old-secret-0123")),
  ],
} as const;

/** The gateway's signing key for `v2a`, and its public key. */
export const PUSH_SIGNING_KEY = {
  secretKey: testKey(
    "whsk_",
    Uint8Array.from({ length: 32 }, (_, at) => at + 1),
  ),
  publicKey: "whpk_ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=",
} as const;

/** The wait before a failed POST's retry, in seconds: short, so the scenario runs quickly. */
export const PUSH_RETRY_SECONDS = 1;

/** A push subscriber's delivery policy, as briefkasten's `DeliveryPolicy` takes it. */
export interface PushPolicy {
  readonly mode: "one";
  readonly strategy: { readonly kind: "round-robin" };
  readonly prefetch: number;
  readonly receipts: {
    readonly timeoutSeconds: number;
    readonly attempts: number;
    readonly backoff: {
      readonly kind: "schedule";
      readonly seconds: number[];
      readonly jitter: number;
    };
    readonly errors: boolean;
  };
}

/** The push subscriber's delivery policy: the push default with a short, fixed schedule. */
export const PUSH_POLICY: PushPolicy = {
  mode: "one",
  strategy: { kind: "round-robin" },
  prefetch: 10,
  receipts: {
    timeoutSeconds: 30,
    attempts: 3,
    backoff: { kind: "schedule", seconds: [PUSH_RETRY_SECONDS], jitter: 0 },
    errors: true,
  },
};

/** A POST the endpoint received. */
export interface PushRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

/** A fake endpoint: the runtime's outbound `fetch`, what it received, and what it answers next. */
export interface PushEndpoint {
  readonly outbound: (request: Request) => Promise<Response>;
  readonly requests: readonly PushRequest[];
  /** Answers the next request with `status` (204 when nothing is queued). */
  answer(status: number): void;
}

const DEFAULT_ANSWER = 204;

export function pushEndpoint(): PushEndpoint {
  const requests: PushRequest[] = [];
  const answers: number[] = [];
  return {
    requests,
    answer: (status) => {
      answers.push(status);
    },
    outbound: async (request) => {
      requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: await request.text(),
      });
      return new Response(null, { status: answers.shift() ?? DEFAULT_ANSWER });
    },
  };
}

/** What a delivery is verified with: briefkasten's `verifyWebhook`, handed in by the runtime. */
export type PushVerify = (
  headers: Headers,
  payload: string,
  verifying: {
    readonly secrets?: readonly string[];
    readonly publicKeys?: readonly string[];
    readonly endpointId?: string;
    readonly now?: number;
  },
) => Promise<{ readonly ok: boolean }>;

/** The operations the scenario needs of a runtime with the push subscriber set up. */
export interface PushRuntime {
  /** The `type` of the events {@link emit} makes: `<source>.<event>`. */
  readonly type: string;
  /** Receives an event with this target (a hook delivery, or `events.emit`); its id. */
  emit(target: string): Promise<string>;
  /** Lets `ms` pass and runs what is due: a real clock waits, a fake one moves and fires. */
  advance(ms: number): Promise<void>;
  /** The endpoint's status in `delivery.status`: `active` or `disabled`. */
  endpointStatus(): Promise<string>;
  /** `subscribers.enableEndpoint`. */
  enable(): Promise<void>;
  /** Now on the runtime's clock, epoch ms. */
  now(): number;
  /** briefkasten's `verifyWebhook`. */
  readonly verify: PushVerify;
}

const STEP_MS = 100;
/** How long the scenario waits for a request, in steps of {@link STEP_MS}. */
const WAIT_STEPS = 100;
/** How far a `webhook-timestamp` may be from the runtime's now, in seconds. */
const TIMESTAMP_SLACK_SECONDS = 5;
const MS_PER_SECOND = 1000;

/** Lets time pass until the endpoint has `count` requests; whether it got them. */
async function received(
  runtime: PushRuntime,
  endpoint: PushEndpoint,
  count: number,
): Promise<boolean> {
  for (let step = 0; step < WAIT_STEPS && endpoint.requests.length < count; step += 1) {
    await runtime.advance(STEP_MS);
  }
  return endpoint.requests.length >= count;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What one POSTed delivery should be. */
export interface ExpectedDelivery {
  readonly url: string;
  /** The event's id: the `webhook-id`, and `data.id`. */
  readonly id: string;
  /** The event's target: `data.target`. */
  readonly target: string;
  /** The payload's `type`: `<source>.<event>`. */
  readonly type: string;
  /** Now on the sender's clock, epoch ms: the `webhook-timestamp` is within 5 s of it. */
  readonly now: number;
  /** Each of them must verify a `v1` signature. */
  readonly secrets: readonly string[];
  /** The gateway's key and endpoint id a `v2a` signature must verify with; none for a forward. */
  readonly signedBy?: { readonly publicKey: string; readonly endpointId: string };
  /** Headers that must have exactly these values. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** The payload's problem, if any: `{ type, timestamp, data }` with the event as `data`. */
function payloadProblem(expected: ExpectedDelivery, request: PushRequest): string | undefined {
  const { id, target } = expected;
  let payload: unknown;
  try {
    payload = JSON.parse(request.body);
  } catch {
    return `the body is not JSON: ${request.body}`;
  }
  if (!isRecord(payload)) {
    return `the body is not { type, timestamp, data }: ${request.body}`;
  }
  const { type, timestamp, data } = payload;
  if (!isRecord(data)) {
    return `the body is not { type, timestamp, data }: ${request.body}`;
  }
  const keys = Object.keys(payload).toSorted().join(",");
  if (keys !== "data,timestamp,type") {
    return `the body has the keys ${keys}, not data, timestamp and type`;
  }
  if (type !== expected.type) {
    return `the type is ${String(type)}, not ${expected.type}`;
  }
  if (typeof timestamp !== "string" || Number.isNaN(Date.parse(timestamp))) {
    return `the timestamp ${String(timestamp)} is not a date`;
  }
  const { id: event, target: of } = data;
  if (event !== id || of !== target) {
    return `the data is event ${String(event)} for ${String(of)}, not ${id} for ${target}`;
  }
  return undefined;
}

/** The problems of one POSTed delivery: its request, headers, signatures and body. */
async function deliveryProblems(
  verify: PushVerify,
  request: PushRequest,
  expected: ExpectedDelivery,
): Promise<string[]> {
  const problems: string[] = [];
  const at = `the POST of ${expected.target}`;
  if (request.method !== "POST" || request.url !== expected.url) {
    problems.push(`${at} is ${request.method} ${request.url}, not POST ${expected.url}`);
  }
  if (request.headers.get("webhook-id") !== expected.id) {
    problems.push(`${at} has the webhook-id ${String(request.headers.get("webhook-id"))}`);
  }
  for (const [name, value] of Object.entries(expected.headers ?? {})) {
    if (request.headers.get(name) !== value) {
      problems.push(`${at} has ${name}: ${String(request.headers.get(name))}, not ${value}`);
    }
  }
  if (request.headers.get("content-type")?.startsWith("application/json") !== true) {
    problems.push(`${at} has the content type ${String(request.headers.get("content-type"))}`);
  }
  const timestamp = Number(request.headers.get("webhook-timestamp"));
  if (
    !Number.isInteger(timestamp) ||
    Math.abs(timestamp - expected.now / MS_PER_SECOND) > TIMESTAMP_SLACK_SECONDS
  ) {
    problems.push(
      `${at} has the webhook-timestamp ${String(request.headers.get("webhook-timestamp"))}`,
    );
  }
  const { now, signedBy } = expected;
  for (const secret of expected.secrets) {
    if (!(await verify(request.headers, request.body, { secrets: [secret], now })).ok) {
      problems.push(`${at} does not verify with the live secret ${secret.slice(0, 12)}…`);
    }
  }
  if (signedBy !== undefined) {
    const signed = await verify(request.headers, request.body, {
      publicKeys: [signedBy.publicKey],
      endpointId: signedBy.endpointId,
      now,
    });
    if (!signed.ok) {
      problems.push(`${at} has no v2a signature by the gateway's key for ${signedBy.endpointId}`);
    }
  }
  const payload = payloadProblem(expected, request);
  return payload === undefined ? problems : [...problems, `${at}: ${payload}`];
}

/** The problems of the push of the event `id` with `target` to {@link PUSH_ENDPOINT}. */
function requestProblems(
  runtime: PushRuntime,
  request: PushRequest,
  id: string,
  target: string,
): Promise<string[]> {
  return deliveryProblems(runtime.verify, request, {
    url: PUSH_ENDPOINT.url,
    id,
    target,
    type: runtime.type,
    now: runtime.now(),
    secrets: PUSH_ENDPOINT.secrets,
    signedBy: { publicKey: PUSH_SIGNING_KEY.publicKey, endpointId: PUSH_ENDPOINT.id },
  });
}

/** An event as a listener forwards it: what the forwarded request's body and headers say. */
export interface ForwardedEvent {
  readonly id: string;
  readonly project: string;
  readonly source: string;
  readonly target: string;
  readonly event: string;
}

/**
 * The problems of a listener's forward of `event` to `url` by the forward named `forward`: the
 * delivery a push endpoint gets (request, `v1` signatures with every secret, payload), plus the
 * `x-briefkasten-*` headers naming the event and the forward. None when it is right.
 */
export function forwardDeliveryProblems(
  verify: PushVerify,
  request: PushRequest,
  expected: {
    readonly url: string;
    readonly forward: string;
    readonly event: ForwardedEvent;
    /** The payload's `type`, as the sender's `webhookType` makes it. */
    readonly type: string;
    readonly now: number;
    readonly secrets: readonly string[];
  },
): Promise<string[]> {
  const { event } = expected;
  return deliveryProblems(verify, request, {
    url: expected.url,
    id: event.id,
    target: event.target,
    type: expected.type,
    now: expected.now,
    secrets: expected.secrets,
    headers: {
      "x-briefkasten-source": event.source,
      "x-briefkasten-event": event.event,
      "x-briefkasten-project": event.project,
      "x-briefkasten-target": event.target,
      "x-briefkasten-forward": expected.forward,
    },
  });
}

/** The problems of the requests from `from` on: one POST of each event of `expected`. */
async function batchProblems(
  runtime: PushRuntime,
  endpoint: PushEndpoint,
  from: number,
  expected: ReadonlyMap<string, string>,
): Promise<string[]> {
  const requests = endpoint.requests.slice(from);
  if (requests.length !== expected.size) {
    return [`the endpoint got ${requests.length} POSTs, not ${expected.size}`];
  }
  const problems = await Promise.all(
    [...expected].map(([id, target]) => {
      const request = requests.find((each) => each.headers.get("webhook-id") === id);
      return request === undefined
        ? Promise.resolve([`no POST has the webhook-id ${id}, the event of ${target}`])
        : requestProblems(runtime, request, id, target);
    }),
  );
  return problems.flat();
}

/** Delivered, checked, and the endpoint still active. */
async function delivers(runtime: PushRuntime, endpoint: PushEndpoint): Promise<string[]> {
  const id = await runtime.emit("first");
  if (!(await received(runtime, endpoint, 1))) {
    return ["the endpoint got no POST for an event"];
  }
  const problems = await batchProblems(runtime, endpoint, 0, new Map([[id, "first"]]));
  const status = await runtime.endpointStatus();
  return status === "active" ? problems : [...problems, `after a 204 the endpoint is ${status}`];
}

/** A failed attempt is retried, with the same `webhook-id`. */
async function retries(runtime: PushRuntime, endpoint: PushEndpoint): Promise<string[]> {
  const from = endpoint.requests.length;
  endpoint.answer(500);
  const id = await runtime.emit("retried");
  if (!(await received(runtime, endpoint, from + 2))) {
    return [`an event answered 500 was POSTed ${endpoint.requests.length - from} times, not twice`];
  }
  return batchProblems(runtime, endpoint, from + 1, new Map([[id, "retried"]]));
}

/** `410 Gone` disables the endpoint; its events wait, and go once it is enabled. */
async function disables(runtime: PushRuntime, endpoint: PushEndpoint): Promise<string[]> {
  const from = endpoint.requests.length;
  endpoint.answer(410);
  const gone = await runtime.emit("gone");
  if (!(await received(runtime, endpoint, from + 1))) {
    return ["the endpoint got no POST for the event it answers 410"];
  }
  const status = await runtime.endpointStatus();
  if (status !== "disabled") {
    return [`after a 410 the endpoint is ${status}, not disabled`];
  }
  const held = await runtime.emit("held");
  await runtime.advance(PUSH_RETRY_SECONDS * MS_PER_SECOND * 2);
  if (endpoint.requests.length !== from + 1) {
    return [`a disabled endpoint got ${endpoint.requests.length - from - 1} more POSTs`];
  }
  await runtime.enable();
  if (!(await received(runtime, endpoint, from + 3))) {
    return [`an enabled endpoint got ${endpoint.requests.length - from - 1} of its 2 held events`];
  }
  const problems = await batchProblems(
    runtime,
    endpoint,
    from + 1,
    new Map([
      [gone, "gone"],
      [held, "held"],
    ]),
  );
  const after = await runtime.endpointStatus();
  return after === "active" ? problems : [...problems, `once enabled the endpoint is ${after}`];
}

/** Runs the scenario on a runtime: its problems, none when it delivers as Standard Webhooks says. */
export async function pushDeliveryProblems(
  runtime: PushRuntime,
  endpoint: PushEndpoint,
): Promise<string[]> {
  for (const step of [delivers, retries, disables]) {
    const problems = await step(runtime, endpoint);
    if (problems.length > 0) {
      return problems;
    }
  }
  return [];
}
