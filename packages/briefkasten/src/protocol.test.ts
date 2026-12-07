import { describe, expect, it } from "vitest";
import type { BriefkastenEvent } from "./events";
import {
  SSE_HEARTBEAT,
  decodeSse,
  decodeWs,
  encodeSse,
  encodeWs,
  readSse,
  type StreamItem,
  InstanceId,
  MAX_ERROR_BYTES,
  PROTOCOL_VERSION,
  WS_PROTOCOL,
  decodeClientMessage,
  encodeClientMessage,
  trimError,
  truncateBytes,
  type ClientMessage,
  type Hello,
} from "./protocol";

const event: BriefkastenEvent = {
  id: "e1",
  tenant: "default",
  project: "app",
  adapter: "github",
  source: "gh",
  target: "o/r:pull:1",
  event: "pull_request",
  at: "2026-12-01T00:00:00Z",
  body: { action: "opened" },
};

function body(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function all(stream: AsyncIterable<StreamItem>): Promise<StreamItem[]> {
  const items: StreamItem[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
}

describe("SSE frames", () => {
  it("round-trips an event and a gap", () => {
    const frame = encodeSse({ kind: "event", event });
    expect(frame).toBe(`id: e1\nevent: event\ndata: ${JSON.stringify(event)}\n\n`);
    expect(decodeSse(frame.trimEnd())).toEqual({ kind: "event", event });
    const gap = encodeSse({ kind: "gap", since: "a\nb" });
    expect(gap).toBe('event: gap\ndata: {"since":"ab"}\n\n');
    expect(decodeSse(gap.trimEnd())).toEqual({ kind: "gap", since: "ab" });
  });

  it("keeps line breaks out of an id", () => {
    expect(encodeSse({ kind: "event", event: { ...event, id: "x\r\ny" } })).toMatch(/^id: xy\n/);
  });

  it("reads nothing from comments and unreadable frames", () => {
    expect(decodeSse(SSE_HEARTBEAT.trimEnd())).toBeUndefined();
    expect(decodeSse("data: {not json")).toBeUndefined();
    expect(decodeSse('data: {"id":1}')).toBeUndefined();
    expect(decodeSse('event: gap\ndata: {"since":1}')).toBeUndefined();
  });
});

describe("WebSocket messages", () => {
  it("round-trips an event and a gap", () => {
    expect(decodeWs(encodeWs({ kind: "event", event }))).toEqual({ kind: "event", event });
    expect(decodeWs(encodeWs({ kind: "gap", since: "e0" }))).toEqual({ kind: "gap", since: "e0" });
    expect(decodeWs("pong")).toBeUndefined();
    expect(decodeWs('{"type":"other"}')).toBeUndefined();
  });
});

describe("readSse", () => {
  it("reads frames split across chunks, with CRLF line ends", async () => {
    const frame = encodeSse({ kind: "event", event }).replaceAll("\n", "\r\n");
    const middle = Math.floor(frame.length / 2);
    const items = await all(
      readSse(body([SSE_HEARTBEAT, frame.slice(0, middle), frame.slice(middle), "data: x\n\n"])),
    );
    expect(items).toEqual([{ kind: "event", event }]);
  });

  it("stops when the signal aborts", async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(sink) {
        sink.enqueue(new TextEncoder().encode(encodeSse({ kind: "gap", since: "e0" })));
      },
    });
    const items: StreamItem[] = [];
    for await (const item of readSse(stream, controller.signal)) {
      items.push(item);
      controller.abort();
    }
    expect(items).toEqual([{ kind: "gap", since: "e0" }]);
  });

  it("does not start when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await all(readSse(body(["data: x\n\n"]), controller.signal))).toEqual([]);
  });

  it("ends when the body fails", async () => {
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("dropped"));
      },
    });
    expect(await all(readSse(failing))).toEqual([]);
  });
});

describe("delivery messages", () => {
  const hello: Hello = {
    instance: "web-1",
    subscriber: "workers",
    mode: "one",
    receipts: { timeoutMs: 60_000, errors: true, retryMs: 10_000 },
    prefetch: 10,
  };
  const delivery = { id: "dl_1", attempt: 2, leaseMs: 60_000 };
  const items: StreamItem[] = [
    { kind: "hello", hello },
    { kind: "event", event, delivery },
    { kind: "revoke", delivery: "dl_1", reason: "expired" },
  ];

  it("round-trip over SSE as named frames, and over a WebSocket", () => {
    expect(items.map((item) => decodeSse(encodeSse(item).trimEnd()))).toEqual(items);
    expect(items.map((item) => decodeWs(encodeWs(item)))).toEqual(items);
    expect(encodeSse({ kind: "event", event, delivery })).toContain("event: delivery\n");
    expect(encodeWs({ kind: "hello", hello })).toBe(JSON.stringify({ type: "hello", ...hello }));
  });

  it("leave an event without a delivery byte for byte as it always was", () => {
    expect(encodeWs({ kind: "event", event })).toBe(JSON.stringify({ type: "event", event }));
    expect(encodeSse({ kind: "event", event })).toBe(
      `id: ${event.id}\nevent: event\ndata: ${JSON.stringify(event)}\n\n`,
    );
  });

  it("read nothing from a broken hello, revoke or delivery frame", () => {
    for (const name of ["hello", "revoke", "delivery"]) {
      expect(decodeSse(`event: ${name}\ndata: {"no":1}`)).toBeUndefined();
    }
  });

  it("read a client's receipts and extends, and nothing else", () => {
    const receipts: ClientMessage = {
      type: "receipts",
      receipts: [
        { delivery: "dl_1", outcome: "failed", durationMs: 3, retryIn: 5, error: { message: "x" } },
      ],
    };
    const extend: ClientMessage = {
      type: "extend",
      deliveries: [{ delivery: "dl_1", leaseMs: 5 }],
    };
    expect(decodeClientMessage(encodeClientMessage(receipts))).toEqual(receipts);
    expect(decodeClientMessage(encodeClientMessage(extend))).toEqual(extend);
    expect(decodeClientMessage("ping")).toBeUndefined();
    expect(decodeClientMessage(JSON.stringify({ type: "receipts", receipts: [] }))).toBeUndefined();
    expect(InstanceId.safeParse("web-7f9c.a_b").success).toBe(true);
    expect(InstanceId.safeParse("no spaces").success).toBe(false);
  });

  it("trim an error to 2 KB: the message to 512 bytes, the type to 128, the stack the rest", () => {
    const trimmed = trimError({
      message: "m".repeat(600),
      type: "t".repeat(200),
      stack: "s".repeat(4000),
    });
    expect(trimmed.message.length).toBe(512);
    expect(trimmed.type?.length).toBe(128);
    expect(
      trimmed.message.length + (trimmed.type?.length ?? 0) + (trimmed.stack?.length ?? 0),
    ).toBe(MAX_ERROR_BYTES);
    expect(trimError({ message: "short" })).toEqual({ message: "short" });
    expect(trimError({ message: "x", stack: "" }).stack).toBeUndefined();
    expect(truncateBytes("äää", 3)).toBe("ä");
    expect(truncateBytes("abc", 5)).toBe("abc");
  });
});

describe("PROTOCOL_VERSION", () => {
  it("is a major.minor whose major is the WebSocket subprotocol's", () => {
    expect(PROTOCOL_VERSION).toMatch(/^\d+\.\d+$/);
    expect(`briefkasten.v${PROTOCOL_VERSION.split(".")[0]}`).toBe(WS_PROTOCOL);
  });
});
