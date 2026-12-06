import { z } from "zod";
import { BriefkastenEvent } from "./events";

/**
 * The stream's wire protocol (docs/briefkasten-protocol.md), one module for both ends and both
 * transports. A stream carries events, and a gap when a client resumed after an event the
 * gateway no longer keeps (it should re-read the current state from the provider).
 */

export const STREAM_PATH = "/api/v1/stream";
/** The WebSocket subprotocol. */
export const WS_PROTOCOL = "briefkasten.v1";
/**
 * A WebSocket client may carry its token in a second subprotocol, `bearer.<token>`, because a
 * browser cannot set an `Authorization` header on a WebSocket.
 */
export const WS_BEARER_PREFIX = "bearer.";
/** A keep-alive: the client sends `ping`, the server answers `pong` (on Cloudflare without waking). */
export const WS_PING = "ping";
export const WS_PONG = "pong";

/**
 * Why the gateway ended a stream itself: its tenant was suspended or deleted. A WebSocket closes
 * with the matching code (4403, 4404), so a client stops reconnecting; an SSE stream just ends.
 */
export type StreamEnd = "suspended" | "deleted";
export const WS_CLOSE: Readonly<Record<StreamEnd, number>> = { suspended: 4403, deleted: 4404 };

export type StreamItem =
  | { readonly kind: "event"; readonly event: BriefkastenEvent }
  | { readonly kind: "gap"; readonly since: string };

const Gap = z.object({ since: z.string() });

/** An SSE field ends at a line break, so an id must not carry one. */
function sseId(id: string): string {
  return id.replaceAll(/[\r\n]/g, "");
}

/**
 * One SSE frame: an event is `id: <event id>`, `event: event` and its JSON; a gap is `event: gap`.
 * Named events, so a browser's `EventSource` listens for `event` and `gap` apart.
 */
export function encodeSse(item: StreamItem): string {
  if (item.kind === "gap") {
    return `event: gap\ndata: ${JSON.stringify({ since: sseId(item.since) })}\n\n`;
  }
  return `id: ${sseId(item.event.id)}\nevent: event\ndata: ${JSON.stringify(item.event)}\n\n`;
}

/** A comment line that keeps proxies from closing an idle stream. */
export const SSE_HEARTBEAT = ": ping\n\n";

function parsed<S extends z.ZodType>(text: string, schema: S): z.output<S> | undefined {
  try {
    const result = schema.safeParse(JSON.parse(text));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

/** What one SSE frame (without its blank line) says; nothing for comments and unreadable frames. */
export function decodeSse(frame: string): StreamItem | undefined {
  const lines = frame.replaceAll("\r\n", "\n").split("\n");
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart())
    .join("\n");
  if (data === "") {
    return undefined;
  }
  if (lines.includes("event: gap")) {
    const gap = parsed(data, Gap);
    return gap === undefined ? undefined : { kind: "gap", since: gap.since };
  }
  const event = parsed(data, BriefkastenEvent);
  return event === undefined ? undefined : { kind: "event", event };
}

const WsMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("event"), event: BriefkastenEvent }),
  z.object({ type: z.literal("gap"), since: z.string() }),
]);

export function encodeWs(item: StreamItem): string {
  return item.kind === "gap"
    ? JSON.stringify({ type: "gap", since: item.since })
    : JSON.stringify({ type: "event", event: item.event });
}

export function decodeWs(text: string): StreamItem | undefined {
  const message = parsed(text, WsMessage);
  if (message === undefined) {
    return undefined;
  }
  return message.type === "gap"
    ? { kind: "gap", since: message.since }
    : { kind: "event", event: message.event };
}

/**
 * Reads SSE frames from a body until it ends or `signal` aborts.
 *
 * @yields Each item the stream carries, in order.
 */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<StreamItem> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const stop = (): void => {
    reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", stop);
  let buffer = "";
  try {
    for (;;) {
      if (signal?.aborted === true) {
        return;
      }
      const chunk = await reader.read().catch(() => undefined);
      if (chunk === undefined || chunk.done) {
        return;
      }
      buffer += decoder.decode(chunk.value, { stream: true }).replaceAll("\r\n", "\n");
      let end = buffer.indexOf("\n\n");
      while (end !== -1) {
        const item = decodeSse(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (item !== undefined) {
          yield item;
        }
        end = buffer.indexOf("\n\n");
      }
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
  }
}
