import type { AdapterSample, SampleContext, SampleDelivery } from "./adapter";
import { randomBytes, toHex } from "./crypto";
import { recordOf } from "./object";

/**
 * Sending webhooks: an adapter's typed event builders make a provider's payload
 * (`github.events.pullRequest.opened({ repo: "acme/shop", number: 42 })`), and `send` posts it
 * to a hook URL signed the way the provider signs, a real delivery that goes through the
 * receiver's verification like the provider's own.
 */

/** A provider's delivery before it is signed: its payload, and how the provider signs one. */
export interface WebhookDelivery {
  /** The adapter that reads it, e.g. `github`. */
  readonly adapter: string;
  /** The event it becomes, e.g. `pull_request.opened`. */
  readonly event: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** The headers and raw body the provider posts for a payload, signed with the secret. */
  readonly sign: (
    payload: Readonly<Record<string, unknown>>,
    context: SampleContext,
  ) => Promise<SampleDelivery>;
}

/**
 * What a builder fills in a payload, where the provider has it; the rest comes from the
 * adapter's sample. Every builder takes the same fields, so random traffic fills any of them.
 */
export interface DeliveryFields {
  /** The repository (`owner/name`), team or project the event is about. */
  readonly repo?: string;
  /** The pull request's, issue's or run's number. */
  readonly number?: number;
  readonly title?: string;
  /** Who caused it: a login or a name. */
  readonly author?: string;
}

/** An adapter's builder: a delivery of one event, its sample with these fields. */
export type DeliveryBuilder = (fields?: DeliveryFields) => WebhookDelivery;

/** An adapter's builders, nested as it names them: `github.events.pullRequest.opened`. */
export interface BuilderTree {
  readonly [name: string]: DeliveryBuilder | BuilderTree;
}

/** A camelCase name in snake case (`pullRequest` is `pull_request`); any other name as it is. */
function snake(name: string): string {
  return /^[a-z][A-Za-z\d]*$/.test(name)
    ? name.replaceAll(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase()
    : name;
}

/**
 * An adapter's builders by event name, in the order it declares them: a builder's path, its
 * camelCase names in snake case (`pullRequest.opened` is `pull_request.opened`).
 */
export function flattenBuilders(tree: BuilderTree, prefix = ""): Map<string, DeliveryBuilder> {
  const flat = new Map<string, DeliveryBuilder>();
  for (const [name, each] of Object.entries(tree)) {
    const path = prefix === "" ? snake(name) : `${prefix}.${snake(name)}`;
    if (typeof each === "function") {
      flat.set(path, each);
    } else {
      for (const [inner, builder] of flattenBuilders(each, path)) {
        flat.set(inner, builder);
      }
    }
  }
  return flat;
}

/** An adapter's sample for `source test`, made by one of its builders. */
export function builtSample(event: string, title: string, build: DeliveryBuilder): AdapterSample {
  return {
    event,
    title,
    delivery: async (context) => {
      const delivery = build();
      return await delivery.sign(delivery.payload, context);
    },
  };
}

/** A copy of a payload with one value set at a dot path (`pull_request.title`). */
export function setPath(
  payload: Readonly<Record<string, unknown>>,
  path: string,
  value: unknown,
): Record<string, unknown> {
  const [head = "", ...rest] = path.split(".");
  return {
    ...payload,
    [head]: rest.length === 0 ? value : setPath(recordOf(payload[head]), rest.join("."), value),
  };
}

/** A delivery with values set at dot paths of its payload. */
export function withValues(
  delivery: WebhookDelivery,
  values: Readonly<Record<string, unknown>>,
): WebhookDelivery {
  const payload = Object.entries(values).reduce<Readonly<Record<string, unknown>>>(
    (each, [path, value]) => setPath(each, path, value),
    delivery.payload,
  );
  return { ...delivery, payload };
}

const REPOS = ["acme/shop", "acme/api", "acme/web", "example/inbox", "example/docs"];
const AUTHORS = ["octocat", "ada", "grace", "linus", "margaret", "dennis"];
const SUBJECTS = ["checkout", "login", "search", "invoices", "the inbox", "webhooks", "the API"];
const VERBS = ["Fix", "Speed up", "Refactor", "Document", "Test", "Simplify"];
const MAX_NUMBER = 999;

function pick(random: () => number, list: readonly string[]): string {
  const chosen = list[Math.floor(random() * list.length) % list.length];
  if (chosen === undefined) {
    throw new Error("briefkasten: nothing to pick from");
  }
  return chosen;
}

/** Random fields for simulated traffic: repositories (the given ones if any), numbers, titles, authors. */
export function randomFields(
  random: () => number,
  repos: readonly string[] = REPOS,
): DeliveryFields {
  return {
    repo: pick(random, repos.length > 0 ? repos : REPOS),
    number: 1 + Math.floor(random() * MAX_NUMBER),
    title: `${pick(random, VERBS)} ${pick(random, SUBJECTS)}`,
    author: pick(random, AUTHORS),
  };
}

export interface SendOptions {
  /** The source's hook URL. */
  readonly url: string;
  /** The source's secret, which the delivery is signed with. */
  readonly secret: string;
  readonly delivery: WebhookDelivery;
  readonly fetch?: (request: Request) => Promise<Response>;
  /** Epoch milliseconds, for the signature's timestamp. */
  readonly now?: () => number;
}

export interface SendResult {
  /** The delivery id it was sent with (the provider's delivery header). */
  readonly id: string;
  readonly status: number;
  readonly ok: boolean;
  /** What the receiver answered. */
  readonly body: string;
}

const ID_BYTES = 16;

/** Posts a delivery to a hook URL, signed with the secret the way the provider signs. */
export async function send(options: SendOptions): Promise<SendResult> {
  const id = toHex(randomBytes(ID_BYTES));
  const now = options.now?.() ?? Date.now();
  const signed = await options.delivery.sign(options.delivery.payload, {
    secret: options.secret,
    now,
    id,
  });
  const post = options.fetch ?? ((request: Request): Promise<Response> => fetch(request));
  const response = await post(
    new Request(options.url, { method: "POST", headers: signed.headers, body: signed.body }),
  );
  return { id, status: response.status, ok: response.ok, body: await response.text() };
}
