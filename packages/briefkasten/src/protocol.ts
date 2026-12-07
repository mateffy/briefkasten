import { z } from "zod";
import { BriefkastenEvent } from "./events";

/**
 * The stream's wire protocol (docs/briefkasten-protocol.md), one module for both ends and both
 * transports. A stream carries events, and a gap when a client resumed after an event the
 * gateway no longer keeps (it should re-read the current state from the provider).
 */

/**
 * The protocol's version: the major follows the WebSocket subprotocol (`briefkasten.v1`) and rises
 * only with a breaking change; the minor rises with every additive one. 1.0 is the stream, gaps
 * and resume; 1.1 adds delivery modes and receipts. Every client library claims the version it
 * speaks, and the conformance suite (`@briefkasten/conformance`) holds it to that version's
 * scenarios.
 */
export const PROTOCOL_VERSION = "1.1";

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
/**
 * A WebSocket stream refused while it opens in place (a `receipts_required` refusal): 4000 plus
 * the HTTP status, so a client ends instead of reconnecting.
 */
export const WS_CLOSE_REFUSED = 4400;

// ── Delivery modes and receipts (docs/briefkasten-protocol.md §4) ──────────────
//
// Only a subscriber in mode `one` or with receipts gets any of this: for everybody else the
// stream is byte for byte what it always was.

/** A connection's identity: stable across its reconnects, so it keeps its leases. */
export const InstanceId = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, "1–64 of A-Z a-z 0-9 . _ -");

/** The stream URL's parameters: the instance, receipts declared, and a lower prefetch. */
export const STREAM_PARAMS = { instance: "instance", receipts: "receipts", prefetch: "prefetch" };
/** Where an SSE client posts its receipts: the stream URL plus this. */
export const RECEIPTS_SUFFIX = "/receipts";
/** At most this many messages in one receipts POST, and receipts or extends in one message. */
export const MAX_BATCH = 100;
/** A failed receipt's error is at most this many UTF-8 bytes in all. */
export const MAX_ERROR_BYTES = 2048;
const MAX_MESSAGE_BYTES = 512;
const MAX_TYPE_BYTES = 128;

/** What one event's delivery is: its id (a receipt names it), its attempt and its lease. */
export const DeliveryInfo = z.object({
  id: z.string().min(1).max(64),
  attempt: z.number().int().positive(),
  leaseMs: z.number().int().positive(),
});
export type DeliveryInfo = z.infer<typeof DeliveryInfo>;

/** Sent first on a connection of a `one` or receipts subscriber: what the gateway expects. */
export const Hello = z.object({
  instance: InstanceId,
  subscriber: z.string(),
  mode: z.enum(["all", "one"]),
  receipts: z
    .object({
      timeoutMs: z.number().int().positive(),
      errors: z.boolean(),
      /** The wait before a failed event's first retry: a client sends a failure at once when short. */
      retryMs: z.number().int().nonnegative(),
    })
    .nullable(),
  prefetch: z.number().int().positive().nullable(),
});
export type Hello = z.infer<typeof Hello>;

export const RevokeReason = z.enum(["expired", "settled"]);
export type RevokeReason = z.infer<typeof RevokeReason>;

/** What a failed receipt reports: trimmed to {@link MAX_ERROR_BYTES}. */
export const ReceiptError = z.object({
  message: z.string(),
  type: z.string().optional(),
  stack: z.string().optional(),
});
export type ReceiptError = z.infer<typeof ReceiptError>;

/** One event's outcome. An ack is `done`, a nack is `failed`. */
export const Receipt = z.object({
  delivery: z.string().min(1).max(64),
  outcome: z.enum(["done", "failed"]),
  durationMs: z.number().nonnegative(),
  /** Seconds until the retry; capped at the backoff's maximum. */
  retryIn: z.number().int().nonnegative().optional(),
  error: ReceiptError.optional(),
});
export type Receipt = z.infer<typeof Receipt>;

/** A heartbeat for a long job: the lease becomes now plus `leaseMs` (default: the timeout). */
export const Extension = z.object({
  delivery: z.string().min(1).max(64),
  leaseMs: z.number().int().positive().optional(),
});
export type Extension = z.infer<typeof Extension>;

/**
 * What a client sends: many receipts in one message, and the leases it extends in another, so a
 * busy instance sends about one message a second however many events it handles.
 */
