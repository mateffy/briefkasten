import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { BriefkastenEvent, DeliveryInfo, DeliveryPolicy, Hello, ReceiptError } from "briefkasten";
import { z } from "zod";
import { isRecord } from "./matchers";

/**
 * A scenario: one exchange between a client library and a gateway, written once and played
 * against every client. The gateway side (`script`) is what the conformance gateway does and
 * checks on the wire; the client side (`client`) is what the runner does with its library; and
 * `observe` is what the app must have seen. See the package's README for the format.
 */

/** The transports a stream runs over; every scenario lists the ones it runs over. */
export const Transport = z.enum(["websocket", "sse"]);
export type Transport = z.infer<typeof Transport>;

/** A JSON value a matcher compares with (`matchers.ts`). */
const Matcher = z.unknown();

/** A protocol version, `major.minor`. */
export const Version = z.string().regex(/^\d+\.\d+$/, "a version, major.minor");

/** A time window in milliseconds, measured from the end of the step before. */
const Within = z.tuple([z.number().int().nonnegative(), z.number().int().positive()]);

/** The bounds of the wait since the previous connection ended (a reconnect's backoff). */
const After = z.object({
  minMs: z.number().int().nonnegative().optional(),
  maxMs: z.number().int().positive().optional(),
});

/** What a connection attempt must carry. Each part is checked only when it is given. */
const Expect = z.object({
  /** Default: the session's transport. */
  transport: Transport.optional(),
  /** The path below the session's base URL, e.g. `/api/v1/stream`. */
  path: Matcher.optional(),
  /** The query: a repeated parameter as an array, others as a string. Unlisted ones fail. */
  query: Matcher.optional(),
  /** Request headers by lower-case name; only the listed ones are compared. */
  headers: z.record(z.string(), Matcher).optional(),
  /** The bearer token, from the header or the `bearer.` subprotocol. Default: the session's. */
  bearer: Matcher.optional(),
});
type Expect = z.infer<typeof Expect>;

/** What an attempt must carry, with what differs by transport (`since` is a header on SSE). */
const ExpectByTransport = Expect.extend({
  websocket: Expect.omit({ transport: true }).optional(),
  sse: Expect.omit({ transport: true }).optional(),
});

const Attempt = z.object({ expect: ExpectByTransport.optional(), after: After.optional() });
/** What a step that takes a connection attempt says of it. */
export type AttemptSpec = z.infer<typeof Attempt>;

/** What an attempt over `transport` must carry: the common part and that transport's. */
export function expectFor(spec: AttemptSpec, transport: Transport): Expect {
  const { websocket, sse, ...common } = spec.expect ?? {};
  return { ...common, ...(transport === "websocket" ? websocket : sse) };
}

/** An event of `scenarios/events.json` by id, with fields to override. */
const EventRef = z.looseObject({ $event: z.string() });

