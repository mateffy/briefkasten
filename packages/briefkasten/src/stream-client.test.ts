import { afterEach, describe, expect, it, vi } from "vitest";
import type { BriefkastenEvent } from "./events";
import { encodeSse, encodeWs, type ClientMessage, type StreamItem } from "./protocol";
import { BriefkastenError } from "./errors";
import {
  jittered,
  streamItems,
  webSocketConnector,
  webSocketUrl,
  type StreamOptions,
  type StreamSocket,
  type WebSocketLike,
} from "./stream-client";

function event(id: string): BriefkastenEvent {
  return {
    id,
    tenant: "acme",
    project: "acme-shop",
    adapter: "github",
    source: "gh",
    target: "o/r",
    event: "push",
    at: "2026-12-03T14:00:00Z",
    body: {},
  };
}

function sse(items: readonly StreamItem[]): Response {
  return new Response(items.map(encodeSse).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function take(options: StreamOptions, count: number): Promise<StreamItem[]> {
  const items: StreamItem[] = [];
  if (count === 0) {
    return items;
  }
  for await (const item of streamItems(options)) {
    items.push(item);
    if (items.length === count) {
      break;
    }
  }
  return items;
}

function ids(items: readonly StreamItem[]): string[] {
  return items.map((item) =>
    item.kind === "event" ? item.event.id : item.kind === "gap" ? `gap:${item.since}` : item.kind,
  );
}

/** A fetch that answers each request with the next answer, and remembers the requests. */
function answers(list: readonly (() => Promise<Response>)[]): {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly seen: Request[];
} {
  const seen: Request[] = [];
  return {
    seen,
    fetch: (request) => {
      seen.push(request);
      const answer =
        list[seen.length - 1] ??
        ((): Promise<Response> => Promise.resolve(new Response(null, { status: 401 })));
      return answer();
    },
  };
}

/** A socket that yields the given messages, then closes (with `code`, if given). */
function socket(
  messages: readonly string[],
  sent: string[] = [],
  closes: { count: number } = { count: 0 },
  code?: number,
): StreamSocket {
  return {
    send: (text) => sent.push(text),
    close: () => {
      closes.count += 1;
    },
    messages: (async function* () {
      yield* messages;
    })(),
    closeCode: () => code,
  };
}

function refuse(): Promise<StreamSocket> {
  return Promise.reject(new Error("closed"));
}

const noSleep = (): Promise<void> => Promise.resolve();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const refusal = (): Promise<Response> =>
  Promise.resolve(
    new Response(
      JSON.stringify({ error: { code: "receipts_required", message: "connect with the SDK" } }),
      {
        status: 400,
      },
    ),
  );

describe("streamItems over SSE", () => {
  it("yields events and gaps, and resumes after the last event with Last-Event-ID", async () => {
    const gateway = answers([
      () => Promise.resolve(sse([{ kind: "event", event: event("e1") }])),
      () =>
        Promise.resolve(
          sse([
            { kind: "gap", since: "e1" },
            { kind: "event", event: event("e2") },
          ]),
        ),
    ]);
    let opens = 0;
    const items = await take(
      {
        url: "http://gw/api/v1/stream",
        token: "t",
        since: "e0",
        fetch: gateway.fetch,
        sleep: noSleep,
        onOpen: () => {
          opens += 1;
        },
      },
      3,
    );
    expect(ids(items)).toEqual(["e1", "gap:e1", "e2"]);
    expect(opens).toBe(2);
    expect(gateway.seen.map((request) => request.headers.get("last-event-id"))).toEqual([
      "e0",
      "e1",
    ]);
    expect(gateway.seen[0]?.headers.get("authorization")).toBe("Bearer t");
    expect(gateway.seen[0]?.headers.get("accept")).toBe("text/event-stream");
  });

  it("connects without a token, and backs off after each failure up to the ceiling", async () => {
    const pauses: number[] = [];
    const errors: unknown[] = [];
    const gateway = answers([
      () => Promise.resolve(new Response("busy", { status: 503 })),
      () => Promise.reject(new Error("down")),
      () => Promise.resolve(new Response(null, { status: 200 })),
      () => Promise.resolve(sse([{ kind: "event", event: event("e1") }])),
      () => Promise.resolve(sse([])),
      () => Promise.resolve(sse([{ kind: "event", event: event("e2") }])),
    ]);
    const options: StreamOptions = {
      url: "http://gw/api/v1/stream",
      fetch: gateway.fetch,
      sleep: (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
      delayMs: 10,
      maxDelayMs: 25,
      // The least jitter: each pause is half its backoff.
      random: () => 0,
      onError: (error) => errors.push(error),
    };
    expect(ids(await take(options, 2))).toEqual(["e1", "e2"]);
    expect(gateway.seen[0]?.headers.get("authorization")).toBeNull();
    expect(pauses).toEqual([5, 10, 12.5, 5, 5]);
    expect(errors).toMatchObject([
      { code: "bad_request", status: 503 },
      { message: "down" },
      { code: "bad_request", status: 200 },
    ]);
    expect(errors[0]).toBeInstanceOf(BriefkastenError);
  });

  it("ends with the refusal's BriefkastenError when the token is refused", async () => {
    const forbidden = answers([() => Promise.resolve(new Response(null, { status: 403 }))]);
    await expect(
      take({ url: "http://gw/s", token: "t", fetch: forbidden.fetch }, 1),
    ).rejects.toMatchObject({ name: "BriefkastenError", code: "forbidden" });
    const suspended = answers([
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { code: "tenant_suspended", message: "s" } }), {
            status: 403,
          }),
        ),
    ]);
    await expect(
      take({ url: "http://gw/s", token: "t", fetch: suspended.fetch }, 1),
    ).rejects.toMatchObject({ code: "tenant_suspended", message: "s" });
  });

  it("ends quietly when aborted during a connection or after a stream, and never connects once aborted", async () => {
    const during = new AbortController();
    const errors: unknown[] = [];
    const first = answers([
      () => {
        during.abort();
        return Promise.reject(new Error("aborted"));
      },
    ]);
    expect(
      await take(
        {
          url: "http://gw/s",
          fetch: first.fetch,
          signal: during.signal,
          onError: (error) => errors.push(error),
        },
        1,
      ),
    ).toEqual([]);
    expect(errors).toEqual([]);

    const after = new AbortController();
    const second = answers([
      () => {
        after.abort();
        return Promise.resolve(sse([]));
      },
    ]);
    expect(
      await take({ url: "http://gw/s", fetch: second.fetch, signal: after.signal }, 1),
    ).toEqual([]);

    const seen = answers([]);
    expect(
      await take({ url: "http://gw/s", fetch: seen.fetch, signal: AbortSignal.abort() }, 1),
    ).toEqual([]);
    expect(seen.seen).toHaveLength(0);
  });

  it("uses the platform's fetch and timer by default", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", (request: Request) => {
      calls += 1;
      return Promise.resolve(
        calls === 1
          ? new Response("", { status: 500 })
          : sse([{ kind: "event", event: event(request.method) }]),
      );
    });
    expect(ids(await take({ url: "http://gw/s", delayMs: 1 }, 1))).toEqual(["GET"]);
  });

  it("wakes from a pause when aborted", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const gateway = answers([() => Promise.resolve(new Response("", { status: 500 }))]);
    const running = take(
      { url: "http://gw/s", fetch: gateway.fetch, signal: controller.signal, delayMs: 60_000 },
      1,
    );
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    expect(await running).toEqual([]);
  });
});

