import { createBriefkastenClient } from "./client";
import { BriefkastenError } from "./errors";
import { instanceId } from "./instance";
import { messageOf } from "./messages";
import type { BriefkastenEvent } from "./events";
import { Handlers, type AnyHandler, type Handler, type HandlerContext } from "./handlers";
import type { Hello, ReceiptError } from "./protocol";
import { concurrencyOf, eachAtOnce, settleBy, type Delivered } from "./receipts";
import type { BodyOf, NoTables, Pattern, SourceTables } from "./patterns";
import type { SocketConnector, StreamTransport } from "./stream-client";

/**
 * A client of a gateway (briefkasten cloud or self-hosted): the app connects out over a
 * WebSocket (SSE when no WebSocket opens), receives the events it subscribed to, and runs the
 * handlers whose pattern matches: one event at a time, in order, without receipts; with
 * `receipts`, up to `concurrency` at once, each answered `done` or `failed` by how its handlers
 * ended. After any drop it reconnects; a subscriber in mode `all` resumes after the last event it
 * handled, one in mode `one` where the gateway keeps its group's place.
 *
 *   const inbox = connect({ url: "https://briefkasten.example", token: process.env.BRIEFKASTEN_TOKEN });
 *   inbox.on("github:pull_request.opened", async (event) => { … });
 *
 * The bodies are typed when the client names its sources' event tables:
 * `connect<{ github: GithubEvents }>(…)`.
 */

export interface ConnectOptions {
  /** The gateway, e.g. `https://briefkasten.example`. */
  readonly url: string;
  /** A subscriber token (`bk_sub_…`); unset (an environment variable nobody set) is refused. */
  readonly token: string | undefined;
  /** Only these patterns' events travel over the wire. */
  readonly filters?: readonly string[];
  /** Only this project's events (default: every project the token reads). */
  readonly project?: string;
  /**
   * Start after this event id (mode `all`; mode `one` keeps its group's place). Default: from now
   * on, then where the last connection stopped.
   */
  readonly since?: string;
  /** Called after every handled event, e.g. to store its id. */
  readonly onEvent?: (event: BriefkastenEvent) => void | Promise<void>;
  /** Closes the connection when aborted. */
  readonly signal?: AbortSignal;
  /** `auto` (default: a WebSocket, else SSE), `websocket` or `sse`. */
  readonly transport?: StreamTransport;
  /** Opens a WebSocket; the platform's by default. */
  readonly connect?: SocketConnector;
  /**
   * The first pause before a reconnect, in milliseconds, doubled after each failure; each pause
   * is jittered, a random time from half of it to all of it.
   */
  readonly reconnectDelayMs?: number;
  /**
   * Take part in delivery receipts: a handler that returns answers `done`, one that throws
   * `failed`, and the gateway retries by the subscriber's policy. Needed for a subscriber with
   * receipts.
   */
  readonly receipts?: boolean;
  /**
   * This instance's id: stable across restarts keeps sticky keys on it (default
   * `BRIEFKASTEN_INSTANCE` where there is a `process`, else the gateway names one per connection).
   */
  readonly instance?: string;
  /** A lower prefetch for this instance than the subscriber's. */
  readonly prefetch?: number;
  /** With receipts, how many events run at once (default: the prefetch, else 10). */
  readonly concurrency?: number;
  /** With receipts, a handler that runs longer is failed (default 10 × the timeout). */
  readonly maxRunMs?: number;
  /** Scrubs a failure's error before it is sent. */
  readonly redactError?: (error: unknown) => ReceiptError;
  /**
   * On `close()`, how long the running handlers may still finish, in milliseconds, before they
   * are told to stop and the connection closes (default 10 000).
   */
  readonly drainMs?: number;
  /** How often a WebSocket says `ping`, in milliseconds (default 30 000). */
  readonly pingMs?: number;
  /** The gateway said what it expects (a subscriber in mode `one` or with receipts). */
  readonly onHello?: (hello: Hello) => void;
  /** Events after `since` were missed: the gateway no longer had them. */
  readonly onGap?: (since: string) => void;
}

export interface Inbox<Tables extends SourceTables> {
  /** Connection and handler errors. */
  on(pattern: "error", handler: (error: unknown) => void): void;
  /** Runs `handler` for every event that matches the pattern (or any of several). */
  on<const P extends Pattern<Tables> | readonly Pattern<Tables>[]>(
    pattern: P,
    handler: Handler<BodyOf<Tables, P>>,
  ): void;
  /**
   * Takes no more events, waits for the running handlers (at most `drainMs`, 10 s by default),
   * sends their receipts, then closes the connection.
   */
  close(): Promise<void>;
  /**
   * Resolves once the inbox ended: with the error it ended on when the gateway refused it for good
   * (`unauthorized`, `forbidden`, `tenant_suspended`, `not_found`, `receipts_required`; the error
   * handlers get it too), or with nothing after `close()`. It never rejects.
   */
  readonly closed: Promise<BriefkastenError | undefined>;
}

