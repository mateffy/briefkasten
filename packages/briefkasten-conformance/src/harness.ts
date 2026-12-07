import {
  AlreadyRunning,
  BriefkastenError,
  ReceiptFailure,
  STREAM_TRANSPORTS,
  connect,
  createBriefkastenClient,
  matchesPattern,
  type BriefkastenEvent,
  type ConnectOptions,
  type DeliveryInfo,
  type Hello,
  type ReceiptError,
  type NackOptions,
  type SocketConnector,
} from "briefkasten";
import { z } from "zod";
import { ClientSpec, type Action, type HandlerSpec, type Transport } from "./scenario";
import type { Result } from "./session";

/**
 * The TypeScript runner: it plays one scenario run with the TypeScript client, the reference
 * every other language's runner is held to. It does what the README's runner contract says, and
 * is the example of it.
 */

/** Ways to break the client on purpose, to show that the suite catches what it claims to. */
export interface Tamper {
  /** Opens the client's WebSockets (wrapping the platform's). */
  readonly connect?: SocketConnector | undefined;
  /** Sends the client's HTTP requests (the low-level stream's). */
  readonly fetch?: ((request: Request) => Promise<Response>) | undefined;
}

export interface RunOptions {
  /** The conformance gateway's URL. */
  readonly gateway: string;
  readonly name: string;
  readonly transport: Transport;
  readonly tamper?: Tamper | undefined;
}

/** How long a run waits for its stop at most (`script` or `final`). */
const STOP_MS = 60_000;
/** After the script ended, how long a client that should end by itself still gets. */
const FINAL_GRACE_MS = 2000;
/** How long closing the client may take before the run reports anyway. */
const CLOSE_MS = 15_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** What the app saw, in order, and how many events ran at once at most. */
export class Recorder {
  readonly observations: unknown[] = [];
  private active = 0;
  maxConcurrent = 0;
  /** Nothing is recorded once the client closed. */
  open = true;

  add(observation: unknown): void {
    if (this.open) {
      this.observations.push(observation);
    }
  }

  started(): void {
    this.active += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.active);
  }

  finished(): void {
    this.active -= 1;
  }

  private readonly errors = new Map<unknown, { error: { code?: string; final: boolean } }>();

  /** An error the client reported: recorded once, final when the client ended on it. */
  error(error: unknown, final: boolean): void {
    const seen = this.errors.get(error);
    if (seen !== undefined) {
      seen.error.final ||= final;
      return;
    }
    const observation = errorObservation(error, final);
    this.errors.set(error, observation);
    this.add(observation);
  }
}

/** An error as the app saw it: its code when it is the client's, and whether it was final. */
export function errorObservation(
  error: unknown,
  final: boolean,
): { error: { code?: string; final: boolean } } {
  return error instanceof BriefkastenError
    ? { error: { code: error.code, final } }
    : { error: { final } };
}

/** An error the way a scenario names one: its message, and its type as its name. */
export function errorFrom(spec: {
  readonly message: string;
  readonly type?: string | undefined;
}): Error {
  const error = new Error(spec.message);
  if (spec.type !== undefined) {
    error.name = spec.type;
  }
  return error;
}

/** One event as a handler gets it, with what settles it. */
export interface Target {
  readonly event: BriefkastenEvent;
  readonly delivery: DeliveryInfo | null;
  readonly signal: AbortSignal;
  ack(): void;
  nack(options?: NackOptions): void;
}

/** What a handler does for an event: its attempt's actions, or its own. */
export function actionsFor(handler: HandlerSpec, target: Target): readonly Action[] {
  return handler.onAttempt?.[String(target.delivery?.attempt ?? 1)] ?? handler.do;
}