describe("streamItems over a WebSocket", () => {
  it("opens the ws URL with the protocol and the token, ignores pong and noise, and resumes with since", async () => {
    const opened: [string, readonly string[]][] = [];
    const sockets = [
      socket([encodeWs({ kind: "event", event: event("e1") }), "pong", "not json"]),
      socket([
        encodeWs({ kind: "gap", since: "e1" }),
        encodeWs({ kind: "event", event: event("e2") }),
      ]),
    ];
    const connect = (url: string, protocols: readonly string[]): Promise<StreamSocket> => {
      opened.push([url, protocols]);
      const next = sockets.shift();
      return next === undefined ? Promise.reject(new Error("no more")) : Promise.resolve(next);
    };
    let opens = 0;
    const items = await take(
      {
        url: "https://gw/t/acme/api/v1/stream?project=p",
        token: "tok",
        transport: "websocket",
        connect,
        sleep: noSleep,
        onOpen: () => {
          opens += 1;
        },
      },
      3,
    );
    expect(ids(items)).toEqual(["e1", "gap:e1", "e2"]);
    expect(opens).toBe(2);
    expect(opened).toEqual([
      ["wss://gw/t/acme/api/v1/stream?project=p", ["briefkasten.v1", "bearer.tok"]],
      ["wss://gw/t/acme/api/v1/stream?project=p&since=e1", ["briefkasten.v1", "bearer.tok"]],
    ]);
  });

  it("ends with a BriefkastenError when the gateway closes for a suspended or deleted tenant, and reconnects after any other close", async () => {
    for (const [code, reason] of [
      [4403, "tenant_suspended"],
      [4404, "not_found"],
    ] as const) {
      const sockets = [
        socket([], [], { count: 0 }, 1006),
        socket([encodeWs({ kind: "event", event: event("e1") })], [], { count: 0 }, code),
      ];
      const items: StreamItem[] = [];
      const reading = (async (): Promise<void> => {
        for await (const item of streamItems({
          url: "http://gw/s",
          transport: "websocket",
          connect: () => Promise.resolve(sockets.shift() ?? socket([])),
          sleep: noSleep,
        })) {
          items.push(item);
        }
      })();
      await expect(reading).rejects.toMatchObject({ name: "BriefkastenError", code: reason });
      expect(ids(items)).toEqual(["e1"]);
      expect(sockets).toEqual([]);
    }
  });

  it("says ping while it waits (quietly once the socket is closing), and closes it when aborted", async () => {
    const controller = new AbortController();
    const sent: string[] = [];
    const closes = { count: 0 };
    let release: (() => void) | undefined;
    const waiting: StreamSocket = {
      send: (text) => {
        sent.push(text);
        if (sent.length > 1) {
          throw new Error("closing");
        }
      },
      close: () => {
        closes.count += 1;
        release?.();
      },
      messages: {
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<string>> => {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return { done: true, value: undefined };
          },
        }),
      },
      closeCode: () => undefined,
    };
    const running = take(
      {
        url: "http://gw/s",
        transport: "websocket",
        connect: () => Promise.resolve(waiting),
        signal: controller.signal,
        pingMs: 1,
      },
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    expect(await running).toEqual([]);
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent)).toEqual(new Set(["ping"]));
    expect(closes.count).toBeGreaterThanOrEqual(1);
  });

  it("connects without a token, and asks over HTTP why a socket did not open", async () => {
    const errors: unknown[] = [];
    const opened: (readonly string[])[] = [];
    let attempt = 0;
    const connect = (_url: string, protocols: readonly string[]): Promise<StreamSocket> => {
      opened.push(protocols);
      attempt += 1;
      return attempt < 4
        ? Promise.reject(new Error(`closed ${attempt}`))
        : Promise.resolve(socket([encodeWs({ kind: "event", event: event("e1") })]));
    };
    const gateway = answers([
      () => Promise.resolve(new Response("down", { status: 502 })),
      () => Promise.resolve(sse([])),
      () => Promise.reject(new Error("unreachable")),
    ]);
    const items = await take(
      {
        url: "http://gw/s",
        transport: "websocket",
        connect,
        fetch: gateway.fetch,
        sleep: noSleep,
        onError: (error) => errors.push(error),
      },
      1,
    );
    expect(ids(items)).toEqual(["e1"]);
    expect(opened[0]).toEqual(["briefkasten.v1"]);
    expect(errors).toMatchObject([
      { code: "bad_request", status: 502 },
      { message: "closed 2" },
      { message: "closed 3" },
    ]);
  });

  it("ends with unauthorized when the probe says the token is refused", async () => {
    const gateway = answers([() => Promise.resolve(new Response(null, { status: 401 }))]);
    await expect(
      take(
        { url: "http://gw/s", transport: "websocket", connect: refuse, fetch: gateway.fetch },
        1,
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("with auto, falls back to SSE for good when the gateway serves HTTP but no socket opens", async () => {
    const errors: unknown[] = [];
    let sockets = 0;
    const gateway = answers([
      () => Promise.resolve(sse([])),
      () => Promise.resolve(sse([{ kind: "event", event: event("e1") }])),
    ]);
    const items = await take(
      {
        url: "http://gw/s",
        transport: "auto",
        connect: () => {
          sockets += 1;
          return refuse();
        },
        fetch: gateway.fetch,
        sleep: noSleep,
        onError: (error) => errors.push(error),
      },
      1,
    );
    expect(ids(items)).toEqual(["e1"]);
    expect(sockets).toBe(1);
    expect(errors).toEqual([]);
    expect(gateway.seen.map((request) => request.headers.get("accept"))).toEqual([
      "text/event-stream",
      "text/event-stream",
    ]);
  });

  it("opens the platform's WebSocket by default", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    FakeWebSocket.made.length = 0;
    const running = take({ url: "http://gw/s", transport: "websocket" }, 1);
    await vi.waitFor(() => {
      expect(FakeWebSocket.made).toHaveLength(1);
    });
    const made = FakeWebSocket.made[0];
    made?.emit("open");
    made?.emit("message", encodeWs({ kind: "event", event: event("e1") }));
    expect(ids(await running)).toEqual(["e1"]);
  });
});

describe("jittered", () => {
  it("pauses from half the backoff to all of it, by the random number", () => {
    expect(jittered(1000, () => 0)).toBe(500);
    expect(jittered(1000, () => 0.5)).toBe(750);
    expect(jittered(1000, () => 0.999)).toBeCloseTo(999.5);
  });
});

describe("webSocketUrl", () => {
  it("turns http into ws and https into wss, resuming after since", () => {
    expect(webSocketUrl("http://gw/s", undefined)).toBe("ws://gw/s");
    expect(webSocketUrl("https://gw/s?a=1", "e1")).toBe("wss://gw/s?a=1&since=e1");
  });
});

interface FakeEvent {
  readonly data: unknown;
  readonly code: number;
}

class FakeWebSocket implements WebSocketLike {
  static readonly made: FakeWebSocket[] = [];
  readonly sent: string[] = [];
  closed = 0;
  readyState = 1;
  private readonly listeners = new Map<string, ((event: FakeEvent) => void)[]>();

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeWebSocket.made.push(this);
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emit(type: string, data?: unknown, code = 1000): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data, code });
    }
  }

  send(text: string): void {
    this.sent.push(text);
  }

  close(): void {
    this.closed += 1;
  }
}

