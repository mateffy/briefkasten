import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { BriefkastenEvent } from "./events";
import { connect } from "./inbox";
import { decodeClientMessage, encodeWs } from "./protocol";
import type { acmeEvents } from "./test/sdk";
import { messageInbox, type StreamSocket } from "./stream-client";

function event(id: string, name = "order.created"): BriefkastenEvent {
  return {
    id,
    tenant: "default",
    project: "default",
    adapter: "acme",
    source: "shop",
    target: "acme/shop",
    event: name,
    at: "2026-12-04T12:00:00Z",
    body: { action: "created", order: { id: 1, total: 30, customer: "ada" } },
  };
}

/** A socket that sends the given events, then drops (closes without a reason). */
function socket(events: readonly BriefkastenEvent[], code = 1006): StreamSocket {
  return {
    send: () => undefined,
    close: () => undefined,
    messages: (async function* () {
      for (const each of events) {
        yield encodeWs({ kind: "event", event: each });
      }
    })(),
    closeCode: () => code,
  };
}

/** A gateway that hands out sockets in turn and remembers the URLs asked for. */
function gateway(sockets: StreamSocket[]): {
  readonly opened: string[];
  readonly connect: (url: string) => Promise<StreamSocket>;
} {
  const opened: string[] = [];
  return {
    opened,
    connect: (url) => {
      opened.push(url);
      const next = sockets.shift();
      if (next !== undefined) {
        return Promise.resolve(next);
      }
      // No more events: an open socket that waits until the client closes it.
      const waiting = messageInbox();
      return Promise.resolve({
        send: () => undefined,
        close: () => {
          waiting.end();
        },
        messages: waiting.messages,
        closeCode: waiting.closeCode,
      });
    },
  };
}

function until(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const poll = (): void => {
      if (check()) {
        resolve();
      } else {
        setTimeout(poll, 1);
      }
    };
    poll();
  });
}

const deliveryInfo = (id: string) => ({ id, attempt: 1, leaseMs: 30_000 });

