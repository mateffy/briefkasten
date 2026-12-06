import { describe, expect, expectTypeOf, it } from "vitest";
import type { BriefkastenEvent } from "./events";
import { connect } from "./inbox";
import { encodeWs } from "./protocol";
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
