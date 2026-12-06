import {
  WS_BEARER_PREFIX,
  WS_CLOSE,
  WS_PING,
  WS_PONG,
  WS_PROTOCOL,
  decodeWs,
  readSse,
  type StreamEnd,
  type StreamItem,
} from "./protocol";
import { BriefkastenError, apiErrorOf, type ErrorCode } from "./errors";

/**
 * The client side of the event stream, over either transport: SSE, or a WebSocket (on
 * Cloudflare a hibernating one, so an idle subscriber costs nothing). It reconnects with
 * exponential backoff when the connection drops or is refused, and resumes after the last event
 * it delivered (`Last-Event-ID` on SSE, `?since=` on a WebSocket), so nothing still kept is
 * missed. A refused token (401, 403) ends it with a {@link BriefkastenError} (`unauthorized`,
 * `forbidden`, `tenant_suspended`); so does a WebSocket the gateway closes because its tenant was
 * suspended or deleted (4403 `tenant_suspended`, 4404 `not_found`). Every other failure is
 * reported to `onError` (a refusal as a `BriefkastenError` with its status) and retried.
 */

/**
 * `sse`, `websocket`, or `auto`: a WebSocket, falling back to SSE for good when the gateway
 * serves the stream over HTTP but no WebSocket opens (a proxy that does not pass upgrades).
 */
export type StreamTransport = "sse" | "websocket" | "auto";
export const STREAM_TRANSPORTS: readonly StreamTransport[] = ["sse", "websocket", "auto"];

/** Why a closing WebSocket's code ended the stream for good (4403, 4404), as an error. */
const ENDED: Readonly<Record<StreamEnd, ErrorCode>> = {
  suspended: "tenant_suspended",
  deleted: "not_found",
};

/** The error a refused stream answer names: its body's code, else its status's. */
async function refusalOf(response: Response): Promise<BriefkastenError> {
  const body: unknown = await response.json().catch(() => undefined);
  return apiErrorOf(response.status, body);
}

/** One open WebSocket, as the stream reads it. */
export interface StreamSocket {
  send(text: string): void;
  close(): void;
  /** Each text message, until the socket closes. */
  readonly messages: AsyncIterable<string>;
  /** The close code the other side sent, once the socket closed; undefined while open or unknown. */
  closeCode(): number | undefined;
}

/** Opens a WebSocket: resolves once it is open, rejects when it cannot be. */
export type SocketConnector = (url: string, protocols: readonly string[]) => Promise<StreamSocket>;

/** As much of a WHATWG WebSocket (the platform's, a browser's) as the connector uses. */
export interface WebSocketLike {
  send(text: string): void;
  close(): void;
  addEventListener(type: "open" | "error", listener: () => void): void;
  addEventListener(type: "close", listener: (event: { readonly code: number }) => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
}

export type WebSocketClass = new (url: string, protocols: string[]) => WebSocketLike;

/** Messages a socket pushes, read as an async iterable until it closes: for a connector. */
export function messageInbox(): {
  readonly push: (message: string) => void;
  /** The socket closed, with the code the other side sent if it is known. */
  readonly end: (code?: number) => void;
  readonly messages: AsyncIterable<string>;
  readonly closeCode: () => number | undefined;
} {
  const queue: string[] = [];
  let ended = false;
  let code: number | undefined;
  let wake: (() => void) | undefined;
  const next = async (): Promise<IteratorResult<string>> => {
    for (;;) {
      const message = queue.shift();
      if (message !== undefined) {
        return { done: false, value: message };
      }
      if (ended) {
        return { done: true, value: undefined };
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  return {
    push: (message) => {
      queue.push(message);
      wake?.();
    },
    end: (closedWith) => {
      code ??= closedWith;
      ended = true;
      wake?.();
    },
    messages: { [Symbol.asyncIterator]: () => ({ next }) },
    closeCode: () => code,
  };
}

/** The connector over a WHATWG WebSocket class: the platform's own by default. */
export function webSocketConnector(Socket: WebSocketClass = globalThis.WebSocket): SocketConnector {
  return (url, protocols) =>
    new Promise((resolve, reject) => {
      const socket = new Socket(url, [...protocols]);
      const received = messageInbox();
      let open = false;
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          received.push(event.data);
        }
      });
      socket.addEventListener("close", (event) => {
        received.end(event.code);
      });
      socket.addEventListener("error", () => {
        if (!open) {
          reject(new Error(`briefkasten: the WebSocket to ${url} did not open`));
        }
      });
      socket.addEventListener("open", () => {
        open = true;
        resolve({
          send: (text) => {
            socket.send(text);
          },
          close: () => {
            socket.close();
            received.end();
          },
          messages: received.messages,
          closeCode: received.closeCode,
        });
      });
    });
}

export interface StreamOptions {
  /** The stream's URL: `<instance>/api/v1/stream`, or `<instance>/t/<tenant>/stream`. */
  readonly url: string;
  readonly token?: string | undefined;
  /** Default `sse`. */
  readonly transport?: StreamTransport | undefined;
  /** Resume after this event id on the first connection; later ones resume after the last. */
  readonly since?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetch?: ((request: Request) => Promise<Response>) | undefined;
  readonly connect?: SocketConnector | undefined;
  /** Waits between reconnects; resolves early when `signal` aborts. */
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  /** The first pause before a reconnect, doubled after each failure up to `maxDelayMs`. */
  readonly delayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  /** How often a WebSocket says `ping`. */
  readonly pingMs?: number | undefined;
  /** A connection failed or was refused; the stream tries again. */
  readonly onError?: ((error: unknown) => void) | undefined;
  /** A connection is open (the gateway has the session); called on every (re)connect. */
  readonly onOpen?: (() => void) | undefined;
}

const DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
const PING_MS = 30_000;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const STREAM_ENDS: readonly StreamEnd[] = ["suspended", "deleted"];

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done);
  });
}