/** What the gateway sends: a message of the protocol, a raw frame, or (SSE) a heartbeat. */
const ServerMessage = z.union([
  z.object({ type: z.literal("hello") }).extend(Hello.shape),
  z.object({
    type: z.literal("event"),
    event: z.union([EventRef, BriefkastenEvent.loose()]),
    delivery: DeliveryInfo.optional(),
  }),
  z.object({ type: z.literal("gap"), since: z.string() }),
  z.object({
    type: z.literal("revoke"),
    delivery: z.string(),
    reason: z.enum(["expired", "settled"]),
  }),
  /** Sent as it is: a WebSocket message, or an SSE frame's `data:` line. */
  z.object({ raw: z.string() }),
  /** An SSE comment line (`: ping`); nothing on a WebSocket. */
  z.object({ heartbeat: z.literal(true) }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

const Refusal = z.object({
  status: z.number().int().min(400).max(599),
  code: z.string(),
  message: z.string().optional(),
});

/** One step of a scripted session; the steps run in order. */
export interface Step {
  readonly accept?: AttemptSpec | undefined;
  readonly refuse?: (z.infer<typeof Refusal> & AttemptSpec) | undefined;
  readonly refuseUpgrade?: AttemptSpec | undefined;
  readonly send?: ServerMessage | undefined;
  readonly receive?: unknown;
  readonly within?: readonly [number, number] | undefined;
  readonly allow?: readonly "extend"[] | undefined;
  readonly silence?: number | undefined;
  readonly close?: { readonly code?: number | undefined } | undefined;
  readonly drop?: true | undefined;
  readonly closeFrame?: { readonly code?: number | undefined; readonly holdMs: number } | undefined;
  readonly wait?: number | undefined;
  readonly closed?: { readonly within?: readonly [number, number] | undefined } | undefined;
  readonly pinged?: { readonly within: readonly [number, number] } | undefined;
  readonly refuseReceipts?: z.infer<typeof Refusal> | undefined;
  readonly slowReceipts?: number | undefined;
  readonly repeat?: { readonly times: number; readonly steps: readonly Step[] } | undefined;
}

/** A step or an action: an object of exactly these keys. */
function one<T extends z.ZodRawShape>(shape: T): ReturnType<typeof z.strictObject<T>> {
  return z.strictObject(shape);
}

export const Step: z.ZodType<Step> = z.lazy(() =>
  z.union([
    one({ accept: Attempt }),
    one({ refuse: Refusal.extend(Attempt.shape) }),
    one({ refuseUpgrade: Attempt }),
    one({ send: ServerMessage }),
    one({
      receive: Matcher,
      within: Within.optional(),
      allow: z.array(z.literal("extend")).optional(),
    }),
    one({ silence: z.number().int().positive() }),
    one({ close: z.object({ code: z.number().int().min(1000).max(4999).optional() }) }),
    one({ drop: z.literal(true) }),
    one({
      closeFrame: z.object({
        code: z.number().int().min(1000).max(4999).optional(),
        holdMs: z.number().int().positive(),
      }),
    }),
    one({ wait: z.number().int().nonnegative() }),
    one({ closed: z.object({ within: Within.optional() }) }),
    one({ pinged: z.object({ within: Within }) }),
    one({ refuseReceipts: Refusal }),
    one({ slowReceipts: z.number().int().positive() }),
    one({
      repeat: z.object({ times: z.number().int().min(1).max(5000), steps: z.array(Step).min(1) }),
    }),
  ]),
);

/** What a handler does, one action after another; the closed list every runner implements. */
export const Action = z.union([
  one({ return: z.literal("ok") }),
  one({ throw: z.object({ message: z.string(), type: z.string().optional() }) }),
  one({ throwAlreadyRunning: z.object({ remainingMs: z.number().int().nonnegative() }) }),
  one({ throwReceiptFailure: ReceiptError.extend({ message: z.string() }) }),
  one({ ack: z.literal(true) }),
  one({
    nack: z.object({
      retryIn: z.number().int().nonnegative().optional(),
      error: z.object({ message: z.string(), type: z.string().optional() }).optional(),
    }),
  }),
  one({ sleep: z.number().int().nonnegative() }),
  one({ waitCancelled: z.object({ maxMs: z.number().int().positive() }) }),
  one({ record: z.string().min(1) }),
  one({ recordEvent: z.literal(true) }),
]);
export type Action = z.infer<typeof Action>;

/** A handler: its pattern (or several), what it does, and per attempt what it does instead. */
export const HandlerSpec = z.strictObject({
  pattern: z.union([z.string(), z.array(z.string()).min(1)]),
  do: z.array(Action),
  onAttempt: z.record(z.string().regex(/^\d+$/), z.array(Action)).optional(),
});
export type HandlerSpec = z.infer<typeof HandlerSpec>;

/**
 * The client's options, in the TypeScript client's names; each runner maps them to its own. A
 * string may name the session's `$url`, `$token` or `$transport`, which the gateway fills in.
 * `null` is "not given".
 */
export const ClientOptions = z.strictObject({
  url: z.string().optional(),
  token: z.string().nullable().optional(),
  transport: z.string().optional(),
  filters: z.array(z.string()).optional(),
  project: z.string().optional(),
  since: z.string().optional(),
  reconnectDelayMs: z.number().int().positive().optional(),
  receipts: z.boolean().optional(),
  instance: z.string().optional(),
  prefetch: z.number().int().positive().optional(),
  concurrency: z.number().int().positive().optional(),
  maxRunMs: z.number().int().positive().optional(),
  /** What a redaction gives for every error: the runner passes a function that returns it. */
  redactError: ReceiptError.optional(),
  drainMs: z.number().int().nonnegative().optional(),
  /** Record each call of `onEvent` (an observation `{ "onEvent": <id> }`). */
  onEvent: z.boolean().optional(),
  /** Record each hello (`{ "hello": <instance> }`) and each gap (`{ "gap": <since> }`). */
  onHello: z.boolean().optional(),
  onGap: z.boolean().optional(),
  /** How often a WebSocket says the text `ping`. */
  pingMs: z.number().int().positive().optional(),
});
export type ClientOptions = z.infer<typeof ClientOptions>;

export const StopAfter = z.union([
  /** Once the gateway's script ended. */
  one({ script: z.literal(true) }),
  /** Once the client ended with a final error. */
  one({ final: z.literal(true) }),
  /** This long after the client started: then the runner closes it. */
  one({ ms: z.number().int().positive() }),
]);
export type StopAfter = z.infer<typeof StopAfter>;

export const ClientSpec = z.strictObject({
  /** `inbox`: `connect()` and its handlers (default). `stream`: the low-level `listen()`. */
  api: z.enum(["inbox", "stream"]).default("inbox"),
  options: ClientOptions,
  /** Environment variables set while the client is made. */
  env: z.record(z.string(), z.string()).optional(),
  handlers: z.array(HandlerSpec).default([]),
  stopAfter: StopAfter,
});
export type ClientSpec = z.infer<typeof ClientSpec>;

/** A step against a real gateway (`live` scenarios). */
export const LiveStep = z.union([
  /** Waits until this many stream connections were opened, then lets them settle. */
  one({ connected: z.number().int().positive() }),
  /** Posts a webhook to the `generic` source `ci`; `as` names the event it made. */
  one({
    post: z.object({
      event: z.string(),
      target: z.string(),
      body: z.record(z.string(), z.unknown()).optional(),
      /** More headers, or other ones (a wrong secret). */
      headers: z.record(z.string(), z.string()).optional(),
    }),
    as: z.string().optional(),
  }),
  /** Calls the management API until its answer matches, at most `untilMs`. */
  one({
    api: z.object({
      call: z.string(),
      input: z.record(z.string(), z.unknown()),
      expect: Matcher.optional(),
      untilMs: z.number().int().positive().optional(),
    }),
  }),
  one({ wait: z.number().int().nonnegative() }),
]);
export type LiveStep = z.infer<typeof LiveStep>;

const Common = {
  /** The protocol version that introduced (or last changed) the scenario. */
  protocol: Version,
  /** Its path below `scenarios/`, without `.json`. */
  name: z.string().regex(/^[a-z-]+\/[a-z0-9-]+$/),
  about: z.string().min(1),
  transports: z.array(Transport).min(1),
  client: ClientSpec,
  /** What the app saw, in order: a list of observations, or a matcher of the list. */
  observe: Matcher,
  /** Totals over the whole run, compared when given. */
  summary: z.strictObject({ maxConcurrent: z.number().int().positive().optional() }).optional(),
  /** How long the whole script may take. */
  timeoutMs: z.number().int().positive().optional(),
  /** How long a step waits for what it expects when it names no bound of its own. */
  stepMs: z.number().int().positive().optional(),
  /**
   * Why the scenario does not run yet: what it expects is decided, and the reference does not do
   * it. A runner skips it and says so.
   */
  pending: z.string().min(1).optional(),
  /**
   * A big scenario (a burst of a thousand events) that cannot share the machine: runners run
   * the serial scenarios first, together, with no other run, then the rest (README, "Choose the
   * runs").
   */
  serial: z.boolean().optional(),
};

export const ScriptedScenario = z.strictObject({
  ...Common,
  live: z.literal(false).optional(),
  script: z.array(Step),
});
export type ScriptedScenario = z.infer<typeof ScriptedScenario>;

export const LiveScenario = z.strictObject({
  ...Common,
  live: z.literal(true),
  /** The subscriber's delivery policy on the real gateway. */
  gateway: z.strictObject({ delivery: DeliveryPolicy }),
  script: z.array(LiveStep),
});
export type LiveScenario = z.infer<typeof LiveScenario>;

export const Scenario = z.union([ScriptedScenario, LiveScenario]);
export type Scenario = z.infer<typeof Scenario>;

/** The shared envelopes: `scenarios/events.json`, by id. */
export const Events = z.record(z.string(), BriefkastenEvent.loose());
export type Events = z.infer<typeof Events>;

/** The scenarios folder of this package. */
export const SCENARIOS_DIR = join(import.meta.dirname, "..", "scenarios");

function jsonFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? jsonFiles(join(dir, entry.name))
        : entry.name.endsWith(".json")
          ? [join(dir, entry.name)]
          : [],
    )
    .toSorted();
}

/** A scenario's JSON, its `$repeat`s expanded, checked. */
export function parseScenario(json: unknown): z.ZodSafeParseResult<Scenario> {
  return Scenario.safeParse(expandRepeats(json));
}

/** A scenario file, read and checked: its name must be its path. */
export function readScenario(dir: string, file: string): Scenario {
  const parsed = parseScenario(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) {
    throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
  }
  const name = relative(dir, file)
    .split(sep)
    .join("/")
    .replace(/\.json$/, "");
  if (parsed.data.name !== name) {
    throw new Error(`${file}: its name is ${parsed.data.name}, its path says ${name}`);
  }
  return parsed.data;
}

/** Every scenario below `dir` (the shared `events.json` aside), by name. */
export function loadScenarios(dir: string = SCENARIOS_DIR): Map<string, Scenario> {
  const files = jsonFiles(dir).filter((file) => relative(dir, file) !== "events.json");
  return new Map(
    files.map((file) => {
      const scenario = readScenario(dir, file);
      return [scenario.name, scenario];
    }),
  );
}

export function loadEvents(dir: string = SCENARIOS_DIR): Events {
  return Events.parse(JSON.parse(readFileSync(join(dir, "events.json"), "utf8")));
}

/** What the gateway fills in for a session. */
export interface Placeholders {
  readonly url: string;
  readonly token: string;
  readonly transport: Transport;
}

/** A value with every string's leading `$url`, and a whole `$token` or `$transport`, filled in. */
export function fill(value: unknown, with_: Placeholders): unknown {
  if (typeof value === "string") {
    return value
      .replace(/^\$url/, with_.url)
      .replace(/^\$token$/, with_.token)
      .replace(/^\$transport$/, with_.transport);
  }
  if (Array.isArray(value)) {
    return value.map((each: unknown) => fill(each, with_));
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, fill(each, with_)]));
}

