import { base62Token } from "./crypto";
import type { DeliveryPolicy, Mode, Receipts } from "./model";
import type { BriefkastenEvent } from "./events";
import { truncateBytes } from "./protocol";
import type { WebhookPayload } from "./standard-webhooks";

/**
 * Push endpoints: a subscriber may have an HTTP endpoint the gateway POSTs each of its events to,
 * signed per Standard Webhooks. What is the same wherever it runs is here: the payload, the
 * event's type, the default delivery policy and retry schedule, the endpoint's id, and which URLs
 * an endpoint may have.
 */

/**
 * The waits between attempts the Standard Webhooks spec gives as its example: after the first
 * attempt (at once), 5 seconds, 5 minutes, 30 minutes, 2, 5, 10, 14, 20 and 24 hours.
 */
export const PUSH_SCHEDULE_SECONDS: readonly number[] = [
  5, 300, 1800, 7200, 18_000, 36_000, 50_400, 72_000, 86_400,
];

/** How far each wait may move, either way: ±10%. */
export const PUSH_JITTER = 0.1;

/**
 * A push subscriber's receipts by default: an attempt has 30 seconds to answer, and an event has
 * ten attempts on the spec's schedule (about three days in all) before it is a dead letter.
 */
export const PUSH_RECEIPTS: Receipts = {
  timeoutSeconds: 30,
  attempts: PUSH_SCHEDULE_SECONDS.length + 1,
  backoff: { kind: "schedule", seconds: [...PUSH_SCHEDULE_SECONDS], jitter: PUSH_JITTER },
  errors: true,
};

/** How many POSTs to one endpoint may be on their way at once, by default. */
export const PUSH_PREFETCH = 10;

/** A push subscriber's delivery policy by default. */
export const PUSH_DELIVERY: DeliveryPolicy = {
  mode: "one",
  strategy: { kind: "round-robin" },
  prefetch: PUSH_PREFETCH,
  receipts: PUSH_RECEIPTS,
};

/** The answer by which a receiver asks not to be sent to again. */
export const HTTP_GONE = 410;

/** Answers that ask the sender to slow down: their `Retry-After` is the retry's wait. */
export const THROTTLED_STATUSES: readonly number[] = [429, 502, 504];

/** How much of a failed answer's body an error keeps. */
export const ANSWER_HEAD_BYTES = 1024;

const MS_PER_SECOND = 1000;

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
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / MS_PER_SECOND));
}

/**
 * What the answer to a POSTed delivery says, the same for a push endpoint and a listener's
 * forward: a 2xx delivered it; `410 Gone` asks not to be sent to again; a redirect is a failure
 * (never followed); 429, 502 and 504 give their `Retry-After` as the retry's wait.
 */
export interface DeliveryAnswer {
  readonly status: number;
  /** A 2xx: delivered. */
  readonly ok: boolean;
  /** `410 Gone`. */
  readonly gone: boolean;
  /** A 3xx, which is not followed. */
  readonly redirect: boolean;
  /** The start of a failed answer's body, at most {@link ANSWER_HEAD_BYTES}; none when empty. */
  readonly head?: string;
  /** The wait a throttled answer asked for, in seconds. */
  readonly retryIn?: number;
}

/** Reads an answer: a delivered one's body is let go unread; a failed one's is read only so far. */
export async function deliveryAnswer(response: Response, now: number): Promise<DeliveryAnswer> {
  const { status } = response;
  const facts = {
    status,
    ok: status >= 200 && status < 300,
    gone: status === HTTP_GONE,
    redirect: status >= 300 && status < 400,
  };
  if (facts.ok) {
    await response.body?.cancel();
    return facts;
  }
  const head = await answerHead(response);
  const retryIn = THROTTLED_STATUSES.includes(status)
    ? retryAfterSeconds(response.headers.get("retry-after"), now)
    : undefined;
  return {
    ...facts,
    ...(head === "" ? {} : { head }),
    ...(retryIn === undefined ? {} : { retryIn }),
  };
}

/** The first {@link ANSWER_HEAD_BYTES} of a body, read no further; what was read if it breaks off. */
async function answerHead(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return "";
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < ANSWER_HEAD_BYTES) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // A body that breaks off still says what it said so far.
  }
  await reader.cancel().catch(() => undefined);
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return truncateBytes(new TextDecoder().decode(bytes), ANSWER_HEAD_BYTES);
}

const ID_LENGTH = 16;

/** A new endpoint id: `ep_` and 16 base62 characters. */
export function newEndpointId(random: (size: number) => Uint8Array): string {
  return base62Token("ep", random).slice(0, "ep_".length + ID_LENGTH);
}

/**
 * An event's Standard Webhooks type: `<source>.<event>`, full-stop delimited, each segment of
 * `A-Z a-z 0-9 _` (any other character becomes `_`, and empty segments go). A source
 * `acme-github` with `pull_request.opened` is `acme_github.pull_request.opened`.
 */
export function webhookType(source: string, event: string): string {
  return `${source}.${event}`
    .split(".")
    .map((segment) => segment.replaceAll(/[^A-Za-z0-9_]/g, "_"))
    .filter((segment) => segment !== "")
    .join(".");
}

