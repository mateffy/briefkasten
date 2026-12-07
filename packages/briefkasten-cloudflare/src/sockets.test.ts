import type { StreamEnd, StreamItem } from "briefkasten";
import type { Gateway, StreamOpening, StreamSession } from "@briefkasten/server";
import { describe, expect, it } from "vitest";
import { FakeSocket, fakeFactory, fakeState } from "./test/fakes";
import { Sockets, bearerOf } from "./sockets";

/** A session whose items the test pushes; it ends when closed. */
class FakeSession implements StreamSession {
  closed = false;
  endedBy: StreamEnd | undefined;
  private readonly queue: StreamItem[] = [];
  private wake: (() => void) | undefined;
  readonly items: AsyncIterable<StreamItem>;

  constructor() {
    const next = async (): Promise<IteratorResult<StreamItem>> => {
      while (!this.closed) {
        const item = this.queue.shift();
        if (item !== undefined) {
          return { done: false, value: item };
        }
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
      return { done: true, value: undefined };
    };
    this.items = { [Symbol.asyncIterator]: () => ({ next }) };
  }

  push(item: StreamItem): void {
    this.queue.push(item);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  /** The gateway ends the session itself, saying why. */
  end(reason: StreamEnd): void {
    this.endedBy = reason;
    this.close();
  }

  ended(): StreamEnd | undefined {
    return this.endedBy;
  }

  /** What the client sent, as the session got it. */
  readonly received: string[] = [];

  receive(text: string): Promise<void> {
    this.received.push(text);
    return Promise.resolve();
  }
}

function event(id: string): StreamItem {
  return {
    kind: "event",
    event: {
      id,
      tenant: "acme",
      project: "acme-shop",
      adapter: "github",
      source: "github",
      target: "t",
      event: "push",
      at: "2026-12-03T14:00:00Z",
      body: {},
    },
  };
}

interface FakeGateway extends Gateway {
  readonly requests: Request[];
  readonly sessions: FakeSession[];
}

function unused(): Promise<never> {
  return Promise.reject(new Error("unused"));
}

function fakeGateway(
  answer: (request: Request) => StreamOpening | undefined = () => undefined,
): FakeGateway {
  const requests: Request[] = [];
  const sessions: FakeSession[] = [];
  return {
    requests,
    sessions,
    fetch: unused,
    publicFetch: unused,
    call: unused,
    hooks: () => [],
    start: unused,
    reload: unused,
    tick: unused,
    prune: unused,
    close: unused,
    openStream: (request) => {
      requests.push(request);
      const given = answer(request);
      if (given !== undefined) {
        return Promise.resolve(given);
      }
      const session = new FakeSession();
      sessions.push(session);
      return Promise.resolve({ kind: "session", session, protocol: "briefkasten.v1" });
    },
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function setup(
  gateway: FakeGateway,
  sockets: FakeSocket[] = [],
): {
  readonly hub: Sockets;
  readonly logs: string[];
  readonly state: ReturnType<typeof fakeState>;
} {
  const state = fakeState(undefined, sockets);
  const logs: string[] = [];
  const hub = new Sockets({
    gateway,
    factory: fakeFactory,
    accept: (socket) => {
      state.acceptWebSocket(socket);
    },
    accepted: () => state.getWebSockets(),
    log: (message) => logs.push(message),
  });
  return { hub, logs, state };
}

describe("bearerOf", () => {
  it("reads the Authorization header, else the bearer subprotocol", () => {
    expect(bearerOf(new Request("https://x", { headers: { authorization: "Bearer abc " } }))).toBe(
      "abc",
    );
    expect(
      bearerOf(
        new Request("https://x", {
          headers: { "sec-websocket-protocol": "briefkasten.v1, bearer.xyz" },
        }),
      ),
    ).toBe("xyz");
    expect(
      bearerOf(new Request("https://x", { headers: { authorization: "Basic abc" } })),
    ).toBeUndefined();
    expect(bearerOf(new Request("https://x"))).toBeUndefined();
  });
});

describe("Sockets", () => {
  it("accepts a socket, sends the session's items and remembers the last event", async () => {
    const gateway = fakeGateway();
    const { hub, state } = setup(gateway);
    const response = await hub.open(
      new Request("https://inbox.example/api/v1/stream?since=e0", {
        headers: { authorization: "Bearer sub-token" },
      }),
    );
    expect(response.headers.get("x-upgraded")).toBe("yes");
    expect(response.headers.get("sec-websocket-protocol")).toBe("briefkasten.v1");
    const [socket] = state.sockets;
    expect(socket?.deserializeAttachment()).toEqual({
      url: "https://inbox.example/api/v1/stream?since=e0",
      token: "sub-token",
      last: "e0",
    });
    gateway.sessions[0]?.push(event("e1"));
    gateway.sessions[0]?.push({ kind: "gap", since: "e0" });
    await tick();
    expect(socket?.messages()).toEqual([
      { type: "event", event: expect.objectContaining({ id: "e1" }) },
      { type: "gap", since: "e0" },
    ]);
    expect(socket?.deserializeAttachment()).toMatchObject({ last: "e1" });
    expect(hub.size()).toBe(1);
  });

  it("takes the resume point from Last-Event-ID, and none at all", async () => {
    const { hub, state } = setup(fakeGateway());
    await hub.open(
      new Request("https://inbox.example/api/v1/stream", {
        headers: { "last-event-id": "e5", "sec-websocket-protocol": "bearer.tok" },
      }),
    );
    await hub.open(new Request("https://inbox.example/api/v1/stream"));
    expect(state.sockets.map((socket) => socket.deserializeAttachment())).toEqual([
      { url: "https://inbox.example/api/v1/stream", token: "tok", last: "e5" },
      { url: "https://inbox.example/api/v1/stream", token: "" },
    ]);
  });

  it("answers a refused stream with the gateway's refusal", async () => {
    const refusal = new Response("{}", { status: 401 });
    const { hub, state } = setup(fakeGateway(() => ({ kind: "refused", response: refusal })));
    expect(await hub.open(new Request("https://inbox.example/api/v1/stream"))).toBe(refusal);
    expect(state.sockets).toEqual([]);
  });

  it("reopens the sessions of the sockets kept while the object slept, after their last event", async () => {
    const kept = new FakeSocket({
      url: "https://inbox.example/api/v1/stream?project=acme-shop",
      token: "sub-token",
      last: "e7",
    });
    const fresh = new FakeSocket({
      url: "https://inbox.example/api/v1/stream",
      token: "sub-token",
    });
    const gateway = fakeGateway();
    const { hub } = setup(gateway, [kept, fresh]);
    await hub.restore();
    expect(
      gateway.requests.map((request) => [
        request.url,
        request.headers.get("authorization"),
        request.headers.get("last-event-id"),
      ]),
    ).toEqual([
      ["https://inbox.example/api/v1/stream?project=acme-shop", "Bearer sub-token", "e7"],
      ["https://inbox.example/api/v1/stream", "Bearer sub-token", null],
    ]);
    gateway.sessions[0]?.push(event("e8"));
    await tick();
    expect(kept.messages()).toEqual([
      { type: "event", event: expect.objectContaining({ id: "e8" }) },
    ]);
  });

  it("closes a kept socket whose session cannot be reopened, saying why", async () => {
    const lost = new FakeSocket("garbage");
    const revoked = new FakeSocket({ url: "https://inbox.example/api/v1/stream", token: "old" });
    const plain = new FakeSocket({ url: "https://inbox.example/api/v1/stream", token: "plain" });
    const coded = JSON.stringify({ error: { code: "unauthorized", message: "no" } });
    const { hub } = setup(
      fakeGateway((request) => {
        const token = request.headers.get("authorization");
        if (token === "Bearer old") {
          return { kind: "refused", response: new Response(coded, { status: 401 }) };
        }
        return { kind: "refused", response: new Response("x".repeat(200), { status: 403 }) };
      }),
      [lost, revoked, plain],
    );
    await hub.restore();
    expect(lost.closedWith).toEqual({ code: 4400, reason: "the socket lost its session" });
    expect(revoked.closedWith).toEqual({ code: 4401, reason: "401 unauthorized" });
    expect(plain.closedWith?.code).toBe(4403);
    expect(new TextEncoder().encode(plain.closedWith?.reason).byteLength).toBeLessThanOrEqual(123);
  });

  it("reads a refusal's error code whether it is a string, an object or no JSON at all", async () => {
    const bodies = [
      JSON.stringify({ error: "tenant_suspended" }),
      JSON.stringify({ error: { message: "m" } }),
      "null",
    ];
    const sockets = bodies.map(
      () => new FakeSocket({ url: "https://inbox.example/api/v1/stream", token: "t" }),
    );
    let index = 0;
    const { hub } = setup(
      fakeGateway(() => ({
        kind: "refused",
        response: new Response(bodies[index++] ?? "", { status: 403 }),
      })),
      sockets,
    );
    await hub.restore();
    expect(sockets.map((socket) => socket.closedWith?.reason)).toEqual([
      "403 tenant_suspended",
      `403 ${JSON.stringify({ error: { message: "m" } })}`,
      "403 null",
    ]);
  });

  it("ends a session when its socket closes", async () => {
    const gateway = fakeGateway();
    const { hub, state } = setup(gateway);
    await hub.open(new Request("https://inbox.example/api/v1/stream"));
    const [first] = state.sockets;
    if (first === undefined) {
      throw new Error("a socket");
    }
    hub.closed(first);
    expect(gateway.sessions[0]?.closed).toBe(true);
    expect(hub.size()).toBe(0);
  });

  it("closes a socket with the code of the reason the gateway ended its session", async () => {
    const gateway = fakeGateway();
    const { hub, state } = setup(gateway);
    await hub.open(new Request("https://inbox.example/api/v1/stream"));
    await hub.open(new Request("https://inbox.example/api/v1/stream"));
    gateway.sessions[0]?.end("suspended");
    gateway.sessions[1]?.end("deleted");
    await tick();
    expect(state.sockets.map((socket) => socket.closedWith)).toEqual([
      { code: 4403, reason: "tenant suspended" },
      { code: 4404, reason: "tenant deleted" },
    ]);
    expect(hub.size()).toBe(0);
  });

  it("closes a socket for the client to reconnect when its session ends without a reason", async () => {
    const gateway = fakeGateway();
    const { hub, state } = setup(gateway);
    await hub.open(new Request("https://inbox.example/api/v1/stream"));
    gateway.sessions[0]?.close();
    await tick();
    expect(state.sockets[0]?.closedWith).toEqual({ code: 1012, reason: "reconnect" });
  });

  it("hands a socket's messages to its session, and keeps the instance its hello named", async () => {
    const gateway = fakeGateway();
    const { hub, state } = setup(gateway);
    await hub.open(new Request("https://inbox.example/api/v1/stream?receipts=1"));
    const [socket] = state.sockets;
    const [session] = gateway.sessions;
    if (socket === undefined || session === undefined) {
      throw new Error("a socket");
    }
    await hub.message(socket, '{"type":"receipts"}');
    await hub.message(new FakeSocket(), "lost");
    expect(session.received).toEqual(['{"type":"receipts"}']);
    session.push({
      kind: "hello",
      hello: { instance: "i_abc", subscriber: "w", mode: "one", receipts: null, prefetch: null },
    });
    await tick();
    await hub.restore();
    expect(new URL(gateway.requests.at(-1)?.url ?? "").searchParams.get("instance")).toBe("i_abc");
  });

  it("ends the session of a socket that fails while an event is on its way", async () => {
    const gateway = fakeGateway();
    const { hub, state, logs } = setup(gateway);
    await hub.open(new Request("https://inbox.example/api/v1/stream"));
    state.sockets[0]?.close(1006, "gone");
    gateway.sessions[0]?.push(event("e1"));
    await tick();
    expect(logs).toEqual(["a stream socket failed: the socket is closed"]);
    expect(gateway.sessions[0]?.closed).toBe(true);
  });

  it("does not remember an event for a socket whose attachment was lost", async () => {
    const gateway = fakeGateway();
    const { hub, state } = setup(gateway);
    await hub.open(new Request("https://inbox.example/api/v1/stream"));
    state.sockets[0]?.serializeAttachment(null);
    gateway.sessions[0]?.push(event("e1"));
    await tick();
    expect(state.sockets[0]?.deserializeAttachment()).toBeNull();
  });
});
