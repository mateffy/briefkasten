import { afterEach, describe, expect, it, vi } from "vitest";
import { createBriefkastenClient } from "./client";
import type { BriefkastenEvent } from "./events";
import { encodeSse, encodeWs } from "./protocol";
import type { StreamSocket } from "./stream-client";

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

async function take(stream: AsyncIterable<BriefkastenEvent>, count: number): Promise<string[]> {
  const ids: string[] = [];
  for await (const each of stream) {
    ids.push(each.id);
    if (ids.length === count) {
      break;
    }
  }
  return ids;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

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
    expect(pauses).toEqual([1000]);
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
