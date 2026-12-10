import type { ServerResponse } from "node:http";
import { SSE_HEARTBEAT, encodeSse } from "briefkasten";
import { dropSocket, type Connection, type Outgoing } from "./session";

/** The headers of a stream answered over SSE: the gateway's (`@briefkasten/server`'s `sseResponse`). */
export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

/** A frame of an outgoing message, as the gateway frames it (`encodeSse`). */
export function sseFrame(outgoing: Outgoing): string {
  if ("item" in outgoing) {
    return encodeSse(outgoing.item);
  }
  return "raw" in outgoing ? `data: ${outgoing.raw}\n\n` : SSE_HEARTBEAT;
}

/** An SSE stream on an HTTP answer: the status line goes at once, frames as they are sent. */
export function sseConnection(response: ServerResponse): Connection {
  response.writeHead(200, SSE_HEADERS);
  response.flushHeaders();
  let open = true;
  // The last frame written, settled once the answer handed it to the socket: a drop waits for it.
  // An answer can hold a frame itself (its socket not ready yet), where the socket's own buffer
  // does not show it, and a FIN before it reached the socket left the client with nothing.
  let written: Promise<void> = Promise.resolve();
  const ended = new Promise<void>((resolve) => {
    response.once("close", () => {
      open = false;
      resolve();
    });
  });
  return {
    transport: "sse",
    send: (outgoing) => {
      if (open) {
        written = new Promise((resolve) => {
          response.write(sseFrame(outgoing), () => {
            resolve();
          });
        });
      }
    },
    close: () => {
      response.end();
    },
    closeFrame: () => {
      response.end();
    },
    drop: () => {
      void written.then(() => dropSocket(response.req.socket));
    },
    ended,
    isOpen: () => open,
  };
}
