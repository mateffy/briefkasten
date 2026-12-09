import { IncomingMessage, createServer, type Server } from "node:http";
import { Socket, connect } from "node:net";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOSE_PROTOCOL_ERROR,
  CLOSE_TOO_BIG,
  MAX_MESSAGE_BYTES,
  acceptKey,
  acceptWebSocket,
  decodeFrame,
  encodeFrame,
  rejectUpgrade,
  type WebSocketPeer,
} from "./websocket";

interface Running {
  readonly port: number;
  readonly peers: WebSocketPeer[];
  readonly received: string[];
  closed: number;
}

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A server that accepts every upgrade (refusing `?refuse`), echoes `echo:` messages. */
async function serve(): Promise<Running> {
  const running: Running = { port: 0, peers: [], received: [], closed: 0 };
  const server = createServer();
  server.on("upgrade", (request, socket, head) => {
    if (request.url === "/refuse") {
      rejectUpgrade(socket, 401, { code: "unauthorized", message: "no token" });
      return;
    }
    if (request.url === "/teapot") {
      rejectUpgrade(socket, 599, { code: "tenant_suspended", message: "bad" });
      return;
    }
    const offered = request.headers["sec-websocket-protocol"] ?? "";
    const peer = acceptWebSocket(
      request,
      socket,
      head,
      offered.includes("briefkasten.v1") ? { protocol: "briefkasten.v1" } : {},
    );
    peer.onMessage((text) => {
      running.received.push(text);
      if (text.startsWith("echo:")) {
        peer.send(text.slice("echo:".length));
      }
      if (text === "bye") {
        peer.close(4000, "done");
      }
    });
    peer.onClose(() => {
      running.closed += 1;
    });
    running.peers.push(peer);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return Object.assign(running, {
    port: typeof address === "object" && address !== null ? address.port : 0,
  });
}

function waitFor(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const poll = (): void => {
      if (check()) {
        resolve();
      } else {
        setTimeout(poll, 5);
      }
    };
    poll();
  });
}

/** A masked client frame. */
function clientFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((byte, index) => byte ^ (mask[index % 4] ?? 0)));
  let head: Buffer;
  if (payload.length < 126) {
    head = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length]);
  } else if (payload.length < 0x10000) {
    head = Buffer.alloc(4);
    head.writeUInt8((fin ? 0x80 : 0) | opcode, 0);
    head.writeUInt8(0x80 | 126, 1);
    head.writeUInt16BE(payload.length, 2);
  } else {
    head = Buffer.alloc(10);
    head.writeUInt8((fin ? 0x80 : 0) | opcode, 0);
    head.writeUInt8(0x80 | 127, 1);
    head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([head, mask, masked]);
}

