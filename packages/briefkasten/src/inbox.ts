import { createBriefkastenClient } from "./client";
import { BriefkastenError } from "./errors";
import { messageOf } from "./messages";
import type { BriefkastenEvent } from "./events";
import { Handlers, type AnyHandler, type Handler, type HandlerContext } from "./handlers";
import {
  addressPattern,
  type BodyOf,
  type NoTables,
  type Pattern,
  type SourceTables,
} from "./patterns";
import type { SocketConnector, StreamTransport } from "./stream-client";

/**
 * A client of a gateway (briefkasten cloud or self-hosted): the app connects out over a
 * WebSocket (SSE when no WebSocket opens), receives the events it subscribed to, and runs the
 * handlers whose pattern matches, one event at a time, in order. After any drop it reconnects
 * and resumes after the last event it handled.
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
  /** Start after this event id. Default: from now on, then where the last connection stopped. */
  readonly since?: string;
  /** Called after every handled event, e.g. to store its id. */
  readonly onEvent?: (event: BriefkastenEvent) => void | Promise<void>;
  /** Closes the connection when aborted. */
  readonly signal?: AbortSignal;
  /** `auto` (default: a WebSocket, else SSE), `websocket` or `sse`. */
  readonly transport?: StreamTransport;
  /** Opens a WebSocket; the platform's by default. */
  readonly connect?: SocketConnector;
  /** The first pause before a reconnect, in milliseconds, doubled after each failure. */
  readonly reconnectDelayMs?: number;
}

export interface Inbox<Tables extends SourceTables> {
  /** Connection and handler errors. */
  on(pattern: "error", handler: (error: unknown) => void): void;
  /** Runs `handler` for every event that matches the pattern (or any of several). */
  on<const P extends Pattern<Tables> | readonly Pattern<Tables>[]>(
    pattern: P,
    handler: Handler<BodyOf<Tables, P>>,
  ): void;
  /** Closes the connection; waits for the running handler. */
  close(): Promise<void>;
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
  const context = (event: BriefkastenEvent): HandlerContext => ({
    log: (message) => {
      report(new Error(`${event.source}:${event.event} ${event.id}: ${message}`));
    },
    signal: closing.signal,
    actions: {},
  });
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
  });

  const running = (async (): Promise<void> => {
    // Handlers are registered right after `connect()` returns: the first event waits for them.
    await Promise.resolve();
    try {
      for await (const event of client.listen(...(options.filters ?? []).map(addressPattern))) {
        await handlers.run(event, {
          context: context(event),
          retry: NO_RETRY,
          failed: report,
        });
        await options.onEvent?.(event);
      }
    } catch (error) {
      // A refused token ends the connection; it is said once, to the error handlers.
      report(error);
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
  };
}