export const ClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("receipts"), receipts: z.array(Receipt).min(1).max(MAX_BATCH) }),
  z.object({ type: z.literal("extend"), deliveries: z.array(Extension).min(1).max(MAX_BATCH) }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/** The body of `POST <stream URL>/receipts`, for a client on SSE. */
export const ReceiptsPost = z.object({
  instance: InstanceId,
  messages: z.array(ClientMessage).min(1).max(MAX_BATCH),
});
export type ReceiptsPost = z.infer<typeof ReceiptsPost>;

/** Text cut to at most `max` UTF-8 bytes, never in the middle of a character. */
export function truncateBytes(text: string, max: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= max) {
    return text;
  }
  return new TextDecoder().decode(bytes.subarray(0, max)).replace(/\uFFFD$/, "");
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** An error cut to 2 KB: the message to 512 bytes, the type to 128, the stack to the rest. */
export function trimError(error: ReceiptError): ReceiptError {
  const message = truncateBytes(error.message, MAX_MESSAGE_BYTES);
  const type = error.type === undefined ? undefined : truncateBytes(error.type, MAX_TYPE_BYTES);
  const left = MAX_ERROR_BYTES - byteLength(message) - (type === undefined ? 0 : byteLength(type));
  const stack = error.stack === undefined ? undefined : truncateBytes(error.stack, left);
  return {
    message,
    ...(type === undefined ? {} : { type }),
    ...(stack === undefined || stack === "" ? {} : { stack }),
  };
}

export function encodeClientMessage(message: ClientMessage): string {
  return JSON.stringify(message);
}

/** A client's message, or nothing for anything else (a `ping`, an unknown message). */
export function decodeClientMessage(text: string): ClientMessage | undefined {
  return parsed(text, ClientMessage);
}

export type StreamItem =
  | {
      readonly kind: "event";
      readonly event: BriefkastenEvent;
      /** Only for a subscriber with receipts: what its receipt names. */
      readonly delivery?: DeliveryInfo;
    }
  | { readonly kind: "gap"; readonly since: string }
  | { readonly kind: "hello"; readonly hello: Hello }
  | { readonly kind: "revoke"; readonly delivery: string; readonly reason: RevokeReason };

const Gap = z.object({ since: z.string() });
const Revoke = z.object({ delivery: z.string(), reason: RevokeReason });
const Delivered = z.object({ event: BriefkastenEvent, delivery: DeliveryInfo });

/** An SSE field ends at a line break, so an id must not carry one. */
function sseId(id: string): string {
  return id.replaceAll(/[\r\n]/g, "");
}

/**
 * One SSE frame: an event is `id: <event id>`, `event: event` and its JSON; a gap is `event: gap`.
 * Named events, so a browser's `EventSource` listens for `event` and `gap` apart.
 */
export function encodeSse(item: StreamItem): string {
  switch (item.kind) {
    case "gap":
      return `event: gap\ndata: ${JSON.stringify({ since: sseId(item.since) })}\n\n`;
    case "hello":
      return `event: hello\ndata: ${JSON.stringify(item.hello)}\n\n`;
    case "revoke":
      return `event: revoke\ndata: ${JSON.stringify({ delivery: item.delivery, reason: item.reason })}\n\n`;
    case "event":
      break;
  }
  const id = `id: ${sseId(item.event.id)}\n`;
  return item.delivery === undefined
    ? `${id}event: event\ndata: ${JSON.stringify(item.event)}\n\n`
    : `${id}event: delivery\ndata: ${JSON.stringify({ event: item.event, delivery: item.delivery })}\n\n`;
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
  if (lines.includes("event: hello")) {
    const hello = parsed(data, Hello);
    return hello === undefined ? undefined : { kind: "hello", hello };
  }
  if (lines.includes("event: revoke")) {
    const revoke = parsed(data, Revoke);
    return revoke === undefined ? undefined : { kind: "revoke", ...revoke };
  }
  if (lines.includes("event: delivery")) {
    const delivered = parsed(data, Delivered);
    return delivered === undefined ? undefined : { kind: "event", ...delivered };
  }
  const event = parsed(data, BriefkastenEvent);
  return event === undefined ? undefined : { kind: "event", event };
}

const WsMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("event"),
    event: BriefkastenEvent,
    delivery: DeliveryInfo.optional(),
  }),
  z.object({ type: z.literal("gap"), since: z.string() }),
  z.object({ type: z.literal("hello") }).extend(Hello.shape),
  z.object({ type: z.literal("revoke") }).extend(Revoke.shape),
]);

export function encodeWs(item: StreamItem): string {
  switch (item.kind) {
    case "gap":
      return JSON.stringify({ type: "gap", since: item.since });
    case "hello":
      return JSON.stringify({ type: "hello", ...item.hello });
    case "revoke":
      return JSON.stringify({ type: "revoke", delivery: item.delivery, reason: item.reason });
    case "event":
      break;
  }
  return item.delivery === undefined
    ? JSON.stringify({ type: "event", event: item.event })
    : JSON.stringify({ type: "event", event: item.event, delivery: item.delivery });
}

export function decodeWs(text: string): StreamItem | undefined {
  const message = parsed(text, WsMessage);
  if (message === undefined) {
    return undefined;
  }
  switch (message.type) {
    case "gap":
      return { kind: "gap", since: message.since };
    case "hello": {
      const { type: _type, ...hello } = message;
      return { kind: "hello", hello };
    }
    case "revoke":
      return { kind: "revoke", delivery: message.delivery, reason: message.reason };
    case "event":
      break;
  }
  return message.delivery === undefined
    ? { kind: "event", event: message.event }
    : { kind: "event", event: message.event, delivery: message.delivery };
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