describe("connect()", () => {
  it("runs the matching handlers in order, and resumes after the last event once the connection drops", async () => {
    const server = gateway([socket([event("e1"), event("e2", "ping")]), socket([event("e3")])]);
    const handled: string[] = [];
    const stored: string[] = [];
    const inbox = connect<{ shop: typeof acmeEvents }>({
      url: "https://inbox.example/",
      token: "bk_sub_x",
      filters: ["shop:order.*", "default:acme:shop:**"],
      project: "default",
      connect: server.connect,
      reconnectDelayMs: 1,
      onEvent: (each) => {
        stored.push(each.id);
      },
    });
    inbox.on("shop:order.created", (each) => {
      expectTypeOf(each.body.order.customer).toEqualTypeOf<string>();
      handled.push(`order ${each.id}`);
    });
    inbox.on("shop:ping", (each) => {
      expectTypeOf(each.body.zen).toEqualTypeOf<string>();
      handled.push(`ping ${each.id}`);
    });
    await until(() => stored.length === 3);
    await inbox.close();
    expect(handled).toEqual(["order e1", "ping e2", "order e3"]);
    expect(stored).toEqual(["e1", "e2", "e3"]);
    expect(server.opened[0]).toBe(
      "wss://inbox.example/api/v1/stream?filter=*%3A*%3Ashop%3A**%3Aorder.*&filter=default%3Aacme%3Ashop%3A**&project=default",
    );
    expect(new URL(server.opened[1] ?? "").searchParams.get("since")).toBe("e2");
  });

  it("starts after since, says a handler's failure and the refused token to the error handlers, and stops", async () => {
    const server = gateway([socket([event("e5")], 4403)]);
    const errors: unknown[] = [];
    const controller = new AbortController();
    const inbox = connect({
      url: "https://inbox.example",
      token: "bk_sub_x",
      since: "e4",
      transport: "websocket",
      signal: controller.signal,
      connect: server.connect,
    });
    inbox.on("error", (error) => errors.push(error));
    inbox.on("*:order.created", (each, context) => {
      expectTypeOf(each.body).toEqualTypeOf<Readonly<Record<string, unknown>>>();
      context.log("looking");
      throw new Error("handler broke");
    });
    await until(() => errors.length === 3);
    expect(errors).toMatchObject([
      { message: "shop:order.created e5: looking" },
      { message: "handler broke" },
      { name: "BriefkastenError", code: "tenant_suspended" },
    ]);
    expect(new URL(server.opened[0] ?? "").searchParams.get("since")).toBe("e4");
    controller.abort();
    await inbox.close();
  });

  it("refuses to start without a token, and says errors to the console when nobody listens", async () => {
    expect(() => connect({ url: "https://inbox.example", token: undefined })).toThrow(
      "connect() needs a subscriber token",
    );
    const warned: unknown[] = [];
    const original = console.warn;
    console.warn = (line: unknown) => warned.push(line);
    try {
      const inbox = connect({
        url: "https://inbox.example",
        token: "t",
        transport: "websocket",
        connect: gateway([socket([], 4404)]).connect,
      });
      await until(() => warned.length === 1);
      await inbox.close();
    } finally {
      console.warn = original;
    }
    expect(warned).toEqual(["briefkasten: the gateway ended the stream: the tenant was deleted"]);
  });

  it("names its instance by BRIEFKASTEN_INSTANCE, unless it is given one", async () => {
    vi.stubEnv("BRIEFKASTEN_INSTANCE", "worker-1");
    const named = gateway([]);
    const fromEnv = connect({ url: "https://inbox.example", token: "t", connect: named.connect });
    const given = gateway([]);
    const chosen = connect({
      url: "https://inbox.example",
      token: "t",
      instance: "worker-2",
      connect: given.connect,
    });
    await until(() => named.opened.length === 1 && given.opened.length === 1);
    await fromEnv.close();
    await chosen.close();
    expect(new URL(named.opened[0] ?? "").searchParams.get("instance")).toBe("worker-1");
    expect(new URL(given.opened[0] ?? "").searchParams.get("instance")).toBe("worker-2");
  });

  it("says by closed what it ended on: the final refusal, or nothing after close()", async () => {
    const refused = connect({
      url: "https://inbox.example",
      token: "t",
      transport: "websocket",
      connect: gateway([socket([], 4403)]).connect,
    });
    refused.on("error", () => undefined);
    expect(await refused.closed).toMatchObject({ code: "tenant_suspended" });
    const broken: StreamSocket = {
      send: () => undefined,
      close: () => undefined,
      messages: (async function* () {
        yield* [];
        throw new Error("the socket broke");
      })(),
      closeCode: () => undefined,
    };
    const odd = connect({
      url: "https://inbox.example",
      token: "t",
      transport: "websocket",
      connect: gateway([broken]).connect,
    });
    odd.on("error", () => undefined);
    expect(await odd.closed).toMatchObject({ code: "bad_request", message: "the socket broke" });
    const closing = connect({
      url: "https://inbox.example",
      token: "t",
      connect: gateway([]).connect,
    });
    await closing.close();
    expect(await closing.closed).toBeUndefined();
  });

  it("refuses an instance id the gateway would refuse, at once", () => {
    expect(() =>
      connect({ url: "https://inbox.example", token: "t", instance: "not valid!" }),
    ).toThrow(expect.objectContaining({ code: "bad_request" }));
  });

  it("tells the hello and a gap, and says ping as often as asked", async () => {
    const sent: string[] = [];
    const items = messageInbox();
    const hello = {
      instance: "i1",
      subscriber: "w",
      mode: "one" as const,
      receipts: null,
      prefetch: null,
    };
    items.push(encodeWs({ kind: "hello", hello }));
    items.push(encodeWs({ kind: "gap", since: "e1" }));
    const seen: unknown[] = [];
    const inbox = connect({
      url: "https://inbox.example",
      token: "t",
      transport: "websocket",
      pingMs: 5,
      onHello: (each) => seen.push(each.instance),
      onGap: (since) => seen.push(since),
      connect: () =>
        Promise.resolve({
          send: (text) => sent.push(text),
          close: () => items.end(),
          messages: items.messages,
          closeCode: items.closeCode,
        }),
    });
    await until(() => seen.length === 2 && sent.includes("ping"));
    await inbox.close();
    expect(seen).toEqual(["i1", "e1"]);
  });

  it("closes when its signal aborts", async () => {
    const server = gateway([]);
    const controller = new AbortController();
    const inbox = connect({
      url: "https://inbox.example",
      token: "t",
      signal: controller.signal,
      connect: server.connect,
    });
    await until(() => server.opened.length === 1);
    controller.abort();
    await inbox.close();
    expect(server.opened).toHaveLength(1);
  });
});

