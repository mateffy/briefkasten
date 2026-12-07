import { createHash } from "node:crypto";
import { STATUS_CODES, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/**
 * The server side of a WebSocket (RFC 6455) on a Node `upgrade` event, as much as the event
 * stream needs: text messages out, text messages in (the `ping` keep-alive), the control frames,
 * and the close handshake. Binary messages are ignored; a frame or message over 1 MiB closes
 * the connection (1009).
 */

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_MESSAGE_BYTES = 1024 * 1024;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const FIN = 0x80;
const MASKED = 0x80;
const LENGTH_16 = 126;
const LENGTH_64 = 127;
const MASK_BYTES = 4;

export const CLOSE_NORMAL = 1000;
export const CLOSE_PROTOCOL_ERROR = 1002;
export const CLOSE_TOO_BIG = 1009;

export interface WebSocketPeer {
  readonly open: boolean;
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
}

/** The `Sec-WebSocket-Accept` value for a client's key. */
export function acceptKey(key: string): string {
  return createHash("sha1").update(`${key}${GUID}`).digest("base64");
}

/**
 * Answers an upgrade request with a plain HTTP refusal, the API's error body
 * (`{ error: { code, message } }`) with its status, and drops the connection.
 */
export function rejectUpgrade(
  socket: Duplex,
  status: number,
  error: { readonly code: string; readonly message: string },
): void {
  const body = JSON.stringify({ error: { code: error.code, message: error.message } });
  const reason = STATUS_CODES[status] ?? "Refused";
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
}

/** One unmasked frame, as a server sends it. */
export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let head: Buffer;
  if (length < LENGTH_16) {
    head = Buffer.from([FIN | opcode, length]);
  } else if (length < 0x10000) {
    head = Buffer.alloc(4);
    head.writeUInt8(FIN | opcode, 0);
    head.writeUInt8(LENGTH_16, 1);
    head.writeUInt16BE(length, 2);
  } else {
    head = Buffer.alloc(10);
    head.writeUInt8(FIN | opcode, 0);
    head.writeUInt8(LENGTH_64, 1);
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, payload]);
}

function closePayload(code: number, reason: string): Buffer {
  const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
  payload.writeUInt16BE(code, 0);
  payload.write(reason, 2);
  return payload;
}

interface Frame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly payload: Buffer;
  /** How many bytes of the buffer the frame took. */
  readonly size: number;
}

type Parsed = Frame | "incomplete" | { readonly error: number };

/** Reads one client frame from the front of a buffer. */
export function decodeFrame(buffer: Buffer): Parsed {
  if (buffer.length < 2) {
    return "incomplete";
  }
  const first = buffer.readUInt8(0);
  const second = buffer.readUInt8(1);
  if ((second & MASKED) === 0) {
    return { error: CLOSE_PROTOCOL_ERROR };
  }
  let length = second & 0x7f;
  let offset = 2;
  if (length === LENGTH_16) {
    if (buffer.length < 4) {
      return "incomplete";
    }
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === LENGTH_64) {
    if (buffer.length < 10) {
      return "incomplete";
    }
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(MAX_MESSAGE_BYTES)) {
      return { error: CLOSE_TOO_BIG };
    }
    length = Number(big);
    offset = 10;
  }
  if (buffer.length < offset + MASK_BYTES + length) {
    return "incomplete";
  }
  const mask = buffer.subarray(offset, offset + MASK_BYTES);
  const payload = Buffer.from(buffer.subarray(offset + MASK_BYTES, offset + MASK_BYTES + length));
  for (let index = 0; index < payload.length; index++) {
    payload.writeUInt8(payload.readUInt8(index) ^ mask.readUInt8(index % MASK_BYTES), index);
  }
  return {
    fin: (first & FIN) !== 0,
    opcode: first & 0x0f,
    payload,
    size: offset + MASK_BYTES + length,
  };
}

