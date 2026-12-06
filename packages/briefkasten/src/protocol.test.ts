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
