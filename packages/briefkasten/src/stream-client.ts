import {
  RECEIPTS_SUFFIX,
  STREAM_PARAMS,
  WS_BEARER_PREFIX,
  WS_CLOSE,
  WS_CLOSE_REFUSED,
  WS_PING,
  WS_PONG,
  WS_PROTOCOL,
  decodeWs,
  encodeClientMessage,
  readSse,
  type ClientMessage,
  type StreamEnd,
  type StreamItem,
} from "./protocol";
import { BriefkastenError, apiErrorOf, type ErrorCode } from "./errors";

/**
 * The client side of the event stream, over either transport: SSE, or a WebSocket (on
 * Cloudflare a hibernating one, so an idle subscriber costs nothing). It reconnects with
 * exponential backoff, jittered, when the connection drops or is refused, and resumes after the last event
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

/** A WHATWG WebSocket's `readyState` while it is open. */
const WS_OPEN = 1;

/** Opens a WebSocket: resolves once it is open, rejects when it cannot be. */
export type SocketConnector = (url: string, protocols: readonly string[]) => Promise<StreamSocket>;

/** As much of a WHATWG WebSocket (the platform's, a browser's) as the connector uses. */
export interface WebSocketLike {
  /** 1 while open; 2 closing, 3 closed (a send then goes nowhere). */
  readonly readyState: number;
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
            // A closing socket drops what it is given without a word: say so, so a receipt
            // stays owed for the next connection and the error handlers hear of it.
            if (socket.readyState !== WS_OPEN) {
              throw new Error(`briefkasten: the WebSocket to ${url} is closed`);
            }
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
  /** The stream's URL: `<base>/api/v1/stream`, where the base is the instance, or `<instance>/t/<tenant>` on a `multi` one. */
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
  /** A number in [0, 1) for each reconnect's jitter (`jittered`); `Math.random` by default. */
  readonly random?: (() => number) | undefined;
  /** How often a WebSocket says `ping`. */
  readonly pingMs?: number | undefined;
  /** A connection failed or was refused; the stream tries again. */
  readonly onError?: ((error: unknown) => void) | undefined;
  /** A connection is open (the gateway has the session); called on every (re)connect. */
  readonly onOpen?: (() => void) | undefined;
  /**
   * The connection's instance id, stable across its reconnects. Without one, the gateway names
   * one in its hello (to a subscriber in mode `one` or with receipts), kept from then on.
   */
  readonly instance?: string | undefined;
  /** The client sends delivery receipts (`receipts=1`). */
  readonly receipts?: boolean | undefined;
  /** A lower prefetch for this instance than the subscriber's. */
  readonly prefetch?: number | undefined;
  /**
   * How to send upstream on the connection now open (receipts, extends): on a WebSocket, a
   * message; on SSE, a POST to the stream's `/receipts`. Called with nothing when it closes.
   */
  readonly onSender?:
    | ((send: ((message: ClientMessage) => Promise<void>) | undefined) => void)
    | undefined;
}

const DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;

/**
 * A reconnect's pause: a random part of the backoff, from half of it to all of it. After a
 * gateway restart every instance of every subscriber reconnects at once; the jitter spreads them
 * out, and the half kept makes a pause never much shorter than the backoff.
 */
export function jittered(delay: number, random: () => number): number {
  return delay / 2 + (delay / 2) * random();
}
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

/** A refusal that ends the stream for good: a refused token, or receipts not declared. */
function final(status: number, error: BriefkastenError): boolean {
  return refusedToken(status) || error.code === "receipts_required";
}

/** The stream URL with its delivery parameters: the instance, receipts declared, a prefetch. */
export function streamUrl(
  url: string,
  delivery: {
    readonly instance?: string | undefined;
    readonly receipts?: boolean | undefined;
    readonly prefetch?: number | undefined;
  },
): string {
  const target = new URL(url);
  if (delivery.instance !== undefined) {
    target.searchParams.set(STREAM_PARAMS.instance, delivery.instance);
  }
  if (delivery.receipts === true) {
    target.searchParams.set(STREAM_PARAMS.receipts, "1");
  }
  if (delivery.prefetch !== undefined) {
    target.searchParams.set(STREAM_PARAMS.prefetch, String(delivery.prefetch));
  }
  return target.toString();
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
  const random = options.random ?? Math.random;
  const signal = options.signal;
  const aborted = (): boolean => signal?.aborted === true;
  let last = options.since;
  let delay = first;
  let transport: StreamTransport = options.transport ?? "sse";
  let instance = options.instance;
  const url = (): string =>
    streamUrl(options.url, { instance, receipts: options.receipts, prefetch: options.prefetch });
  const authorization =
    options.token === undefined ? {} : { authorization: `Bearer ${options.token}` };

  /** Receipts over SSE: a POST to the stream's `/receipts`, with the instance. */
  const post =
    (named: string) =>
    async (message: ClientMessage): Promise<void> => {
      const target = new URL(options.url);
      target.pathname = `${target.pathname.replace(/\/+$/, "")}${RECEIPTS_SUFFIX}`;
      target.search = "";
      const response = await send(
        new Request(target, {
          method: "POST",
          headers: { "content-type": "application/json", ...authorization },
          body: JSON.stringify({ instance: named, messages: [message] }),
        }),
      );
      await response.body?.cancel();
      if (!response.ok) {
        throw await refusalOf(response);
      }
    };

  const request = (): Request =>
    new Request(url(), {
      headers: {
        accept: "text/event-stream",
        ...authorization,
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
    if (response !== undefined && !response.ok) {
      const refusal = await refusalOf(response);
      if (final(response.status, refusal)) {
        throw refusal;
      }
      options.onError?.(refusal);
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
    if (!response.ok || response.body === null) {
      const refusal = await refusalOf(response);
      if (final(response.status, refusal)) {
        throw refusal;
      }
      options.onError?.(refusal);
      return;
    }
    delay = first;
    options.onOpen?.();
    let posting = false;
    if (instance !== undefined) {
      posting = true;
      options.onSender?.(post(instance));
    }
    try {
      for await (const item of readSse(response.body, signal)) {
        if (item.kind === "hello" && !posting && options.receipts === true) {
          posting = true;
          options.onSender?.(post(item.hello.instance));
        }
        yield item;
      }
    } finally {
      if (posting) {
        options.onSender?.(undefined);
      }
    }
  }

  async function* websocket(): AsyncGenerator<StreamItem> {
    const protocols = [
      WS_PROTOCOL,
      ...(options.token === undefined ? [] : [`${WS_BEARER_PREFIX}${options.token}`]),
    ];
    let socket: StreamSocket;
    try {
      socket = await connect(webSocketUrl(url(), last), protocols);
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
      try {
        socket.send(WS_PING);
      } catch {
        // Closing: the stream ends with the socket.
      }
    }, options.pingMs ?? PING_MS);
    if (options.receipts === true) {
      options.onSender?.((message) => {
        socket.send(encodeClientMessage(message));
        return Promise.resolve();
      });
    }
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
      if (options.receipts === true) {
        options.onSender?.(undefined);
      }
    }
    const code = socket.closeCode();
    if (code === WS_CLOSE_REFUSED) {
      throw new BriefkastenError(
        "receipts_required",
        "the gateway refused the stream: the subscriber uses delivery receipts",
      );
    }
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
      } else if (item.kind === "hello") {
        // The gateway named the instance: the next connections keep it, and their leases.
        instance ??= item.hello.instance;
      }
      yield item;
    }
    if (aborted()) {
      return;
    }
    await sleep(jittered(delay, random), signal);
    delay = Math.min(delay * 2, max);
  }
}