const NO_RETRY = { attempts: 1, backoffMs: 0 };

/** An error handler as the client keeps it; a method, so either kind of `on` handler fits. */
interface ErrorHandler {
  handle(error: unknown, context?: HandlerContext): void;
}

/** Connects to a gateway at once, and keeps the connection open until closed. */
export function connect<Tables extends SourceTables = NoTables>(
  options: ConnectOptions,
): Inbox<Tables> {
  const token = options.token;
  if (token === undefined || token === "") {
    throw new BriefkastenError(
      "unauthorized",
      "connect() needs a subscriber token (bk_sub_…): is its environment variable set?",
    );
  }
  const handlers = new Handlers();
  const errors: ErrorHandler[] = [];
  const closing = new AbortController();
  options.signal?.addEventListener("abort", () => {
    closing.abort();
  });
  /** An error goes to the error handlers; with none, to the console, so nothing fails unseen. */
  const report = (error: unknown): void => {
    if (errors.length === 0) {
      console.warn(`briefkasten: ${messageOf(error)}`);
    }
    for (const each of errors) {
      each.handle(error);
    }
  };
  const context = (delivered: Delivered<BriefkastenEvent>): HandlerContext => ({
    log: (message) => {
      const { event } = delivered;
      report(new Error(`${event.source}:${event.event} ${event.id}: ${message}`));
    },
    signal: delivered.signal,
    actions: {},
    delivery: delivered.delivery,
    ack: () => {
      delivered.ack();
    },
    nack: (nack) => {
      delivered.nack(nack);
    },
  });
  const receipts = options.receipts === true;
  const instance = instanceId(options.instance);
  const client = createBriefkastenClient({
    url: options.url,
    token,
    transport: options.transport ?? "auto",
    signal: closing.signal,
    onError: report,
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.since === undefined ? {} : { since: options.since }),
    connect: options.connect,
    ...(options.reconnectDelayMs === undefined
      ? {}
      : { reconnectDelayMs: options.reconnectDelayMs }),
    receipts,
    ...(instance === undefined ? {} : { instance }),
    ...(options.prefetch === undefined ? {} : { prefetch: options.prefetch }),
    ...(options.maxRunMs === undefined ? {} : { maxRunMs: options.maxRunMs }),
    ...(options.redactError === undefined ? {} : { redactError: options.redactError }),
    ...(options.drainMs === undefined ? {} : { drainMs: options.drainMs }),
    ...(options.pingMs === undefined ? {} : { pingMs: options.pingMs }),
    ...(options.onHello === undefined ? {} : { onHello: options.onHello }),
    ...(options.onGap === undefined ? {} : { onGap: options.onGap }),
  });

  /** One event through the handlers; with receipts, its outcome is its receipt. */
  const handle = async (delivered: Delivered<BriefkastenEvent>): Promise<void> => {
    let failure: unknown;
    await handlers.run(delivered.event, {
      context: context(delivered),
      retry: NO_RETRY,
      failed: (error) => {
        failure ??= error;
        report(error);
      },
    });
    settleBy(delivered, failure);
    await options.onEvent?.(delivered.event);
  };

  const running = (async (): Promise<BriefkastenError | undefined> => {
    // Handlers are registered right after `connect()` returns: the first event waits for them.
    await Promise.resolve();
    try {
      await eachAtOnce(
        client.listen(...(options.filters ?? [])),
        concurrencyOf({ receipts, concurrency: options.concurrency, prefetch: options.prefetch }),
        (delivered) => handle(delivered).catch(report),
      );
      return undefined;
    } catch (error) {
      // A refusal for good ends the inbox: said once to the error handlers, and by `closed`.
      report(error);
      return error instanceof BriefkastenError
        ? error
        : new BriefkastenError("bad_request", messageOf(error));
    }
  })();

  function on(pattern: "error", handler: (error: unknown) => void): void;
  function on(pattern: string | readonly string[], handler: AnyHandler["handle"]): void;
  function on(
    pattern: string | readonly string[],
    handler: ((error: unknown) => void) | AnyHandler["handle"],
  ): void {
    if (pattern === "error") {
      errors.push({ handle: handler });
      return;
    }
    handlers.add(pattern, { handle: handler });
  }

  return {
    on,
    close: async () => {
      closing.abort();
      await running;
    },
    closed: running,
  };
}
