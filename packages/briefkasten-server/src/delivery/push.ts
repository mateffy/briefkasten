import {
  WEBHOOK_HEADERS,
  endpointUrlRefusal,
  liveSecrets,
  newChallenge,
  privateAddress,
  signWebhook,
  truncateBytes,
  verifyChallengeResponse,
  webhookPayload,
  type BriefkastenEvent,
  type Endpoint,
  type EndpointSettings,
  type Mode,
  type Receipt,
  type ReceiptError,
  type Runtime,
} from "briefkasten";

/**
 * One POST to a push endpoint, signed per Standard Webhooks, and what its answer means: the
 * HTTP answer is the delivery's receipt. 2xx is `done`; 410 Gone is `failed` and disables the
 * endpoint; 429, 502 and 504 are `failed` with the endpoint's `Retry-After` as the retry's wait;
 * anything else, a redirect (never followed), a timeout or a network error is `failed`.
 */

/** How the gateway POSTs: its fetch, clock, mode and signing key, and (on Node) a resolver. */
export interface PushDeps {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly runtime: Runtime;
  /** The instance's mode: the hosted service (`multi`) POSTs only over https to the internet. */
  readonly mode: () => Mode;
  readonly signing: () => EndpointSettings;
  /**
   * The addresses a host resolves to, where the runtime can tell (Node): in `multi` mode a name
   * that resolves into a private network is refused, as its address would be.
   */
  readonly resolve?: (host: string) => Promise<readonly string[]>;
  readonly userAgent: string;
}

/** What a POST came to: the receipt for its delivery, and whether the endpoint is gone (410). */
export interface PushResult {
  readonly receipt: Receipt;
  readonly gone: boolean;
}

const HTTP_GONE = 410;
/** Answers that ask the sender to slow down: their `Retry-After` is the retry's wait. */
const THROTTLED = new Set([429, 502, 504]);
/** How much of a failed answer's body the error keeps. */
const BODY_BYTES = 1024;
const MS = 1000;
const MIN_TIMEOUT_MS = 1000;
/** A request ends this long before the delivery's lease, so its own answer settles it. */
const LEASE_MARGIN_MS = 500;

/** The seconds a `Retry-After` asks for (seconds, or an HTTP date); undefined when unreadable. */
export function retryAfterSeconds(header: string | null, now: number): number | undefined {
  if (header === null) {
    return undefined;
  }
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / MS));
}

/** The start of a body, for an error: at most 1 KB; nothing when it cannot be read. */
async function bodyStart(response: Response): Promise<string | undefined> {
  const text = await response.text().catch(() => "");
  return text === "" ? undefined : truncateBytes(text, BODY_BYTES);
}

/** Why an endpoint must not be POSTed to now: its URL, or (in `multi` mode) where it resolves. */
export async function pushRefusal(deps: PushDeps, url: string): Promise<string | undefined> {
  const mode = deps.mode();
  const refusal = endpointUrlRefusal(url, mode);
  if (refusal !== undefined || mode !== "multi" || deps.resolve === undefined) {
    return refusal;
  }
  const host = new URL(url).hostname;
  const addresses = await deps.resolve(host).catch(() => []);
  const inside = addresses.find((address) => privateAddress(address));
  return inside === undefined
    ? undefined
    : `an endpoint must be on the internet: ${host} resolves to ${inside}`;
}