/** A raw TCP client that has done the handshake; collects what the server sends after it. */
async function rawClient(
  port: number,
  path = "/",
  extra: readonly Buffer[] = [],
): Promise<{ socket: Socket; response: string; bytes: () => Buffer; ended: () => boolean }> {
  const socket = connect(port, "127.0.0.1");
  let all = Buffer.alloc(0);
  let ended = false;
  socket.on("data", (chunk: Buffer) => {
    all = Buffer.concat([all, chunk]);
  });
  socket.on("close", () => {
    ended = true;
  });
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(
    Buffer.concat([
      Buffer.from(
        `GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      ),
      ...extra,
    ]),
  );
  await waitFor(() => all.includes("\r\n\r\n") || ended);
  const end = all.indexOf("\r\n\r\n");
  const response = all.subarray(0, end).toString("utf8");
  return {
    socket,
    response,
    bytes: () => all.subarray(end + 4),
    ended: () => ended,
  };
}

describe("acceptWebSocket", () => {
  it("talks text with a real WebSocket client, with the subprotocol", async () => {
    const server = await serve();
    const client = new WebSocket(`ws://127.0.0.1:${server.port}/`, ["briefkasten.v1"]);
    const got: string[] = [];
    client.addEventListener("message", (event) => {
      got.push(String(event.data));
    });
    await new Promise((resolve) => client.addEventListener("open", resolve));
    expect(client.protocol).toBe("briefkasten.v1");
    expect(server.peers[0]?.open).toBe(true);
    client.send("echo:hello");
    client.send(`echo:${"x".repeat(70_000)}`);
    await waitFor(() => got.length === 2);
    expect(got[0]).toBe("hello");
    expect(got[1]).toHaveLength(70_000);
    client.send(new Uint8Array([1, 2]));
    client.send("bye");
    const closed = await new Promise<{ readonly code: number; readonly reason: string }>(
      (resolve) => client.addEventListener("close", resolve),
    );
    expect(closed.code).toBe(4000);
    expect(closed.reason).toBe("done");
    await waitFor(() => server.closed === 1);
    expect(server.peers[0]?.open).toBe(false);
    server.peers[0]?.send("ignored");
    server.peers[0]?.close();
    expect(server.received).toEqual(["echo:hello", `echo:${"x".repeat(70_000)}`, "bye"]);
  });

  it("answers the client's close with its code", async () => {
    const server = await serve();
    const client = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    await new Promise((resolve) => client.addEventListener("open", resolve));
    expect(client.protocol).toBe("");
    client.close(4001, "leaving");
    const closed = await new Promise<{ readonly code: number; readonly reason: string }>(
      (resolve) => client.addEventListener("close", resolve),
    );
    expect(closed.code).toBe(4001);
    await waitFor(() => server.closed === 1);
  });

  it("joins fragments, answers pings, and reads frames that arrived with the handshake", async () => {
    const server = await serve();
    const raw = await rawClient(server.port, "/", [clientFrame(0x1, Buffer.from("early"))]);
    expect(raw.response).toContain(
      `Sec-WebSocket-Accept: ${acceptKey("dGhlIHNhbXBsZSBub25jZQ==")}`,
    );
    raw.socket.write(clientFrame(0x1, Buffer.from("he"), false));
    raw.socket.write(clientFrame(0x0, Buffer.from("l"), false));
    raw.socket.write(clientFrame(0x0, Buffer.from("lo"), true));
    raw.socket.write(clientFrame(0x2, Buffer.from([0]), false));
    raw.socket.write(clientFrame(0x0, Buffer.from([1]), true));
    raw.socket.write(clientFrame(0xa, Buffer.alloc(0)));
    const ping = clientFrame(0x9, Buffer.from("p"));
    raw.socket.write(ping.subarray(0, 1));
    raw.socket.write(ping.subarray(1));
    await waitFor(() => raw.bytes().length >= 3);
    expect([...raw.bytes()]).toEqual([0x8a, 1, ...Buffer.from("p")]);
    expect(server.received).toEqual(["early", "hello"]);
    raw.socket.write(clientFrame(0x8, Buffer.alloc(0)));
    await waitFor(() => raw.ended());
    expect([...raw.bytes().subarray(3)]).toEqual([0x88, 2, 0x03, 0xe8]);
  });

  async function closedWith(frames: readonly Buffer[]): Promise<number> {
    const server = await serve();
    const raw = await rawClient(server.port);
    for (const frame of frames) {
      raw.socket.write(frame);
    }
    await waitFor(() => raw.ended());
    const close = decodeFrameUnmasked(raw.bytes());
    return close;
  }

  it("closes on an unmasked frame, an unknown opcode, or a stray continuation", async () => {
    expect(await closedWith([Buffer.from([0x81, 0x00])])).toBe(CLOSE_PROTOCOL_ERROR);
    expect(await closedWith([clientFrame(0x3, Buffer.alloc(0))])).toBe(CLOSE_PROTOCOL_ERROR);
    expect(await closedWith([clientFrame(0x0, Buffer.from("x"))])).toBe(CLOSE_PROTOCOL_ERROR);
    expect(
      await closedWith([
        clientFrame(0x1, Buffer.from("a"), false),
        clientFrame(0x1, Buffer.from("b")),
      ]),
    ).toBe(CLOSE_PROTOCOL_ERROR);
  });

  it("closes on a frame or a message over the limit", async () => {
    const big = Buffer.alloc(10);
    big.writeUInt8(0x81, 0);
    big.writeUInt8(0xff, 1);
    big.writeBigUInt64BE(BigInt(MAX_MESSAGE_BYTES + 1), 2);
    expect(await closedWith([big])).toBe(CLOSE_TOO_BIG);
    const half = Buffer.alloc(MAX_MESSAGE_BYTES / 2 + 1);
    expect(await closedWith([clientFrame(0x1, half, false), clientFrame(0x0, half, true)])).toBe(
      CLOSE_TOO_BIG,
    );
  });

  it("refuses an upgrade with a plain answer", async () => {
    const server = await serve();
    const refused = await rawClient(server.port, "/refuse");
    expect(refused.response).toContain("HTTP/1.1 401 Unauthorized");
    expect(refused.bytes().toString()).toContain(
      '{"error":{"code":"unauthorized","message":"no token"}}',
    );
    const bad = await rawClient(server.port, "/teapot");
    expect(bad.response).toContain("HTTP/1.1 599 Refused");
    expect(bad.bytes().toString()).toContain('"code":"tenant_suspended"');
  });

  it("ends a peer whose connection fails", async () => {
    const message = new IncomingMessage(new Socket());
    message.headers = {
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    };
    const socket = new Duplex({
      read: () => undefined,
      write: (_chunk, _encoding, done) => done(),
    });
    const peer = acceptWebSocket(message, socket, Buffer.alloc(0));
    let closed = false;
    peer.onClose(() => {
      closed = true;
    });
    socket.emit("error", new Error("connection reset"));
    await waitFor(() => closed);
    expect(peer.open).toBe(false);
  });

  it("throws on a request that is not a handshake", () => {
    expect(() =>
      acceptWebSocket(new IncomingMessage(new Socket()), new Socket(), Buffer.alloc(0)),
    ).toThrow(/not a WebSocket handshake/);
  });
});

/** The code of the server's (unmasked) close frame. */
function decodeFrameUnmasked(bytes: Buffer): number {
  return bytes.readUInt16BE(2);
}

describe("frames", () => {
  it("encodes the three length forms", () => {
    expect([...encodeFrame(0x1, Buffer.from("hi")).subarray(0, 2)]).toEqual([0x81, 2]);
    expect(encodeFrame(0x1, Buffer.alloc(300)).readUInt16BE(2)).toBe(300);
    expect(encodeFrame(0x1, Buffer.alloc(70_000)).readBigUInt64BE(2)).toBe(70_000n);
  });

  it("waits for a whole frame", () => {
    expect(decodeFrame(Buffer.from([0x81]))).toBe("incomplete");
    expect(decodeFrame(Buffer.from([0x81, 0x80 | 126, 0]))).toBe("incomplete");
    expect(decodeFrame(Buffer.from([0x81, 0x80 | 127, 0, 0]))).toBe("incomplete");
    expect(decodeFrame(Buffer.from([0x81, 0x80 | 5, 1, 2, 3, 4, 0]))).toBe("incomplete");
    const sixteen = Buffer.alloc(4);
    sixteen.writeUInt8(0x81, 0);
    sixteen.writeUInt8(0x80 | 126, 1);
    sixteen.writeUInt16BE(0xffff, 2);
    expect(decodeFrame(sixteen)).toBe("incomplete");
  });
});
