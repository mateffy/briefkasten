import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { rejectUpgrade } from "@briefkasten/server/node";
import { PROTOCOL_VERSION } from "briefkasten";
import { z } from "zod";
import { CONTROL_PREFIX, Refused, Sessions, sendJson } from "./control";

/**
 * The conformance gateway: one process a test run starts, serving the control API and every
 * session's stream below `/s/<id>/`, so scenarios run in parallel against it.
 */

export interface GatewayOptions {
  /** 0 (the default) picks a free port. */
  readonly port?: number;
  readonly host?: string;
  /** Where the scenarios are; this package's `scenarios/` by default. */
  readonly scenariosDir?: string;
}

export interface RunningGateway {
  readonly url: string;
  /** The protocol version the scenarios and the gateway speak. */
  readonly protocol: string;
  close(): Promise<void>;
}

const Address = z.object({ port: z.number() });

/** A session's part of a path: its id and the path below its base. */
export function sessionPath(pathname: string): { id: string; path: string } | undefined {
  const found = /^\/s\/([^/]+)(\/.*)?$/.exec(pathname);
  return found === null ? undefined : { id: String(found[1]), path: found[2] ?? "/" };
}

export async function startGateway(options: GatewayOptions = {}): Promise<RunningGateway> {
  const host = options.host ?? "127.0.0.1";
  let url = "";
  const sessions = new Sessions(() => url, options.scenariosDir);

  const http = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const target = new URL(String(request.url), url);
    if (target.pathname.startsWith(`${CONTROL_PREFIX}/`)) {
      try {
        await sessions.handle(request, response, target);
      } catch (error) {
        const status = error instanceof Refused ? error.status : 500;
        sendJson(response, status, { error: { code: "conformance", message: String(error) } });
      }
      return;
    }
    const found = sessionPath(target.pathname);
    const session = found === undefined ? undefined : sessions.scripted(found.id);
    if (found === undefined || session === undefined) {
      sendJson(response, 404, { error: { code: "not_found", message: "no session" } });
      return;
    }
    session.wire.request(request, response, target, found.path);
  };

  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const target = new URL(String(request.url), url);
    const found = sessionPath(target.pathname);
    const session = found === undefined ? undefined : sessions.scripted(found.id);
    if (found === undefined || session === undefined) {
      rejectUpgrade(socket, 404, { code: "not_found", message: "no session" });
      return;
    }
    session.wire.upgrade(request, socket, head, target, found.path);
  };

  const server = createServer((request, response) => {
    void http(request, response);
  });
  server.on("upgrade", upgrade);
  await new Promise<void>((resolve) => {
    server.listen(options.port ?? 0, host, resolve);
  });
  url = `http://${host}:${Address.parse(server.address()).port}`;
  return {
    url,
    protocol: PROTOCOL_VERSION,
    close: async () => {
      await sessions.closeAll();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
