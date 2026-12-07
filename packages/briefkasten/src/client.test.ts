import { afterEach, describe, expect, it, vi } from "vitest";
import { createBriefkastenClient } from "./client";
import type { BriefkastenEvent } from "./events";
import { encodeSse, encodeWs } from "./protocol";
import { messageInbox, type StreamSocket } from "./stream-client";

function event(id: string): BriefkastenEvent {
  return {
    id,
    tenant: "default",
    project: "app",
    adapter: "github",
    source: "gh",
    target: "o/r",
    event: "push",
    at: "2026-12-01T00:00:00Z",
    body: {},
  };
}

function sse(frames: readonly string[]): Response {
  return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
}

interface Seen {
  readonly url: string;
  readonly headers: Headers;
}

/** A fake gateway: answers each connection with the next answer, remembering what it was asked. */
function gateway(answers: readonly (() => Promise<Response>)[]): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    seen.push({ url: request.url, headers: request.headers });
    const answer =
      answers[seen.length - 1] ?? (() => Promise.resolve(new Response(null, { status: 401 })));
    return answer();
  });
  return seen;
}

async function take(
  stream: AsyncIterable<{ readonly event: BriefkastenEvent }>,
  count: number,
): Promise<string[]> {
  const ids: string[] = [];
  for await (const each of stream) {
    ids.push(each.event.id);
    if (ids.length === count) {
      break;
    }
  }
  return ids;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const deliveryInfo = (id: string) => ({ id, attempt: 1, leaseMs: 30_000 });

describe("createBriefkastenClient", () => {
  it("streams events from /api/v1/stream with the token, filters and project", async () => {
    const seen = gateway([
      () =>
        Promise.resolve(
          sse([
            // A stream that does not filter (a control plane's) still yields only what matches.
            encodeSse({
              kind: "event",
              event: { ...event("e0"), project: "web", adapter: "linear" },
            }),
            encodeSse({ kind: "event", event: event("e1") }),
          ]),
        ),
    ]);
    const client = createBriefkastenClient({ url: "http://gw/", token: "bk_1", project: "app" });
    expect(await take(client.listen("app:*:**", "*:github:**"), 1)).toEqual(["e1"]);
    const url = new URL(seen[0]?.url ?? "");
    expect(url.pathname).toBe("/api/v1/stream");
    expect(url.searchParams.getAll("filter")).toEqual(["app:*:**", "*:github:**"]);
    expect(url.searchParams.get("project")).toBe("app");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer bk_1");
    expect(seen[0]?.headers.get("last-event-id")).toBeNull();
  });

  it("sends a short source:event filter as the full address and matches it the same", async () => {
    const seen = gateway([
      () =>
        Promise.resolve(
          sse([
            encodeSse({ kind: "event", event: { ...event("e0"), event: "issues" } }),
            encodeSse({ kind: "event", event: event("e1") }),
          ]),
        ),
    ]);
    const client = createBriefkastenClient({ url: "http://gw", token: "t" });
    expect(await take(client.listen("gh:push"), 1)).toEqual(["e1"]);
    expect(new URL(seen[0]?.url ?? "").searchParams.getAll("filter")).toEqual(["*:*:gh:**:push"]);
  });

  it("uses the given fetch and pause, and says when each connection opens", async () => {
    const requests: string[] = [];
    const pauses: number[] = [];
    let opens = 0;
    const answers = [
      sse([encodeSse({ kind: "event", event: event("e1") })]),
      sse([encodeSse({ kind: "event", event: event("e2") })]),
    ];
    const client = createBriefkastenClient({
      url: "http://gw",
      token: "t",
      fetch: (request) => {
        requests.push(request.url);
        return Promise.resolve(answers.shift() ?? new Response(null, { status: 401 }));
      },
      sleep: (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
      onOpen: () => {
        opens += 1;
      },
    });
    expect(await take(client.listen(), 2)).toEqual(["e1", "e2"]);
    expect(requests).toEqual(["http://gw/api/v1/stream", "http://gw/api/v1/stream"]);
    // The first backoff, jittered: from half of it to all of it.
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toBeGreaterThanOrEqual(500);
    expect(pauses[0]).toBeLessThanOrEqual(1000);
    expect(opens).toBe(2);
  });

  it("reconnects after a pause and resumes after the last event", async () => {
    const gaps: string[] = [];
    const seen = gateway([
      () => Promise.resolve(sse([encodeSse({ kind: "event", event: event("e1") })])),
      () => Promise.resolve(new Response("busy", { status: 503 })),
      () =>
        Promise.resolve(
          sse([
            encodeSse({ kind: "gap", since: "e1" }),
            encodeSse({ kind: "event", event: event("e2") }),
          ]),
        ),
    ]);
    const client = createBriefkastenClient({
      url: "http://gw",
      token: "t",
      since: "e0",
      reconnectDelayMs: 1,
      onGap: (since) => gaps.push(since),
    });
    expect(await take(client.listen(), 2)).toEqual(["e1", "e2"]);
    expect(seen.map((each) => each.headers.get("last-event-id"))).toEqual(["e0", "e1", "e1"]);
    expect(gaps).toEqual(["e1"]);
  });

  it("skips a gap when nobody listens for it", async () => {
    gateway([
      () =>
        Promise.resolve(
          sse([
            encodeSse({ kind: "gap", since: "x" }),
            encodeSse({ kind: "event", event: event("e1") }),
          ]),
        ),
    ]);
    const client = createBriefkastenClient({ url: "http://gw", token: "t" });
    expect(await take(client.listen(), 1)).toEqual(["e1"]);
  });

  it("throws the refusal on 401 and 403", async () => {
    gateway([() => Promise.resolve(new Response(null, { status: 403 }))]);
    const client = createBriefkastenClient({ url: "http://gw", token: "t" });
    await expect(take(client.listen(), 1)).rejects.toMatchObject({
      name: "BriefkastenError",
      code: "forbidden",
    });
  });

  it("says why a connection failed, and tries again", async () => {
    const errors: unknown[] = [];
    gateway([
      () => Promise.reject(new Error("refused")),
      () => Promise.resolve(sse([encodeSse({ kind: "event", event: event("e1") })])),
    ]);
    const client = createBriefkastenClient({
      url: "http://gw",
      token: "t",
      reconnectDelayMs: 1,
      onError: (error) => errors.push(error),
    });
    expect(await take(client.listen(), 1)).toEqual(["e1"]);
    expect(errors).toEqual([new Error("refused")]);
  });

  it("streams over a WebSocket when asked", async () => {
    const opened: string[] = [];
    const connect = (url: string): Promise<StreamSocket> => {
      opened.push(url);
      return Promise.resolve({
        send: () => undefined,
        close: () => undefined,
        messages: (async function* () {
          yield encodeWs({ kind: "event", event: event("e1") });
        })(),
        closeCode: () => undefined,
      });
    };
    const client = createBriefkastenClient({
      url: "https://gw",
      token: "t",
      transport: "websocket",
      connect,
    });
    expect(await take(client.listen(), 1)).toEqual(["e1"]);
    expect(opened).toEqual(["wss://gw/api/v1/stream"]);
  });

  it("ends quietly when aborted during a connection or after a stream", async () => {
    const during = new AbortController();
    gateway([
      () => {
        during.abort();
        return Promise.reject(new Error("aborted"));
      },
    ]);
    expect(
      await take(
        createBriefkastenClient({ url: "http://gw", token: "t", signal: during.signal }).listen(),
        1,
      ),
    ).toEqual([]);

    const after = new AbortController();
    gateway([
      () => {
        after.abort();
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    ]);
    expect(
      await take(
        createBriefkastenClient({ url: "http://gw", token: "t", signal: after.signal }).listen(),
        1,
      ),
    ).toEqual([]);
  });

  it("does not connect once aborted", async () => {
    const seen = gateway([]);
    const controller = new AbortController();
    controller.abort();
    const client = createBriefkastenClient({
      url: "http://gw",
      token: "t",
      signal: controller.signal,
    });
    expect(await take(client.listen(), 1)).toEqual([]);
    expect(seen).toHaveLength(0);
  });
});

describe("createBriefkastenClient with receipts", () => {
  const hello = {
    instance: "i_1",
    subscriber: "workers",
    mode: "one" as const,
    receipts: { timeoutMs: 30_000, errors: true, retryMs: 1000 },
    prefetch: 2,
  };

  it("hands each delivery with its ack, sends the receipts before it closes, and acks what it filters out", async () => {
    const sent: string[] = [];
    const hellos: unknown[] = [];
    const connect = (): Promise<StreamSocket> =>
      Promise.resolve({
        send: (text) => {
          sent.push(text);
        },
        close: () => undefined,
        messages: (async function* () {
          yield encodeWs({ kind: "hello", hello });
          yield encodeWs({
            kind: "event",
            event: { ...event("e0"), source: "other" },
            delivery: deliveryInfo("dl_0"),
          });
          yield encodeWs({ kind: "revoke", delivery: "dl_x", reason: "expired" });
          yield encodeWs({ kind: "event", event: event("e9"), delivery: deliveryInfo("dl_9") });
          yield encodeWs({ kind: "event", event: event("e9"), delivery: deliveryInfo("dl_9b") });
          yield encodeWs({ kind: "event", event: event("e1"), delivery: deliveryInfo("dl_1") });
        })(),
        closeCode: () => undefined,
      });
    const client = createBriefkastenClient({
      url: "https://gw",
      token: "t",
      transport: "websocket",
      connect,
      receipts: true,
      instance: "i_1",
      prefetch: 2,
      maxRunMs: 60_000,
      redactError: () => ({ message: "scrubbed" }),
      onHello: (each) => hellos.push(each),
    });
    for await (const delivered of client.listen("gh:push")) {
      if (delivered.event.id === "e9") {
        // Handled once; its redelivery is answered done without coming back.
        delivered.ack();
        continue;
      }
      expect(delivered.event.id).toBe("e1");
      expect(delivered.delivery).toEqual(deliveryInfo("dl_1"));
      expect(delivered.signal.aborted).toBe(false);
      delivered.ack();
      break;
    }
    expect(hellos).toEqual([hello]);
    expect(sent.map((text) => JSON.parse(text))).toEqual([
      {
        type: "receipts",
        receipts: [
          { delivery: "dl_0", outcome: "done", durationMs: expect.any(Number) },
          { delivery: "dl_9", outcome: "done", durationMs: expect.any(Number) },
          { delivery: "dl_9b", outcome: "done", durationMs: 0 },
          { delivery: "dl_1", outcome: "done", durationMs: expect.any(Number) },
        ],
      },
    ]);
  });

  it("refuses an instance id the gateway would refuse, before it connects", () => {
    expect(() => createBriefkastenClient({ url: "https://gw", instance: "a b" })).toThrow(
      expect.objectContaining({ code: "bad_request" }),
    );
  });

  it("tells onError when a receipt cannot be sent; it stays owed", async () => {
    const errors: unknown[] = [];
    const client = createBriefkastenClient({
      url: "https://gw",
      token: "t",
      transport: "websocket",
      receipts: true,
      onError: (error) => errors.push(error),
      connect: () =>
        Promise.resolve({
          send: () => {
            throw new Error("refused");
          },
          close: () => undefined,
          messages: (async function* () {
            yield encodeWs({ kind: "event", event: event("e1"), delivery: deliveryInfo("dl_1") });
          })(),
          closeCode: () => undefined,
        }),
    });
    for await (const delivered of client.listen()) {
      delivered.ack();
      break;
    }
    expect(errors).toEqual([new Error("refused")]);
  });

  it("tells a running delivery to stop once the caller closed and the drain time ran out", async () => {
    const stop = new AbortController();
    const connect = (): Promise<StreamSocket> => {
      const waiting = messageInbox();
      waiting.push(encodeWs({ kind: "event", event: event("e1"), delivery: deliveryInfo("dl_1") }));
      return Promise.resolve({
        send: () => undefined,
        close: () => {
          waiting.end();
        },
        messages: waiting.messages,
        closeCode: waiting.closeCode,
      });
    };
    const client = createBriefkastenClient({
      url: "https://gw",
      transport: "websocket",
      connect,
      receipts: true,
      signal: stop.signal,
      drainMs: 1,
      clock: {
        now: () => Date.now(),
        set: (run, ms) => {
          const timer = setTimeout(run, ms);
          return () => clearTimeout(timer);
        },
      },
    });
    for await (const delivered of client.listen()) {
      stop.abort();
      // Closing waits for the running delivery first: its signal aborts only after the drain.
      expect(delivered.signal.aborted).toBe(false);
      await new Promise<void>((resolve) => {
        delivered.signal.addEventListener("abort", () => resolve());
      });
      expect(delivered.signal.aborted).toBe(true);
    }
  });
});
