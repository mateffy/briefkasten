import { addressPattern, matchesFilters, type BriefkastenEvent } from "./events";
import { BriefkastenError } from "./errors";
import { InstanceId, STREAM_PATH, type Hello, type ReceiptError } from "./protocol";
import { Tracker, type Clock, type Delivered } from "./receipts";
import { streamItems, type SocketConnector, type StreamTransport } from "./stream-client";

export interface BriefkastenClient {
  /**
   * The events that match any filter (all when none), resumed after each reconnect. A filter is a
   * short `source:event` pattern or a full address glob (`addressPattern`). Each comes with what
   * settles it: with receipts on, `ack()` (done) or `nack()` (failed) is its receipt; without
   * them they do nothing.
   */
  listen(...filters: readonly string[]): AsyncIterable<Delivered<BriefkastenEvent>>;
}

export interface ClientOptions {
  readonly url: string;
  /** A subscriber (or manage) token; none for a gateway that streams without one. */
  readonly token?: string | undefined;
  /** Only this project's events. */
  readonly project?: string;
  /** `sse` (this client's default), `websocket`, or `auto` (`connect()`'s default: a WebSocket, else SSE). */
  readonly transport?: StreamTransport;
  /** Aborting ends the stream (used for graceful worker shutdown). */
  readonly signal?: AbortSignal;
  /**
   * Resume after this event id on the first connection; later reconnects resume after the last.
   * A subscriber in mode `one` ignores it: the gateway keeps its group's place.
   */
  readonly since?: string;
  /**
   * The first pause before a reconnect, in milliseconds, doubled after each failure. Default 1000.
   * Each pause is jittered: a random time from half of it to all of it.
   */
  readonly reconnectDelayMs?: number;
  /** Events after `since` were missed: the gateway no longer had them. */
  readonly onGap?: (since: string) => void;
  /**
   * A connection failed (the client tries again), or a receipts POST was refused (the receipts
   * stay owed and go on the next connection).
   */
  readonly onError?: (error: unknown) => void;
  /** Opens a WebSocket; the platform's `WebSocket` by default. */
  readonly connect?: SocketConnector | undefined;
  /** Sends the stream's HTTP requests; the platform's `fetch` by default. */
  readonly fetch?: ((request: Request) => Promise<Response>) | undefined;
  /** Waits between reconnects; resolves early when `signal` aborts. */
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  /** A number in [0, 1) for each reconnect's jitter; `Math.random` by default. */
  readonly random?: (() => number) | undefined;
  /**
   * A connection is open: the gateway has the session, so every event from now on reaches it.
   * Called on every (re)connect.
   */
  readonly onOpen?: (() => void) | undefined;
  /** This instance's id, stable across restarts for sticky keys (default: the gateway names one). */
  readonly instance?: string | undefined;
  /** Take part in delivery receipts: every event is answered `done` or `failed`. */
  readonly receipts?: boolean | undefined;
  /** A lower prefetch for this instance than the subscriber's. */
  readonly prefetch?: number | undefined;
  /** The gateway said what it expects (a subscriber in mode `one` or with receipts). */
  readonly onHello?: ((hello: Hello) => void) | undefined;
  /** Scrubs a failure's error before it is sent. */
  readonly redactError?: ((error: unknown) => ReceiptError) | undefined;
  /** A handler that runs longer is failed (default 10 × the timeout). */
  readonly maxRunMs?: number | undefined;
  /** The timers of receipts and heartbeats; the system's by default. */
  readonly clock?: Clock | undefined;
  /**
   * On close, how long the running handlers may still finish, in milliseconds, before they are
   * told to stop and the connection closes. Default 10 000.
   */
  readonly drainMs?: number | undefined;
  /** How often a WebSocket says `ping`, in milliseconds. Default 30 000. */
  readonly pingMs?: number | undefined;
}

/** On close, the running handlers' time to finish (and send their receipts). */
export const DRAIN_MS = 10_000;

