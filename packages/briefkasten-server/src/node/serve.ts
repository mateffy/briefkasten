import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Readable, type Duplex } from "node:stream";
import { messageOf } from "briefkasten";
import { z } from "zod";

const TcpAddress = z.object({ port: z.number(), address: z.string() });

export interface RunningServer {
  readonly port: number;
  /** The address the listener is bound to, e.g. `::`, `0.0.0.0` or `100.64.0.1`. */
  readonly host: string;
  close(): Promise<void>;
}

export interface ServeNodeOptions {
  readonly port: number;
  /** Interface to bind. Default: all interfaces, as node:http does. */
  readonly hostname?: string;
  /** Takes a connection that asks to upgrade (a WebSocket); without it, upgrades are refused. */
  readonly upgrade?: (message: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

/** Node requires `duplex: "half"` when the body is a stream. */
interface NodeRequestInit extends RequestInit {
  duplex: "half";
}

const BODILESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
const HTTP_INTERNAL_ERROR = 500;

/** A Node request as a fetch Request. */
export function toRequest(message: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers)) {
    if (typeof value === "string") {
      headers.set(name, value);
    } else if (Array.isArray(value)) {
      headers.set(name, value.join(", "));
    }
  }
  const method = message.method ?? "GET";
  const init: NodeRequestInit = { method, headers, duplex: "half" };
  if (!BODILESS_METHODS.has(method)) {
    init.body = Readable.toWeb(message);
  }
  return new Request(`http://localhost${message.url ?? "/"}`, init);
}

async function writeResponse(response: Response, message: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  message.writeHead(response.status, headers);
  if (response.body === null) {
    message.end();
    return;
  }
  // Send the status line now: a stream (SSE) may not produce its first chunk for a while,
  // and a client should know at once that it is connected.
  message.flushHeaders();
  const reader = response.body.getReader();
  try {
    while (!message.destroyed) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      message.write(value);
    }
  } catch {
    // Client disconnected mid-stream; nothing left to do.
  } finally {
    message.end();
  }
}

/**
 * Serves a fetch-style handler over node:http. Returns the bound port
 * (pass 0 for an ephemeral port), the bound address, and a close function.
 */
export async function serveNode(
  handler: (request: Request) => Promise<Response>,
  options: ServeNodeOptions,
): Promise<RunningServer> {
  const server: Server = createHttpServer((message, response) => {
    handler(toRequest(message)).then(
      (result) => writeResponse(result, response),
      (error: unknown) => {
        response.writeHead(HTTP_INTERNAL_ERROR);
        response.end(messageOf(error));
      },
    );
  });
  /** Upgraded connections (WebSockets): the server no longer tracks them, so close does. */
  const upgraded = new Set<Duplex>();
  server.on("upgrade", (message: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (options.upgrade === undefined) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    options.upgrade(message, socket, head);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const listening = (): void => {
      server.off("error", reject);
      resolve();
    };
    if (options.hostname === undefined) {
      server.listen(options.port, listening);
    } else {
      server.listen(options.port, options.hostname, listening);
    }
  });
  // A TCP listener's address: its port (the one given, or the one the system chose) and host.
  const bound = TcpAddress.parse(server.address());
  return {
    port: bound.port,
    host: bound.address,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        for (const socket of upgraded) {
          socket.destroy();
        }
        server.closeAllConnections();
        server.close((error) => {
          if (error === undefined) {
            resolve();
            return;
          }
          reject(error);
        });
      });
    },
  };
}
