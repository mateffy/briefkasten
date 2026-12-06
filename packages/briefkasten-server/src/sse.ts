import { SSE_HEARTBEAT, encodeSse } from "briefkasten";
import { HTTP_OK } from "./http";
import type { StreamSession } from "./stream";

/** A comment line every 25 seconds keeps proxies from closing an idle stream. */
const HEARTBEAT_MS = 25_000;

/** A session as Server-Sent Events: its items as frames, until either side ends it. */
export function sseResponse(session: StreamSession): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start: async (controller): Promise<void> => {
      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(SSE_HEARTBEAT));
        } catch {
          // Closed between beats; the finally below cleans up.
        }
      }, HEARTBEAT_MS);
      try {
        for await (const item of session.items) {
          controller.enqueue(encoder.encode(encodeSse(item)));
        }
      } finally {
        clearInterval(heartbeat);
        session.close();
        try {
          controller.close();
        } catch {
          // Already closed by the reader.
        }
      }
    },
    cancel: (): void => {
      session.close();
    },
  });
  return new Response(stream, {
    status: HTTP_OK,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
