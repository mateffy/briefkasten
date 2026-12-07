import { createHash, randomBytes } from "node:crypto";
import { connect as tcp } from "node:net";
import {
  messageInbox,
  webSocketConnector,
  type SocketConnector,
  type StreamSocket,
} from "briefkasten";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startGateway, type RunningGateway } from "./gateway";
import { runScenario, type Tamper } from "./harness";
import type { Transport } from "./scenario";

/**
 * The suite catches what it claims to: the TypeScript client, broken on purpose in one way at a
 * time, fails a scenario of each area. Each break wraps the client's WebSocket or its fetch.
 */

let gateway: RunningGateway;

beforeAll(async () => {
  gateway = await startGateway();
});

afterAll(async () => {
  await gateway.close();
});

interface Break {
  /** Rewrites the URL the client opens. */
  readonly url?: (url: URL) => void;
  /** What goes on the wire for each message the client sends. */
  readonly send?: (text: string) => readonly string[];
  /** Whether the client gets a message the gateway sent. */
  readonly receive?: (text: string) => boolean;
}

/** The platform's WebSocket, broken as `how` says. */
function broken(how: Break): SocketConnector {
  const base = webSocketConnector();
  return async (url, protocols) => {
    const target = new URL(url);
    how.url?.(target);
    const socket = await base(target.toString(), protocols);
    const received = messageInbox();
    void (async () => {
      for await (const text of socket.messages) {
        if (how.receive?.(text) ?? true) {
          received.push(text);
        }
      }
      received.end(socket.closeCode());
    })();
    return {
      send: (text) => {
        for (const each of how.send?.(text) ?? [text]) {
          socket.send(each);
        }
      },
      close: () => socket.close(),
      messages: received.messages,
      closeCode: received.closeCode,
    };
  };
}

/** Receipts one per message: no batching. */
function unbatched(text: string): readonly string[] {
  const message: unknown = JSON.parse(text);
  if (typeof message !== "object" || message === null || !("receipts" in message)) {
    return [text];
  }
  const receipts: unknown = message.receipts;
  return Array.isArray(receipts)
    ? receipts.map((each: unknown) => JSON.stringify({ type: "receipts", receipts: [each] }))
    : [text];
}

/** A frame as a client sends it: masked. */
function frame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const masked = Buffer.from(payload.map((byte, index) => byte ^ Number(mask[index % 4])));
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, masked]);
}

/**
 * A WebSocket over a bare TCP socket that sends a ping frame where the client says the text
 * `ping`: what a library's own keep-alive does, and must not.
 */
const pingFrames: SocketConnector = (url, protocols) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const socket = tcp(Number(target.port), target.hostname);
    const key = randomBytes(16).toString("base64");
    const received = messageInbox();
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(
        `GET ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: ${protocols.join(", ")}\r\n\r\n`,
      );
    });
    socket.once("data", (head: Buffer) => {
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      if (!head.toString().includes(accept)) {
        reject(new Error("no handshake"));
        return;
      }
      socket.on("close", () => received.end());
      const opened: StreamSocket = {
        send: (text) => {
          socket.write(
            text === "ping" ? frame(0x9, Buffer.alloc(0)) : frame(0x1, Buffer.from(text)),
          );
        },
        close: () => socket.destroy(),
        messages: received.messages,
        closeCode: received.closeCode,
      };
      resolve(opened);
    });
  });

/** 401s answered as 503s: a final refusal looks retryable, and the client retries it. */
const finalRetried = (request: Request): Promise<Response> =>
  fetch(request).then((response) =>
    response.status === 401 ? new Response(response.body, { status: 503 }) : response,
  );

const breaks: readonly {
  readonly what: string;
  readonly scenario: string;
  readonly transport: Transport;
  readonly tamper: Tamper;
}[] = [
  {
    what: "connect: filters sent as given, not as full addresses",
    scenario: "connect/hello",
    transport: "websocket",
    tamper: {
      connect: broken({
        url: (url) => {
          const filters = url.searchParams.getAll("filter");
          url.searchParams.delete("filter");
          for (const each of filters) {
            url.searchParams.append("filter", each.replace(/^\*:\*:([^:]+):\*\*:/, "$1:"));
          }
        },
      }),
    },
  },
  {
    what: "events: a strict parser drops an envelope with unknown fields",
    scenario: "events/envelope",
    transport: "websocket",
    tamper: { connect: broken({ receive: (text) => !text.includes("somethingNew") }) },
  },
  {
    what: "resume: no since after a drop",
    scenario: "resume/drop",
    transport: "websocket",
    tamper: { connect: broken({ url: (url) => url.searchParams.delete("since") }) },
  },
  {
    what: "resume: the gateway's instance not kept",
    scenario: "resume/instance-kept",
    transport: "websocket",
    tamper: { connect: broken({ url: (url) => url.searchParams.delete("instance") }) },
  },
  {
    what: "gap: a gap dropped",
    scenario: "gap/gap",
    transport: "websocket",
    tamper: { connect: broken({ receive: (text) => !text.includes('"gap"') }) },
  },
  {
    what: "receipts: batching off",
    scenario: "receipts/flush-every-second",
    transport: "websocket",
    tamper: { connect: broken({ send: unbatched }) },
  },
  {
    what: "receipts: owed receipts lost on the next connection",
    scenario: "receipts/owed-after-drop",
    transport: "websocket",
    tamper: { connect: broken({ send: (text) => (text.includes('"receipts"') ? [] : [text]) }) },
  },
  {
    what: "extend: no heartbeat",
    scenario: "extend/heartbeat",
    transport: "websocket",
    tamper: { connect: broken({ send: (text) => (text.includes('"extend"') ? [] : [text]) }) },
  },
  {
    what: "revoke: a revoke ignored",
    scenario: "revoke/revoke",
    transport: "websocket",
    tamper: { connect: broken({ receive: (text) => !text.includes('"revoke"') }) },
  },
  {
    what: "final: a refused token retried",
    scenario: "final/stream-final",
    transport: "sse",
    tamper: { fetch: finalRetried },
  },
  {
    what: "prefetch: no prefetch in the URL",
    scenario: "prefetch/prefetch-param",
    transport: "websocket",
    tamper: { connect: broken({ url: (url) => url.searchParams.delete("prefetch") }) },
  },
  {
    what: "transport: a ping frame instead of the text ping",
    scenario: "transport/ws-ping",
    transport: "websocket",
    tamper: { connect: pingFrames },
  },
  {
    what: "close: the owed receipt not sent before the connection closes",
    scenario: "close/close-flush",
    transport: "websocket",
    tamper: { connect: broken({ send: (text) => (text.includes('"receipts"') ? [] : [text]) }) },
  },
];

describe.concurrent("a client broken on purpose", () => {
  for (const each of breaks) {
    it(`fails ${each.scenario}: ${each.what}`, async () => {
      const result = await runScenario({
        gateway: gateway.url,
        name: each.scenario,
        transport: each.transport,
        tamper: each.tamper,
      });
      expect(result.ok).toBe(false);
      expect(result.failures.length).toBeGreaterThan(0);
    });
  }
});
