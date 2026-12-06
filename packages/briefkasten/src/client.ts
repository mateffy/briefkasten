import { matchesFilters, type BriefkastenEvent } from "./events";
import { STREAM_PATH } from "./protocol";
import { streamItems, type SocketConnector, type StreamTransport } from "./stream-client";

export interface BriefkastenClient {
  /** The events whose address matches any filter (all when none), resumed after each reconnect. */
  listen(...filters: readonly string[]): AsyncIterable<BriefkastenEvent>;
}

export interface ClientOptions {
  readonly url: string;
  /** A subscriber (or manage) token. */
  readonly token: string;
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
}

/**
 * A client of the gateway's event stream, over SSE or a WebSocket. It reconnects with backoff
 * when the connection drops and resumes after the last event it saw, so nothing still kept is
 * missed; a refused token ends it with a `BriefkastenError` (`unauthorized`).
 */
export function createBriefkastenClient(options: ClientOptions): BriefkastenClient {
  return {
    async *listen(...filters) {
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