/**
 * What an endpoint is POSTed: the payload the spec recommends, `{ type, timestamp, data }`. The
 * timestamp is when the gateway received the event; the data is the event exactly as a stream
 * gives it, so a handler written for the stream reads a push the same way.
 */
export function webhookPayload(event: BriefkastenEvent): WebhookPayload<BriefkastenEvent> {
  const { id, tenant, project, adapter, source, target, at, body, test } = event;
  const data: BriefkastenEvent = {
    id,
    tenant,
    project,
    adapter,
    source,
    target,
    event: event.event,
    at,
    body,
    ...(test === true ? { test } : {}),
  };
  return { type: webhookType(source, event.event), timestamp: at, data };
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** IPv4 ranges no endpoint of the hosted service may be in: `[first octets, prefix length]`. */
const PRIVATE_V4: readonly (readonly [number, number])[] = [
  [0x00_00_00_00, 8], // this network
  [0x0a_00_00_00, 8], // private
  [0x64_40_00_00, 10], // carrier-grade NAT (and tailnets)
  [0x7f_00_00_00, 8], // loopback
  [0xa9_fe_00_00, 16], // link-local (cloud metadata)
  [0xac_10_00_00, 12], // private
  [0xc0_00_00_00, 24], // IETF protocol assignments
  [0xc0_a8_00_00, 16], // private
  [0xc6_12_00_00, 15], // benchmarking
  [0xe0_00_00_00, 3], // multicast, reserved, broadcast
];

const BITS = 32;
const OCTET = 256;

function privateV4(octets: readonly number[]): boolean {
  const address = octets.reduce((sum, octet) => sum * OCTET + octet, 0);
  return PRIVATE_V4.some(([network, prefix]) => {
    const size = 2 ** (BITS - prefix);
    return Math.floor(address / size) === Math.floor(network / size);
  });
}

/** Whether an IPv6 address (no brackets) is loopback, unspecified, unique-local, link-local or multicast. */
function privateV6(address: string): boolean {
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)?.[1];
  if (mapped !== undefined) {
    return privateAddress(mapped);
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex !== null) {
    const words = hex.slice(1).map((word) => Number.parseInt(word, 16));
    return privateV4(words.flatMap((word) => [word >> 8, word & 0xff]));
  }
  return (
    lower === "::" ||
    lower === "::1" ||
    /^f[cd][0-9a-f]{0,2}:/.test(lower) ||
    /^fe[89ab][0-9a-f]?:/.test(lower) ||
    /^ff[0-9a-f]{0,2}:/.test(lower)
  );
}

/**
 * Whether a host (an address as a URL or a resolver gives it) is private: loopback, private,
 * link-local, carrier-grade NAT, multicast or reserved, or a name that only resolves inside a
 * network (`localhost`, `*.local`, `*.internal`, `*.home.arpa`, a name without a dot).
 */
export function privateAddress(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const v4 = IPV4.exec(bare);
  if (v4 !== null) {
    return privateV4(v4.slice(1).map(Number));
  }
  if (bare.includes(":")) {
    return privateV6(bare);
  }
  const name = bare.toLowerCase().replace(/\.$/, "");
  return (
    !name.includes(".") ||
    name === "localhost" ||
    /\.(localhost|local|internal|home\.arpa)$/.test(name)
  );
}

/**
 * Whether a host is loopback only: `127.0.0.0/8`, `::1`, an IPv4-mapped loopback, or the name
 * `localhost`. A forward sends to loopback by default and to a private address only when asked
 * (`--allow-private`), which is why this stays apart from `privateAddress()`.
 */
export function loopbackAddress(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const v4 = IPV4.exec(bare);
  if (v4 !== null) {
    const octets = v4.slice(1).map((octet) => Number(octet));
    return octets[0] === 127;
  }
  if (bare.includes(":")) {
    return loopbackV6(bare);
  }
  return bare.toLowerCase().replace(/\.$/, "") === "localhost";
}

/** Whether an IPv6 address (no brackets) is loopback or an IPv4-mapped loopback. */
function loopbackV6(address: string): boolean {
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)?.[1];
  if (mapped !== undefined) {
    return loopbackAddress(mapped);
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex !== null) {
    const quad = hex
      .slice(1)
      .map((word) => Number.parseInt(word, 16))
      .flatMap((word) => [word >> 8, word & 0xff])
      .join(".");
    return loopbackAddress(quad);
  }
  return lower === "::1";
}

/**
 * Why an endpoint URL is refused on an instance of this mode; nothing when it is fine. The hosted
 * service (`multi`) POSTs only over https and only to the internet, never into its own network;
 * a self-hosted instance (`single`, `personal`) may POST anywhere, its own network included.
 */
export function endpointUrlRefusal(url: string, mode: Mode): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "not a URL";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "an endpoint is an http or https URL";
  }
  if (mode !== "multi") {
    return undefined;
  }
  if (parsed.protocol !== "https:") {
    return "an endpoint is an https URL";
  }
  return privateAddress(parsed.hostname)
    ? `an endpoint must be on the internet: ${parsed.hostname} is a private, loopback or link-local address`
    : undefined;
}