/**
 * Completes the handshake of an upgrade request and answers its frames. Throws when the request
 * is not a WebSocket handshake (no key, or a version other than 13): check before calling.
 */
export function acceptWebSocket(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: { readonly protocol?: string } = {},
): WebSocketPeer {
  const key = request.headers["sec-websocket-key"];
  if (typeof key !== "string" || request.headers["sec-websocket-version"] !== "13") {
    throw new Error("not a WebSocket handshake (Sec-WebSocket-Key, version 13)");
  }
  const protocol =
    options.protocol === undefined ? "" : `Sec-WebSocket-Protocol: ${options.protocol}\r\n`;
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n${protocol}\r\n`,
  );

  const messages: ((text: string) => void)[] = [];
  const closes: (() => void)[] = [];
  let open = true;
  let buffer = Buffer.from(head);
  let fragments: Buffer[] = [];
  let fragmentType: number | undefined;
  let fragmentBytes = 0;

  const write = (opcode: number, payload: Buffer): void => {
    socket.write(encodeFrame(opcode, payload));
  };

  const close = (code = CLOSE_NORMAL, reason = ""): void => {
    if (!open) {
      return;
    }
    open = false;
    write(OP_CLOSE, closePayload(code, reason));
    socket.end();
  };

  const message = (opcode: number, payload: Buffer): void => {
    if (opcode === OP_TEXT) {
      const text = payload.toString("utf8");
      for (const listener of messages) {
        listener(text);
      }
    }
  };

  const handle = (frame: Frame): void => {
    switch (frame.opcode) {
      case OP_TEXT:
      case OP_BINARY:
      case OP_CONTINUATION: {
        const starting = frame.opcode !== OP_CONTINUATION;
        if (starting === (fragmentType !== undefined)) {
          close(CLOSE_PROTOCOL_ERROR, "unexpected frame");
          return;
        }
        fragmentType ??= frame.opcode;
        fragments.push(frame.payload);
        fragmentBytes += frame.payload.length;
        if (fragmentBytes > MAX_MESSAGE_BYTES) {
          close(CLOSE_TOO_BIG, "message too big");
          return;
        }
        if (frame.fin) {
          message(fragmentType, Buffer.concat(fragments));
          fragments = [];
          fragmentType = undefined;
          fragmentBytes = 0;
        }
        return;
      }
      case OP_PING:
        write(OP_PONG, frame.payload);
        return;
      case OP_PONG:
        return;
      case OP_CLOSE: {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : CLOSE_NORMAL;
        close(code);
        return;
      }
      default:
        close(CLOSE_PROTOCOL_ERROR, "unknown opcode");
    }
  };

  const data = (chunk: Buffer): void => {
    buffer = Buffer.concat([buffer, chunk]);
    // `open` changes in `handle` and `close`, which the loop calls.
    for (;;) {
      if (!open) {
        return;
      }
      const parsed = decodeFrame(buffer);
      if (parsed === "incomplete") {
        return;
      }
      if ("error" in parsed) {
        close(parsed.error, parsed.error === CLOSE_TOO_BIG ? "frame too big" : "unmasked frame");
        return;
      }
      buffer = buffer.subarray(parsed.size);
      handle(parsed);
    }
  };

  socket.on("data", data);
  // A peer that goes away without a close frame (an error, or just its end of the connection)
  // ends this side too: an upgraded socket is half-open after the peer's end otherwise.
  socket.on("error", () => {
    socket.destroy();
  });
  socket.once("end", () => {
    socket.destroy();
  });
  socket.once("close", () => {
    open = false;
    for (const listener of closes) {
      listener();
    }
  });
  if (head.length > 0) {
    queueMicrotask(() => data(Buffer.alloc(0)));
  }

  return {
    get open() {
      return open;
    },
    send(text) {
      if (open) {
        write(OP_TEXT, Buffer.from(text, "utf8"));
      }
    },
    close,
    onMessage(listener) {
      messages.push(listener);
    },
    onClose(listener) {
      closes.push(listener);
    },
  };
}
