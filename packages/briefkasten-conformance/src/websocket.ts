import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { acceptWebSocket } from "@briefkasten/server/node";
import { WS_PROTOCOL, encodeWs } from "briefkasten";
import { dropSocket, type Connection, type Outgoing } from "./session";

/** The opcode of a WebSocket ping frame (RFC 6455 §5.5.2). */
export const OP_PING = 0x9;

const LENGTH_16 = 126;
const LENGTH_64 = 127;
const MASK_BYTES = 4;

/**
 * Reads the opcode of every frame a client sends, beside the socket's own reader, so the gateway
 * can tell a ping frame (which a client must not send) from the text `ping` (which it must).
 */
export function frameOpcodes(onOpcode: (opcode: number) => void): (chunk: Buffer) => void {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) {
        return;
      }
      const second = buffer.readUInt8(1);
      let length = second & 0x7f;
      let offset = 2;
      if (length === LENGTH_16) {
        offset = 4;
        length = buffer.length < offset ? Infinity : buffer.readUInt16BE(2);
      } else if (length === LENGTH_64) {
        offset = 10;
        length = buffer.length < offset ? Infinity : Number(buffer.readBigUInt64BE(2));
      }
      const size = offset + ((second & 0x80) === 0 ? 0 : MASK_BYTES) + length;
      if (buffer.length < size) {
        return;
      }
      onOpcode(buffer.readUInt8(0) & 0x0f);
      buffer = buffer.subarray(size);
    }
  };
}

/** A WebSocket message of an outgoing message, as the gateway sends it (`encodeWs`). */
export function wsMessage(outgoing: Outgoing): string | undefined {
  if ("item" in outgoing) {
    return encodeWs(outgoing.item);
  }
  return "raw" in outgoing ? outgoing.raw : undefined;
}

export interface WebSocketEvents {
  /** A text message, `ping` included. */
  readonly message: (text: string) => void;
  /** A frame that is not data: a ping frame, a close. */
  readonly opcode: (opcode: number) => void;
}

/** Completes a WebSocket handshake with the gateway's own server (`acceptWebSocket`). */
export function webSocketConnection(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  events: WebSocketEvents,
): Connection {
  const opcodes = frameOpcodes(events.opcode);
  opcodes(head);
  socket.on("data", opcodes);
  const peer = acceptWebSocket(request, socket, head, { protocol: WS_PROTOCOL });
  peer.onMessage(events.message);
  const ended = new Promise<void>((resolve) => {
    peer.onClose(resolve);
  });
  return {
    transport: "websocket",
    send: (outgoing) => {
      const text = wsMessage(outgoing);
      if (text !== undefined) {
        peer.send(text);
      }
    },
    close: (code) => {
      peer.close(code);
    },
    closeFrame: (code, holdMs) => {
      socket.write(Buffer.from([0x88, 2, code >> 8, code & 0xff]));
      socket.pause();
      setTimeout(() => socket.resume(), holdMs).unref();
    },
    drop: () => {
      dropSocket(socket);
    },
    ended,
    isOpen: () => peer.open,
  };
}

/**
 * Answers a WebSocket upgrade with a plain `200 text/event-stream`, as a proxy that does not pass
 * upgrades does: the client's WebSocket does not open.
 */
export function answerPlainHttp(socket: Duplex): void {
  socket.end(
    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
  );
}
