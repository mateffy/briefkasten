import type { AdapterBinding, AdapterInstance, EventsTable } from "./adapter";
import { actionCallers } from "./actions";
import { eventId, randomBytes } from "./crypto";
import { keptHeaders, readBody } from "./delivery";
import { DEFAULT_MAX_BODY_BYTES } from "./document";
import { BriefkastenError, ERROR_STATUS, type ErrorCode } from "./errors";
import type { BriefkastenEvent } from "./events";
import {
  Handlers,
  type AnyHandler,
  type Handler,
  type HandlerContext,
  type RetryOptions,
} from "./handlers";
import { messageOf } from "./messages";
import { liveSecrets } from "./secrets";
import { DEFAULT_PROJECT } from "./model";
import type { BodyOf, Pattern, TablesOf } from "./patterns";
import type { EventStore, Runtime, StoredEvent } from "./ports";

/**
 * briefkasten inside an app: the app receives its webhooks itself, and briefkasten checks each
 * provider's signature with the source's adapter, parses the payload into an event, answers the
 * provider at once and then calls the handlers whose pattern matches.
 *
 *   const hooks = briefkasten({ sources: { github: github({ secrets: [secret] }) } });
 *   hooks.on("github:pull_request.opened", async (event) => { … });
 *   app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));   // Hono, Next.js, a Worker
 *   app.use("/webhooks", hooks.node);                          // Express, node:http
 *
 * A source's name is the last part of its URL: `github` takes the deliveries posted to
 * `/webhooks/github`.
 */

type AnyBinding = AdapterBinding<string, EventsTable>;

/** The sources by name, each an adapter's binding (`github({ secrets })`). */
export type EmbeddedSources = Readonly<Record<string, AnyBinding>>;

/** The part of an event store an embedded app keeps events in: a gateway's store fits. */
export type KeptEvents = Pick<EventStore, "append" | "get">;

export interface EmbeddedOptions<S extends EmbeddedSources> {
  readonly sources: S;
  /** Larger deliveries are refused with 413. Default 1 MiB. */
  readonly maxBodyBytes?: number;
  /** How often a failing handler runs again. Default 5 attempts, from 1 s. */
  readonly retry?: RetryOptions;
  /** Where events are kept for `replay`. Default: in memory, the last 1000. */
  readonly store?: KeptEvents;
  /** Where the app's log lines go. Default `console.warn`. */
  readonly log?: (message: string) => void;
  /** The clock and randomness; the platform's by default. */
  readonly runtime?: Runtime;
  /** Waits before a retry; a timer by default. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** The request and response of `node:http` (and Express), as much as `node` uses. */
export interface NodeRequest extends AsyncIterable<Uint8Array | string> {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}

export interface NodeResponse {
  writeHead(status: number, headers: Readonly<Record<string, string>>): unknown;
  end(body?: string): unknown;
}

export interface EmbeddedApp<S extends EmbeddedSources> {
  /** Runs `handler` for every event that matches the pattern (or any of several). */
  on<const P extends Pattern<TablesOf<S>> | readonly Pattern<TablesOf<S>>[]>(
    pattern: P,
    handler: Handler<BodyOf<TablesOf<S>, P>>,
  ): void;
  /** A standard fetch handler: `(Request) => Promise<Response>`. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** A Node request handler for Express and `node:http`; mount it before a body parser. */
  readonly node: (request: NodeRequest, response: NodeResponse) => void;
  /** Runs the handlers for a kept event again. */
  replay(id: string): Promise<void>;
  /** Waits until every event received so far has run its handlers. */
  idle(): Promise<void>;
  /** Stops: running handlers see their signal aborted, and no retry starts. */
  close(): Promise<void>;
}

const HTTP_ACCEPTED = 202;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_BAD_REQUEST = 400;
const MS_PER_SECOND = 1000;
const KEPT = 1000;
const TENANT = "default";
const DEFAULT_RETRY: RetryOptions = { attempts: 5, backoffMs: 1000 };

function answer(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function refusal(code: ErrorCode, message: string): Response {
  return answer(ERROR_STATUS[code], { error: { code, message } });
}

/** The last events, in memory. */
function memoryKept(): KeptEvents {
  const events = new Map<string, StoredEvent>();
  return {
    append: (event) => {
      events.set(event.id, event);
      for (const id of events.keys()) {
        if (events.size <= KEPT) {
          break;
        }
        events.delete(id);
      }
      return Promise.resolve();
    },
    get: (_tenant, id) => Promise.resolve(events.get(id)),
  };
}

const platform: Runtime = { now: () => Date.now(), random: randomBytes };

function timer(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** The source a request names: the last part of its path. */
function sourceOf(url: URL): string {
  return decodeURIComponent(url.pathname.split("/").findLast((part) => part !== "") ?? "");
}

/** A Node request as a fetch `Request`, its body read raw. */
async function requestOf(request: NodeRequest): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") {
      headers.set(name, value);
    } else if (value !== undefined) {
      headers.set(name, value.join(", "));
    }
  }
  const method = request.method ?? "GET";
  const chunks: Uint8Array[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
  }
  const body = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const host = headers.get("host") ?? "localhost";
  return new Request(new URL(request.url ?? "/", `http://${host}`), {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body }),
  });
}

/** Writes a fetch answer to a Node response. */
async function writeAnswer(response: NodeResponse, answered: Response): Promise<void> {
  const headers: Record<string, string> = {};
  answered.headers.forEach((value, name) => {
    headers[name] = value;
  });
  response.writeHead(answered.status, headers);
  response.end(await answered.text());
}

/**
 * Webhook handling inside an app. Each source is an adapter's binding; its name is the last part
 * of the URL its provider posts to.
 */
