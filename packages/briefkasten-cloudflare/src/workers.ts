import type { HibernatingSocket, SocketFactory } from "./runtime";

/**
 * The socket factory over the Workers runtime's globals: `WebSocketPair`, a `Response` with a
 * `webSocket`, and `WebSocketRequestResponsePair` for the ping the runtime answers itself.
 */

const SWITCHING_PROTOCOLS = 101;

type Constructor = new (...args: readonly string[]) => object;

function isConstructor(value: unknown): value is Constructor {
  return typeof value === "function";
}

function global(name: string): Constructor {
  const value: unknown = Reflect.get(globalThis, name);
  if (!isConstructor(value)) {
    throw new Error(`${name} is missing: this runs on the Workers runtime only`);
  }
  return value;
}

function isSocket(value: unknown): value is HibernatingSocket {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "send") === "function" &&
    typeof Reflect.get(value, "serializeAttachment") === "function"
  );
}

export const workersSockets: SocketFactory = {
  pair() {
    const pair = new (global("WebSocketPair"))();
    const client: unknown = Reflect.get(pair, 0);
    const server: unknown = Reflect.get(pair, 1);
    if (!isSocket(server)) {
      throw new Error("WebSocketPair gave no server socket");
    }
    return { client, server };
  },
  upgraded(client, protocol) {
    const init = {
      status: SWITCHING_PROTOCOLS,
      webSocket: client,
      headers: protocol === undefined ? {} : { "sec-websocket-protocol": protocol },
    };
    return new Response(null, init);
  },
  autoResponse(request, response) {
    return new (global("WebSocketRequestResponsePair"))(request, response);
  },
};