/** Runs a handler's actions, one after another, recording what they say. */
export async function perform(
  actions: readonly Action[],
  target: Target,
  recorder: Recorder,
): Promise<void> {
  for (const action of actions) {
    if ("return" in action) {
      return;
    } else if ("throw" in action) {
      throw errorFrom(action.throw);
    } else if ("throwAlreadyRunning" in action) {
      throw new AlreadyRunning(target.event.id, action.throwAlreadyRunning.remainingMs);
    } else if ("throwReceiptFailure" in action) {
      throw new ReceiptFailure(action.throwReceiptFailure.message, action.throwReceiptFailure);
    } else if ("ack" in action) {
      target.ack();
    } else if ("nack" in action) {
      const { retryIn, error } = action.nack;
      target.nack({
        ...(retryIn === undefined ? {} : { retryIn }),
        ...(error === undefined ? {} : { error: errorFrom(error) }),
      });
    } else if ("sleep" in action) {
      await sleep(action.sleep);
    } else if ("waitCancelled" in action) {
      const began = Date.now();
      const id = target.delivery?.id ?? target.event.id;
      const signal = target.signal;
      const cancelled = await Promise.race([
        new Promise<boolean>((resolve) => {
          if (signal.aborted) {
            resolve(true);
          }
          signal.addEventListener("abort", () => resolve(true));
        }),
        sleep(action.waitCancelled.maxMs).then(() => false),
      ]);
      recorder.add(
        cancelled ? { cancelled: id, afterMs: Date.now() - began } : { notCancelled: id },
      );
    } else if ("record" in action) {
      recorder.add({ record: action.record });
    } else {
      recorder.add({ envelope: target.event });
    }
  }
}

/** The observation of an event handed on: its id, and its attempt when it has a delivery. */
function eventObservation(target: Target): unknown {
  return target.delivery === null
    ? { event: target.event.id }
    : { event: target.event.id, attempt: target.delivery.attempt };
}

/** A client of a run: it ends by itself (a final error) or when closed. */
interface Running {
  readonly ended: Promise<void>;
  close(): Promise<void>;
}

/** Sets environment variables while `make` runs, and puts them back. */
export function withEnv<T>(env: Readonly<Record<string, string>>, make: () => T): T {
  const saved = Object.keys(env).map((key) => ({ key, value: process.env[key] }));
  Object.assign(process.env, env);
  try {
    return make();
  } finally {
    for (const { key, value } of saved) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  }
}

function transportOf(spec: ClientSpec): (typeof STREAM_TRANSPORTS)[number] | undefined {
  return STREAM_TRANSPORTS.find((each) => each === spec.options.transport);
}

/** A value a scenario gave, or none (JSON's `null`). */
function given<T>(value: T | null | undefined): T | undefined {
  return value ?? undefined;
}

/** The options `connect()` and `createBriefkastenClient()` share. */
type Shared = Pick<
  ConnectOptions,
  | "url"
  | "project"
  | "since"
  | "reconnectDelayMs"
  | "receipts"
  | "instance"
  | "prefetch"
  | "maxRunMs"
  | "drainMs"
  | "redactError"
  | "pingMs"
  | "onHello"
  | "onGap"
>;

/** The options both APIs take, in the TypeScript client's names. */
function commonOptions(spec: ClientSpec, recorder: Recorder): Shared {
  const options = spec.options;
  const redact = options.redactError;
  return {
    url: String(options.url),
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.since === undefined ? {} : { since: options.since }),
    ...(options.reconnectDelayMs === undefined
      ? {}
      : { reconnectDelayMs: options.reconnectDelayMs }),
    ...(options.receipts === undefined ? {} : { receipts: options.receipts }),
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    ...(options.prefetch === undefined ? {} : { prefetch: options.prefetch }),
    ...(options.maxRunMs === undefined ? {} : { maxRunMs: options.maxRunMs }),
    ...(options.drainMs === undefined ? {} : { drainMs: options.drainMs }),
    ...(redact === undefined ? {} : { redactError: (): ReceiptError => redact }),
    ...(options.pingMs === undefined ? {} : { pingMs: options.pingMs }),
    ...(options.onHello === true
      ? {
          onHello: (hello: Hello): void => {
            recorder.add({ hello: hello.instance });
          },
        }
      : {}),
    ...(options.onGap === true
      ? {
          onGap: (since: string): void => {
            recorder.add({ gap: since });
          },
        }
      : {}),
  };
}