/**
 * A client of the gateway's event stream, over SSE or a WebSocket. It reconnects with backoff
 * when the connection drops and resumes after the last event it saw, so nothing still kept is
 * missed; a refused token ends it with a `BriefkastenError` (`unauthorized`).
 */
export function createBriefkastenClient(options: ClientOptions): BriefkastenClient {
  if (options.instance !== undefined && !InstanceId.safeParse(options.instance).success) {
    throw new BriefkastenError(
      "bad_request",
      `instance ${JSON.stringify(options.instance)}: 1–64 of A-Z a-z 0-9 . _ -`,
    );
  }
  return {
    async *listen(...given) {
      // Sent as full addresses, so every gateway reads them alike.
      const filters = given.map(addressPattern);
      const url = new URL(`${options.url.replace(/\/+$/, "")}${STREAM_PATH}`);
      for (const filter of filters) {
        url.searchParams.append("filter", filter);
      }
      if (options.project !== undefined) {
        url.searchParams.set("project", options.project);
      }
      const tracker = new Tracker({
        ...(options.clock === undefined ? {} : { clock: options.clock }),
        ...(options.redactError === undefined ? {} : { redactError: options.redactError }),
        ...(options.maxRunMs === undefined ? {} : { maxRunMs: options.maxRunMs }),
        ...(options.onError === undefined ? {} : { onError: options.onError }),
      });
      // Closing takes no more events (`stopping`), lets the running handlers finish, at most
      // `drainMs`, then tells the rest to stop (`closing`), sends what is owed, and only then
      // closes the connection (`stream`): a handler's receipt is not lost to the close.
      const stopping = new AbortController();
      const closing = new AbortController();
      const stream = new AbortController();
      let closed: Promise<void> | undefined;
      const close = (reason: unknown): Promise<void> => {
        closed ??= (async (): Promise<void> => {
          stopping.abort(reason);
          await tracker.drained(options.drainMs ?? DRAIN_MS);
          closing.abort(reason);
          await tracker.outbox.flush();
          stream.abort(reason);
        })();
        return closed;
      };
      if (options.signal?.aborted === true) {
        stopping.abort(options.signal.reason);
        stream.abort(options.signal.reason);
      }
      options.signal?.addEventListener("abort", () => {
        void close(options.signal?.reason);
      });
      const items = streamItems({
        url: url.toString(),
        token: options.token,
        transport: options.transport,
        since: options.since,
        signal: stream.signal,
        delayMs: options.reconnectDelayMs,
        onError: options.onError,
        connect: options.connect,
        fetch: options.fetch,
        sleep: options.sleep,
        random: options.random,
        pingMs: options.pingMs,
        onOpen: options.onOpen,
        instance: options.instance,
        receipts: options.receipts,
        prefetch: options.prefetch,
        onSender: (send) => {
          if (send === undefined) {
            tracker.outbox.detach();
          } else {
            void tracker.outbox.attach(send);
          }
        },
      });
      // Read by hand, so what is owed is sent before the connection closes.
      const iterator = items[Symbol.asyncIterator]();
      try {
        for (;;) {
          const next = await iterator.next();
          // Closing: what is owed is still sent, but nothing more is handed on.
          if (next.done === true || stopping.signal.aborted) {
            return;
          }
          const item = next.value;
          if (item.kind === "gap") {
            options.onGap?.(item.since);
          } else if (item.kind === "hello") {
            tracker.greet(item.hello);
            options.onHello?.(item.hello);
          } else if (item.kind === "revoke") {
            tracker.revoke(item.delivery);
          } else {
            const delivered = tracker.track(item.event, item.delivery, closing.signal);
            // The gateway filters too; a target that does not (a control plane's stream) is
            // filtered here, so a filter means the same everywhere. What is not for this client
            // is done with.
            if (delivered !== undefined && !matchesFilters(filters, item.event)) {
              delivered.ack();
            } else if (delivered !== undefined) {
              yield delivered;
            }
          }
        }
      } finally {
        await close(undefined);
        tracker.close();
        await iterator.return?.(undefined);
      }
    },
  };
}