describe("connect with receipts", () => {
  it("answers done for a handler that returns, failed for one that throws, and by hand once told", async () => {
    const sent: string[] = [];
    const waiting = messageInbox();
    for (const [id, name] of [
      ["e1", "order.created"],
      ["e2", "order.failed"],
      ["e3", "order.manual"],
    ] as const) {
      waiting.push(
        encodeWs({ kind: "event", event: event(id, name), delivery: deliveryInfo(`dl_${id}`) }),
      );
    }
    const inbox = connect({
      url: "https://gw",
      token: "bk_sub_x",
      receipts: true,
      instance: "box",
      prefetch: 2,
      concurrency: 2,
      maxRunMs: 60_000,
      redactError: (error) => ({ message: `redacted: ${String(error)}` }),
      connect: () =>
        Promise.resolve({
          send: (text) => {
            sent.push(text);
          },
          close: () => {
            waiting.end();
          },
          messages: waiting.messages,
          closeCode: waiting.closeCode,
        }),
    });
    const handled: string[] = [];
    const errors: unknown[] = [];
    inbox.on("error", (error) => errors.push(error));
    inbox.on("shop:order.*", (each, context) => {
      handled.push(each.id);
      if (each.event === "order.failed") {
        throw new Error("boom");
      }
      if (each.event === "order.manual") {
        expect(context.delivery?.id).toBe("dl_e3");
        context.nack({ retryIn: 60 });
        context.ack();
      }
    });
    await until(() => handled.length === 3);
    await inbox.close();
    const receipts = sent.flatMap((text) => {
      const message = decodeClientMessage(text);
      return message?.type === "receipts" ? message.receipts : [];
    });
    expect(receipts.map((each) => [each.delivery, each.outcome])).toEqual([
      ["dl_e1", "done"],
      ["dl_e2", "failed"],
      ["dl_e3", "failed"],
    ]);
    expect(errors.length).toBe(1);
  });

  it("on close, waits for a running handler and sends its receipt before it closes", async () => {
    const sent: string[] = [];
    let closedAt = -1;
    const waiting = messageInbox();
    waiting.push(encodeWs({ kind: "event", event: event("e1"), delivery: deliveryInfo("dl_e1") }));
    const inbox = connect({
      url: "https://gw",
      token: "bk_sub_x",
      receipts: true,
      connect: () =>
        Promise.resolve({
          send: (text) => {
            sent.push(text);
          },
          close: () => {
            closedAt = sent.length;
            waiting.end();
          },
          messages: waiting.messages,
          closeCode: waiting.closeCode,
        }),
    });
    let finish: (() => void) | undefined;
    let aborted: boolean | undefined;
    inbox.on("shop:order.created", async (_event, context) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      aborted = context.signal.aborted;
    });
    await until(() => finish !== undefined);
    const closed = inbox.close();
    // The handler still runs: the connection stays open for its receipt.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(closedAt).toBe(-1);
    finish?.();
    await closed;
    expect(aborted).toBe(false);
    const receipts = sent.flatMap((text) => {
      const message = decodeClientMessage(text);
      return message?.type === "receipts" ? message.receipts : [];
    });
    expect(receipts.map((each) => [each.delivery, each.outcome])).toEqual([["dl_e1", "done"]]);
    expect(closedAt).toBe(sent.length);
  });

  it("on close, stops waiting for a handler after drainMs, and tells it to stop", async () => {
    const waiting = messageInbox();
    waiting.push(encodeWs({ kind: "event", event: event("e1"), delivery: deliveryInfo("dl_e1") }));
    let closed = false;
    const inbox = connect({
      url: "https://gw",
      token: "bk_sub_x",
      receipts: true,
      drainMs: 10,
      connect: () =>
        Promise.resolve({
          send: () => undefined,
          close: () => {
            closed = true;
            waiting.end();
          },
          messages: waiting.messages,
          closeCode: waiting.closeCode,
        }),
    });
    let started = false;
    inbox.on("shop:order.created", async (_event, context) => {
      started = true;
      // Runs until it is told to stop.
      await new Promise<void>((resolve) => {
        context.signal.addEventListener("abort", () => resolve());
      });
    });
    await until(() => started);
    await inbox.close();
    expect(closed).toBe(true);
  });
});
