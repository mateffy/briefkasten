import { addressPattern, matchesFilters, type BriefkastenEvent } from "./events";
import { STREAM_PATH } from "./protocol";
import { streamItems, type SocketConnector, type StreamTransport } from "./stream-client";

export interface BriefkastenClient {
  /**
   * The events that match any filter (all when none), resumed after each reconnect. A filter is a
   * short `source:event` pattern or a full address glob (`addressPattern`).
   */
  listen(...filters: readonly string[]): AsyncIterable<BriefkastenEvent>;
}

export interface ClientOptions {
  readonly url: string;
  /** A subscriber (or manage) token; none for a gateway that streams without one. */
  readonly token?: string | undefined;
  /** Only this project's events. */
  readonly project?: string;
  /** `sse` (default) or `websocket`. */
  readonly transport?: StreamTransport;
  /** Aborting ends the stream (used for graceful worker shutdown). */
  readonly signal?: AbortSignal;
  /** Resume after this event id on the first connection; later reconnects resume after the last. */
  readonly since?: string;
  /** The first pause before a reconnect, in milliseconds, doubled after each failure. Default 1000. */
  readonly reconnectDelayMs?: number;
  /** Events after `since` were missed: the gateway no longer had them. */
  readonly onGap?: (since: string) => void;
  /** A connection failed; the client tries again. */
  readonly onError?: (error: unknown) => void;
  /** Opens a WebSocket; the platform's `WebSocket` by default. */
  readonly connect?: SocketConnector | undefined;
  /** Sends the stream's HTTP requests; the platform's `fetch` by default. */
  readonly fetch?: ((request: Request) => Promise<Response>) | undefined;
  /** Waits between reconnects; resolves early when `signal` aborts. */
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  /**
   * A connection is open: the gateway has the session, so every event from now on reaches it.
   * Called on every (re)connect.
   */
  readonly onOpen?: (() => void) | undefined;
}

/**
 * A client of the gateway's event stream, over SSE or a WebSocket. It reconnects with backoff
 * when the connection drops and resumes after the last event it saw, so nothing still kept is
 * missed; a refused token ends it with a `BriefkastenError` (`unauthorized`).
 */
export function createBriefkastenClient(options: ClientOptions): BriefkastenClient {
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
      const items = streamItems({
        url: url.toString(),
        token: options.token,
        transport: options.transport,
        since: options.since,
        signal: options.signal,
        delayMs: options.reconnectDelayMs,
        onError: options.onError,
        connect: options.connect,
        fetch: options.fetch,
        sleep: options.sleep,
        onOpen: options.onOpen,
      });
      for await (const item of items) {
        if (item.kind === "gap") {
          options.onGap?.(item.since);
        } else if (matchesFilters(filters, item.event)) {
          // The gateway filters too; a target that does not (a control plane's stream) is
          // filtered here, so a filter means the same everywhere.
          yield item.event;
        }
      }
    },
  };
}