describe("webSocketConnector", () => {
  it("opens a socket, passes text messages until it closes, and forwards send and close", async () => {
    const connect = webSocketConnector(FakeWebSocket);
    FakeWebSocket.made.length = 0;
    const opening = connect("ws://gw/s", ["briefkasten.v1"]);
    const made = FakeWebSocket.made[0];
    if (made === undefined) {
      throw new Error("a socket");
    }
    expect(made.protocols).toEqual(["briefkasten.v1"]);
    made.emit("open");
    const opened = await opening;
    made.emit("message", "one");
    made.emit("message", new Uint8Array(1));
    made.emit("error");
    expect(opened.closeCode()).toBeUndefined();
    setTimeout(() => {
      made.emit("message", "two");
      made.emit("close", undefined, 4403);
    }, 1);
    const messages: string[] = [];
    for await (const message of opened.messages) {
      messages.push(message);
    }
    expect(messages).toEqual(["one", "two"]);
    expect(opened.closeCode()).toBe(4403);
    opened.send("ping");
    opened.close();
    expect(made.sent).toEqual(["ping"]);
    expect(made.closed).toBe(1);
    // Closing (the gateway's close frame came): a send says it went nowhere.
    made.readyState = 2;
    expect(() => opened.send("receipts")).toThrow("the WebSocket to ws://gw/s is closed");
    expect(made.sent).toEqual(["ping"]);
  });

  it("rejects when the socket fails before it opens", async () => {
    const connect = webSocketConnector(FakeWebSocket);
    FakeWebSocket.made.length = 0;
    const opening = connect("ws://gw/s", []);
    FakeWebSocket.made[0]?.emit("error");
    await expect(opening).rejects.toThrow("the WebSocket to ws://gw/s did not open");
  });
});