/** A request to an endpoint, not yet sent. */
interface Outgoing {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** The signed request of a body to an endpoint, with every live secret (and the gateway's key). */
async function signedRequest(
  deps: PushDeps,
  endpoint: Endpoint,
  message: { readonly id: string; readonly body: string },
  extra: Readonly<Record<string, string>> = {},
): Promise<Outgoing> {
  const now = deps.runtime.now();
  const { signingKey } = deps.signing();
  const headers = await signWebhook(
    {
      secrets: liveSecrets(endpoint.secrets, now),
      ...(signingKey === null ? {} : { secretKeys: [signingKey], endpointId: endpoint.id }),
    },
    { id: message.id, timestamp: Math.floor(now / MS), payload: message.body },
  );
  return {
    url: endpoint.url,
    headers: {
      ...headers,
      ...extra,
      "content-type": "application/json",
      "user-agent": deps.userAgent,
    },
    body: message.body,
  };
}

function failed(
  delivery: string,
  durationMs: number,
  error: ReceiptError,
  retryIn?: number,
): Receipt {
  return {
    delivery,
    outcome: "failed",
    durationMs,
    ...(retryIn === undefined ? {} : { retryIn }),
    error,
  };
}

/** An endpoint that did not answer in time. */
class PushTimeout extends Error {}

/** Sends with a time limit: past it, a {@link PushTimeout} is what it throws. */
async function sendWithin(
  deps: PushDeps,
  outgoing: Outgoing,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    controller.abort();
  }, timeoutMs);
  const stop = (): void => {
    controller.abort(signal?.reason);
  };
  // A delivery revoked before its request was made is not sent at all.
  if (signal?.aborted === true) {
    stop();
  }
  signal?.addEventListener("abort", stop);
  try {
    return await deps.fetch(
      new Request(outgoing.url, {
        method: "POST",
        // A redirect is a failure: the answer has to come from the endpoint itself.
        redirect: "manual",
        headers: outgoing.headers,
        body: outgoing.body,
        signal: controller.signal,
      }),
    );
  } catch (error) {
    throw late ? new PushTimeout(`no answer within ${timeoutMs} ms`) : error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * POSTs an event to an endpoint as delivery `delivery`: the payload `{ type, timestamp, data }`,
 * `webhook-id` the event's id (the same on every attempt), `webhook-timestamp` now.
 */
export async function pushEvent(
  deps: PushDeps,
  endpoint: Endpoint,
  event: BriefkastenEvent,
  delivery: { readonly id: string; readonly leaseMs: number },
  signal?: AbortSignal,
): Promise<PushResult> {
  const started = deps.runtime.now();
  const took = (): number => Math.max(0, deps.runtime.now() - started);
  const refusal = await pushRefusal(deps, endpoint.url);
  if (refusal !== undefined) {
    return {
      receipt: failed(delivery.id, took(), { message: refusal, type: "refused" }),
      gone: false,
    };
  }
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, delivery.leaseMs - LEASE_MARGIN_MS);
  const outgoing = await signedRequest(deps, endpoint, {
    id: event.id,
    body: JSON.stringify(webhookPayload(event)),
  });
  let response: Response;
  try {
    response = await sendWithin(deps, outgoing, timeoutMs, signal);
  } catch (error) {
    return {
      receipt: failed(delivery.id, took(), {
        message: errorText(error),
        type: error instanceof PushTimeout ? "timeout" : "network",
      }),
      gone: false,
    };
  }
  const { status } = response;
  if (status >= 200 && status < 300) {
    await response.body?.cancel();
    return { receipt: { delivery: delivery.id, outcome: "done", durationMs: took() }, gone: false };
  }
  const body = await bodyStart(response);
  const error: ReceiptError = {
    message:
      status === HTTP_GONE
        ? "the endpoint answered 410 Gone: it is disabled until it is enabled again"
        : status >= 300 && status < 400
          ? `the endpoint answered ${status}, a redirect: redirects are not followed`
          : `the endpoint answered ${status}`,
    type: `http_${status}`,
    ...(body === undefined ? {} : { stack: body }),
  };
  const retryIn = THROTTLED.has(status)
    ? retryAfterSeconds(response.headers.get("retry-after"), deps.runtime.now())
    : undefined;
  return { receipt: failed(delivery.id, took(), error, retryIn), gone: status === HTTP_GONE };
}

/** What an endpoint verification check came to. */
export interface EndpointCheck {
  readonly verified: boolean;
  /** The endpoint's HTTP status; `null` when it did not answer. */
  readonly status: number | null;
  /** Why it failed, in words; `null` when it passed. */
  readonly error: string | null;
}

const CHECK_TIMEOUT_MS = 15_000;

/**
 * Standard Webhooks endpoint verification: a dedicated POST, signed like a delivery, with a
 * `webhook-challenge` and no event; it passes when the answer is 2xx with the
 * `webhook-challenge-response` one of the endpoint's live secrets (or the gateway's key) makes.
 */
export async function challengeEndpoint(
  deps: PushDeps,
  endpoint: Endpoint,
): Promise<EndpointCheck> {
  const refusal = await pushRefusal(deps, endpoint.url);
  if (refusal !== undefined) {
    return { verified: false, status: null, error: refusal };
  }
  const challenge = newChallenge(deps.runtime.random);
  const outgoing = await signedRequest(
    deps,
    endpoint,
    { id: `chk_${challenge.slice(0, 16).replaceAll(/[^A-Za-z0-9]/g, "")}`, body: "{}" },
    { [WEBHOOK_HEADERS.challenge]: challenge },
  );
  let response: Response;
  try {
    response = await sendWithin(deps, outgoing, CHECK_TIMEOUT_MS);
  } catch (error) {
    return { verified: false, status: null, error: errorText(error) };
  }
  await response.body?.cancel();
  const { status } = response;
  if (status < 200 || status >= 300) {
    return { verified: false, status, error: `the endpoint answered ${status}` };
  }
  const header = response.headers.get(WEBHOOK_HEADERS.challengeResponse);
  if (header === null) {
    return {
      verified: false,
      status,
      error: `the answer has no ${WEBHOOK_HEADERS.challengeResponse} header`,
    };
  }
  const now = deps.runtime.now();
  const { publicKey } = deps.signing();
  const keys = [
    ...liveSecrets(endpoint.secrets, now).map((secret) => ({ secret })),
    ...(publicKey === null ? [] : [{ publicKey, endpointId: endpoint.id }]),
  ];
  return (await verifyChallengeResponse(keys, challenge, header))
    ? { verified: true, status, error: null }
    : {
        verified: false,
        status,
        error: `the ${WEBHOOK_HEADERS.challengeResponse} does not answer the challenge with the endpoint's key`,
      };
}