/**
 * A scenario's JSON with every `{ "$repeat": [text, n] }` made the text n times: a long input or
 * expected value (an error to trim) written short.
 */
export function expandRepeats(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(expandRepeats);
  }
  if (!isRecord(value)) {
    return value;
  }
  const repeat = value["$repeat"];
  if (repeat !== undefined) {
    const [text, times]: readonly unknown[] = Array.isArray(repeat) ? repeat : [];
    if (typeof text !== "string" || typeof times !== "number") {
      throw new Error("$repeat takes [text, times]");
    }
    return text.repeat(times);
  }
  return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, expandRepeats(each)]));
}

/** The client as a runner gets it: the session's URL and token unless the scenario says. */
export function clientFor(scenario: Scenario, with_: Placeholders): ClientSpec {
  const options = { url: "$url", token: "$token", ...scenario.client.options };
  return ClientSpec.parse(fill({ ...scenario.client, options }, with_));
}

/**
 * An event reference made a full envelope: `{ "$event": id, ...overrides }` from the shared
 * events, with `{n}` in a string replaced by `n` (a repeated step's count).
 */
export function eventOf(
  events: Events,
  value: Readonly<Record<string, unknown>>,
): BriefkastenEvent {
  const ref = EventRef.safeParse(value);
  if (!ref.success) {
    return BriefkastenEvent.loose().parse(value);
  }
  const { $event: id, ...overrides } = ref.data;
  const shared = events[id];
  if (shared === undefined) {
    throw new Error(`no event ${id} in events.json`);
  }
  return BriefkastenEvent.loose().parse({ ...shared, ...overrides });
}

/** A value with `{n}` replaced by `n` in every string (a repeated step's count, from 1). */
export function numbered(value: unknown, n: number): unknown {
  if (typeof value === "string") {
    return value.replaceAll("{n}", String(n));
  }
  if (Array.isArray(value)) {
    return value.map((each: unknown) => numbered(each, n));
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, numbered(each, n)]));
}