export function briefkasten<const S extends EmbeddedSources>(
  options: EmbeddedOptions<S>,
): EmbeddedApp<S> {
  const runtime = options.runtime ?? platform;
  const store = options.store ?? memoryKept();
  const log = options.log ?? ((message: string): void => console.warn(message));
  const sleep = options.sleep ?? timer;
  const retry = options.retry ?? DEFAULT_RETRY;
  const max = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const handlers = new Handlers();
  const closing = new AbortController();
  const bindings = Object.values(options.sources);
  const actions = actionCallers(bindings);
  const instances = new Map<string, { readonly key: string; readonly made: AdapterInstance }>();
  let running = Promise.resolve();
  /** The delivery ids seen, until when they count as repeats. */
  const seen = new Map<string, number>();

  /** A source's instance, made again when a secret of it expired since. */
  const instanceOf = (name: string, binding: AnyBinding): AdapterInstance => {
    const secrets = liveSecrets(binding.secrets, runtime.now());
    const key = secrets.join("\n");
    const known = instances.get(name);
    if (known?.key === key) {
      return known.made;
    }
    const made = binding.definition.create(
      binding.definition.optionsSchema.parse(binding.options),
      { tenant: TENANT, project: DEFAULT_PROJECT, source: name, secrets, now: runtime.now },
    );
    instances.set(name, { key, made });
    return made;
  };

  const context = (event: BriefkastenEvent): HandlerContext => ({
    log: (message) => {
      log(`briefkasten[${event.source}:${event.event}] ${message}`);
    },
    signal: closing.signal,
    actions,
    // An embedded app is its own gateway: there is no delivery to answer.
    delivery: null,
    ack: () => undefined,
    nack: () => undefined,
  });

  /** Runs the handlers of events, one event after another, unless the app closed. */
  const runAll = async (events: readonly BriefkastenEvent[]): Promise<void> => {
    for (const event of events) {
      if (closing.signal.aborted) {
        return;
      }
      await handlers.run(event, {
        context: context(event),
        retry,
        sleep,
        failed: (error) => {
          log(
            `briefkasten: a handler for ${event.source}:${event.event} ${event.id} failed: ${messageOf(error)}`,
          );
        },
      });
    }
  };

  /** Queues the handlers of events after the answer, behind the events before them. */
  const dispatch = (events: readonly BriefkastenEvent[]): void => {
    running = running.then(() => runAll(events));
  };

  const fetch = async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return refusal("not_found", "webhooks take POST");
    }
    const name = sourceOf(new URL(request.url));
    const binding = Object.hasOwn(options.sources, name) ? options.sources[name] : undefined;
    if (binding === undefined) {
      return refusal("not_found", `no source ${name}`);
    }
    const body = await readBody(request, max);
    if (body === undefined) {
      return refusal("too_large", `the body is larger than ${max} bytes`);
    }
    const result = await instanceOf(name, binding).handleWebhook(
      new Request(request.url, { method: "POST", headers: request.headers, body }),
      { rest: "" },
    );
    const status = result.response.status;
    if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
      const reason = await result.response.text();
      log(`briefkasten: ${name}: refused a delivery: ${reason}`);
      return refusal("unauthorized", `the delivery's signature does not verify: ${reason}`);
    }
    if (status >= HTTP_BAD_REQUEST || result.events.length === 0) {
      // A refusal, and an answer with nothing to hand out (a challenge, an ignored event), are the
      // adapter's own.
      return result.response;
    }
    const now = runtime.now();
    // A provider's retry of a delivery already published is acknowledged, not handled again.
    const fresh = result.events.filter((each) => {
      if (each.dedupe === undefined) {
        return true;
      }
      const key = `${name}/${each.dedupe.id}`;
      const until = seen.get(key);
      if (until !== undefined && until > now) {
        return false;
      }
      seen.set(key, now + each.dedupe.ttlSeconds * MS_PER_SECOND);
      return true;
    });
    const events: StoredEvent[] = fresh.map((each) => ({
      id: eventId(now, runtime.random),
      tenant: TENANT,
      project: DEFAULT_PROJECT,
      adapter: binding.id,
      source: name,
      target: each.target,
      event: each.event,
      at: new Date(now).toISOString(),
      body: each.body,
      verification: { ok: true, method: binding.id, reason: null },
      held: false,
      sizeBytes: body.byteLength,
      headers: keptHeaders(request.headers),
    }));
    for (const event of events) {
      await store.append(event);
    }
    dispatch(events);
    return answer(HTTP_ACCEPTED, { accepted: true, events: events.map((event) => event.id) });
  };

  function on<const P extends Pattern<TablesOf<S>> | readonly Pattern<TablesOf<S>>[]>(
    pattern: P,
    handler: Handler<BodyOf<TablesOf<S>, P>>,
  ): void;
  function on(pattern: string | readonly string[], handler: AnyHandler["handle"]): void {
    handlers.add(pattern, { handle: handler });
  }

  return {
    on,
    fetch,
    node: (request, response) => {
      void requestOf(request)
        .then(fetch)
        .then((answered) => writeAnswer(response, answered))
        .catch((error: unknown) => {
          log(`briefkasten: a delivery failed: ${messageOf(error)}`);
          response.writeHead(ERROR_STATUS.bad_request, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ error: { code: "bad_request", message: messageOf(error) } }),
          );
        });
    },
    replay: async (id) => {
      const event = await store.get(TENANT, id);
      if (event === undefined) {
        throw new BriefkastenError("not_found", `no kept event ${id}`);
      }
      dispatch([event]);
      await running;
    },
    idle: () => running,
    close: async () => {
      closing.abort();
      await running;
    },
  };
}