describe("streamItems with delivery receipts", () => {
  const hello = {
    instance: "i_named",
    subscriber: "workers",
    mode: "one" as const,
    receipts: { timeoutMs: 30_000, errors: true, retryMs: 1000 },
    prefetch: 3,
  };
  const delivery = { id: "dl_1", attempt: 1, leaseMs: 30_000 };

  it("declares the instance, receipts and prefetch, sends upstream on the socket, and keeps the named instance", async () => {
    const sent: string[] = [];
    const urls: string[] = [];
    const senders: unknown[] = [];
    const items = await take(
      {
        url: "http://gw/api/v1/stream",
        transport: "websocket",
        receipts: true,
        prefetch: 3,
        sleep: noSleep,
        connect: (url) => {
          urls.push(url);
          return Promise.resolve(
            socket(
              urls.length === 1
                ? [encodeWs({ kind: "hello", hello })]
                : [encodeWs({ kind: "event", event: event("e1"), delivery })],
              sent,
            ),
          );
        },
        onSender: (send) => {
          senders.push(send);
          void send?.({
            type: "receipts",
            receipts: [{ delivery: "dl_0", outcome: "done", durationMs: 1 }],
          });
        },
      },
      2,
    );
    expect(items.map((item) => item.kind)).toEqual(["hello", "event"]);
    expect(new URL(urls[0] ?? "").search).toBe("?receipts=1&prefetch=3");
    expect(new URL(urls[1] ?? "").searchParams.get("instance")).toBe("i_named");
    expect(sent.filter((text) => text !== "ping").map((text) => JSON.parse(text).type)).toEqual([
      "receipts",
      "receipts",
    ]);
    expect(senders.filter((each) => each === undefined).length).toBe(2);
  });

  it("posts receipts over SSE once the hello names the instance, and at once when it has one", async () => {
    const posted: Request[] = [];
    const gateway = (request: Request): Promise<Response> => {
      if (request.method === "POST") {
        posted.push(request);
        return Promise.resolve(new Response(null, { status: posted.length === 1 ? 204 : 400 }));
      }
      return Promise.resolve(
        sse([
          { kind: "hello", hello },
          { kind: "event", event: event("e1"), delivery },
        ]),
      );
    };
    const sends: ((message: ClientMessage) => Promise<void>)[] = [];
    await take(
      {
        url: "http://gw/t/acme/api/v1/stream?project=x",
        receipts: true,
        fetch: gateway,
        onSender: (send) => {
          if (send !== undefined) {
            sends.push(send);
          }
        },
      },
      2,
    );
    await take(
      {
        url: "http://gw/t/acme/api/v1/stream",
        receipts: true,
        instance: "mine",
        fetch: gateway,
        onSender: (send) => {
          if (send !== undefined) {
            sends.push(send);
          }
        },
      },
      1,
    );
    const receipts: ClientMessage = {
      type: "receipts",
      receipts: [{ delivery: "dl_1", outcome: "done", durationMs: 1 }],
    };
    await sends[0]?.(receipts);
    await expect(sends[1]?.(receipts)).rejects.toThrow(BriefkastenError);
    expect(posted.map((request) => request.url)).toEqual([
      "http://gw/t/acme/api/v1/stream/receipts",
      "http://gw/t/acme/api/v1/stream/receipts",
    ]);
    expect(await posted[0]?.json()).toEqual({ instance: "i_named", messages: [receipts] });
    expect(await posted[1]?.json()).toMatchObject({ instance: "mine" });
  });

  it("ends for good when the gateway wants receipts and the client does not send them", async () => {
    await expect(take({ url: "http://gw/s", fetch: answers([refusal]).fetch }, 1)).rejects.toThrow(
      "connect with the SDK",
    );
    await expect(
      take(
        {
          url: "http://gw/s",
          transport: "websocket",
          connect: refuse,
          fetch: answers([refusal]).fetch,
        },
        1,
      ),
    ).rejects.toThrow("connect with the SDK");
    await expect(
      take(
        {
          url: "http://gw/s",
          transport: "websocket",
          connect: () => Promise.resolve(socket([], [], { count: 0 }, 4400)),
        },
        1,
      ),
    ).rejects.toThrow("the subscriber uses delivery receipts");
  });
});