function refusedToken(status: number): boolean {
  return status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN;
}

/** The WebSocket URL of a stream URL, resuming after `since`. */
export function webSocketUrl(url: string, since: string | undefined): string {
  const target = new URL(url);
  target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
  if (since !== undefined) {
    target.searchParams.set("since", since);
  }
  return target.toString();
}

/**
 * The stream's items (events and gaps), connection after connection, until `signal` aborts.
 *
 * @yields Each item in order, resumed after the last event across reconnects.
 */
export async function* streamItems(options: StreamOptions): AsyncGenerator<StreamItem> {
  const send = options.fetch ?? ((request: Request): Promise<Response> => fetch(request));
  const connect = options.connect ?? webSocketConnector();
  const sleep = options.sleep ?? defaultSleep;
  const first = options.delayMs ?? DELAY_MS;
  const max = options.maxDelayMs ?? MAX_DELAY_MS;
  const signal = options.signal;
  const aborted = (): boolean => signal?.aborted === true;
  let last = options.since;
  let delay = first;
  let transport: StreamTransport = options.transport ?? "sse";

  const request = (): Request =>
    new Request(options.url, {
      headers: {
        accept: "text/event-stream",
        ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
        ...(last === undefined ? {} : { "last-event-id": last }),
      },
      ...(signal === undefined ? {} : { signal }),
    });

  /**
   * Asks over HTTP why a WebSocket did not open: only a refused token ends the stream. With
   * `auto`, a gateway that serves the stream over HTTP is read over SSE from then on.
   */
  const probe = async (failure: unknown): Promise<void> => {
    const response = await send(request()).catch(() => undefined);
    if (response !== undefined && refusedToken(response.status)) {
      throw await refusalOf(response);
    }
    if (response !== undefined && !response.ok) {
      options.onError?.(await refusalOf(response));
      return;
    }
    await response?.body?.cancel();
    if (response !== undefined && options.transport === "auto") {
      transport = "sse";
      return;
    }
    options.onError?.(failure);
  };

  async function* sse(): AsyncGenerator<StreamItem> {
    let response: Response;
    try {
      response = await send(request());
    } catch (error) {
      if (!aborted()) {
        options.onError?.(error);
      }
      return;
    }
    if (refusedToken(response.status)) {
      throw await refusalOf(response);
    }
    if (!response.ok || response.body === null) {
      options.onError?.(await refusalOf(response));
      return;
    }
    delay = first;
    options.onOpen?.();
    yield* readSse(response.body, signal);
  }

  async function* websocket(): AsyncGenerator<StreamItem> {
    const protocols = [
      WS_PROTOCOL,
      ...(options.token === undefined ? [] : [`${WS_BEARER_PREFIX}${options.token}`]),
    ];
    let socket: StreamSocket;
    try {
      socket = await connect(webSocketUrl(options.url, last), protocols);
    } catch (error) {
      await probe(error);
      return;
    }
    delay = first;
    options.onOpen?.();
    const stop = (): void => {
      socket.close();
    };
    signal?.addEventListener("abort", stop);
    const ping = setInterval(() => {
      socket.send(WS_PING);
    }, options.pingMs ?? PING_MS);
    try {
      for await (const message of socket.messages) {
        const item = message === WS_PONG ? undefined : decodeWs(message);
        if (item !== undefined) {
          yield item;
        }
      }
    } finally {
      clearInterval(ping);
      signal?.removeEventListener("abort", stop);
      socket.close();
    }
    const code = socket.closeCode();
    const ended = STREAM_ENDS.find((reason) => WS_CLOSE[reason] === code);
    if (ended !== undefined) {
      throw new BriefkastenError(
        ENDED[ended],
        `the gateway ended the stream: the tenant was ${ended}`,
      );
    }
  }

  while (!aborted()) {
    const connection = transport === "sse" ? sse() : websocket();
    for await (const item of connection) {
      if (item.kind === "event") {
        last = item.event.id;
      }
      yield item;
    }
    if (aborted()) {
      return;
    }
    await sleep(delay, signal);
    delay = Math.min(delay * 2, max);
  }
}