/** `connect()` with the scenario's handlers. */
function runInbox(spec: ClientSpec, recorder: Recorder, tamper: Tamper): Running {
  const options = spec.options;
  const transport = transportOf(spec);
  let inbox: ReturnType<typeof connect>;
  try {
    inbox = withEnv(spec.env ?? {}, () =>
      connect({
        ...commonOptions(spec, recorder),
        token: given(options.token),
        ...(transport === undefined ? {} : { transport }),
        ...(options.filters === undefined ? {} : { filters: options.filters }),
        ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
        ...(options.onEvent === true
          ? {
              onEvent: (event: BriefkastenEvent): void => {
                recorder.add({ onEvent: event.id });
              },
            }
          : {}),
        ...(tamper.connect === undefined ? {} : { connect: tamper.connect }),
      }),
    );
  } catch (error) {
    recorder.error(error, true);
    return { ended: Promise.resolve(), close: () => Promise.resolve() };
  }
  inbox.on("error", (error) => {
    recorder.error(error, false);
  });
  for (const [index, handler] of spec.handlers.entries()) {
    inbox.on(handler.pattern, async (event, context) => {
      const matching = spec.handlers.flatMap((each, at) =>
        matchesPattern(each.pattern, event) ? [at] : [],
      );
      const target: Target = { ...context, event };
      if (matching[0] === index) {
        recorder.add(eventObservation(target));
        recorder.started();
      }
      try {
        await perform(actionsFor(handler, target), target, recorder);
      } finally {
        if (matching.at(-1) === index) {
          recorder.finished();
        }
      }
    });
  }
  // `closed` says what the inbox ended on: the error its handlers were told is the final one.
  const ended = (async (): Promise<void> => {
    const error = await inbox.closed;
    if (error !== undefined) {
      recorder.error(error, true);
    }
  })();
  return { ended, close: () => inbox.close() };
}

/** `createBriefkastenClient().listen()`, one item at a time, settled by the handlers' actions. */
function runStream(spec: ClientSpec, recorder: Recorder, tamper: Tamper): Running {
  const options = spec.options;
  const stop = new AbortController();
  const transport = transportOf(spec);
  const client = createBriefkastenClient({
    ...commonOptions(spec, recorder),
    token: given(options.token),
    ...(transport === undefined ? {} : { transport }),
    signal: stop.signal,
    onError: (error) => {
      recorder.error(error, false);
    },
    connect: tamper.connect,
    fetch: tamper.fetch,
  });
  const ended = (async (): Promise<void> => {
    try {
      for await (const delivered of client.listen(...(options.filters ?? []))) {
        recorder.add(eventObservation(delivered));
        const handler = spec.handlers.find((each) => matchesPattern(each.pattern, delivered.event));
        if (handler !== undefined) {
          recorder.started();
          await perform(actionsFor(handler, delivered), delivered, recorder).catch(() => undefined);
          recorder.finished();
        }
      }
    } catch (error) {
      recorder.error(error, true);
    }
  })();
  return {
    ended,
    close: async () => {
      stop.abort();
      await ended;
    },
  };
}

async function control(url: string, init: { method: string; body?: unknown }): Promise<unknown> {
  const response = await fetch(url, {
    method: init.method,
    headers: { "content-type": "application/json" },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const body: unknown = await response.json();
  if (!response.ok) {
    throw new Error(`${init.method} ${url}: ${response.status} ${JSON.stringify(body)}`);
  }
  return body;
}

/** A session as the control API answers it. */
const Created = z.object({ id: z.string(), client: z.unknown() });

/** A run's result as the control API answers it. */
const Answered = z.object({
  ok: z.boolean(),
  failures: z.array(z.object({ step: z.string(), expected: z.unknown(), got: z.unknown() })),
  transcript: z.array(z.string()),
});

/** Runs one scenario over one transport with the TypeScript client; answers the gateway's result. */
export async function runScenario(options: RunOptions): Promise<Result> {
  const sessions = `${options.gateway}/_conformance/sessions`;
  const created = await control(sessions, {
    method: "POST",
    body: { name: options.name, transport: options.transport, sdk: "ts" },
  });
  const { id, client } = Created.parse(created);
  const spec = ClientSpec.parse(client);
  const recorder = new Recorder();
  const tamper = options.tamper ?? {};
  const began = Date.now();
  const running =
    spec.api === "inbox" ? runInbox(spec, recorder, tamper) : runStream(spec, recorder, tamper);
  const stop = spec.stopAfter;
  if ("script" in stop) {
    await control(`${sessions}/${id}/script?waitMs=${STOP_MS}`, { method: "GET" });
  } else if ("final" in stop) {
    // A client that does not end by itself is a failure the result shows: the wait ends with
    // the script (and a little more).
    const script = control(`${sessions}/${id}/script?waitMs=${STOP_MS}`, { method: "GET" });
    await Promise.race([running.ended, script.then(() => sleep(FINAL_GRACE_MS))]);
  } else {
    await sleep(Math.max(0, began + stop.ms - Date.now()));
  }
  // A client stuck on a connection the script left unanswered ends once the session does.
  await Promise.race([running.close(), sleep(CLOSE_MS)]);
  recorder.open = false;
  const result = await control(`${sessions}/${id}/result`, {
    method: "POST",
    body: {
      observations: recorder.observations,
      summary: { maxConcurrent: recorder.maxConcurrent },
    },
  });
  return Answered.parse(result);
}
