import { WS_BEARER_PREFIX, WS_CLOSE, encodeWs, messageOf, type StreamItem } from "briefkasten";
import type { Gateway, StreamSession } from "@briefkasten/server";
import { z } from "zod";
import type { HibernatingSocket, SocketFactory } from "./runtime";

/**
 * The event stream over hibernating WebSockets. The object accepts a subscriber's socket with
 * the Hibernation API, so an idle connection costs nothing: the runtime keeps the socket and
 * answers its `ping` while the object sleeps. The gateway's session (catch-up after `since`,
 * then the live events) lives in memory and is lost when the object hibernates, so each socket
 * carries what reopens it (its request and the last event it got) as its attachment; a woken
 * object reopens every socket's session from there before it handles anything else, and misses
 * nothing still kept.
 *
 * The attachment holds the subscriber's token: the runtime keeps it with the socket, never in
 * storage, and a reopened session checks the token again, so a revoked token is cut off.
 */

/** A refusal while the socket is open: 4000 plus the HTTP status (4401, 4403, 4404). */
const CLOSE_REFUSED = 4000;
/** Close reasons are at most 123 bytes. */
const REASON_BYTES = 123;
const BEARER = "Bearer ";

const Attachment = z.object({
  url: z.string(),
  token: z.string(),
  last: z.string().optional(),
});
type Attachment = z.infer<typeof Attachment>;

/** The bearer token of a stream request: the header, or a `bearer.<token>` subprotocol. */
export function bearerOf(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (header?.startsWith(BEARER) === true) {
    return header.slice(BEARER.length).trim();
  }
  return (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((each) => each.trim())
    .find((each) => each.startsWith(WS_BEARER_PREFIX))
    ?.slice(WS_BEARER_PREFIX.length);
}

/** The request that reopens a socket's session after the last event it got. */
function reopening(attachment: Attachment): Request {
  return new Request(attachment.url, {
    headers: {
      authorization: `${BEARER}${attachment.token}`,
      ...(attachment.last === undefined ? {} : { "last-event-id": attachment.last }),
    },
  });
}

function closeReason(status: number, text: string): string {
  const bytes = new TextEncoder().encode(`${status} ${text}`);
  return new TextDecoder().decode(bytes.subarray(0, REASON_BYTES)).replace(/�$/, "");
}

/** Why the gateway refused a stream, for a close frame: the error code if it says one. */
async function refusalOf(response: Response): Promise<string> {
  const text = await response.text();
  try {
    const body: unknown = JSON.parse(text);
    const error: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, "error") : undefined;
    const code: unknown =
      typeof error === "object" && error !== null ? Reflect.get(error, "code") : error;
    return typeof code === "string" ? code : text;
  } catch {
    return text;
  }
}

export interface SocketsDeps {
  readonly gateway: Gateway;
  readonly factory: SocketFactory;
  /** The object's accepted sockets, and how it accepts one. */
  readonly accept: (socket: HibernatingSocket) => void;
  readonly accepted: () => readonly HibernatingSocket[];
  readonly log: (message: string) => void;
}

export class Sockets {
  private readonly sessions = new Map<HibernatingSocket, StreamSession>();

  constructor(private readonly deps: SocketsDeps) {}

  /** Answers a WebSocket upgrade of the stream: a refusal, or the client's end of a new socket. */
  async open(request: Request): Promise<Response> {
    const opening = await this.deps.gateway.openStream(request);
    if (opening.kind === "refused") {
      return opening.response;
    }
    const { client, server } = this.deps.factory.pair();
    this.deps.accept(server);
    const since =
      new URL(request.url).searchParams.get("since") ?? request.headers.get("last-event-id");
    server.serializeAttachment({
      url: request.url,
      token: bearerOf(request) ?? "",
      ...(since === null || since === "" ? {} : { last: since }),
    } satisfies Attachment);
    this.pump(server, opening.session);
    return this.deps.factory.upgraded(client, opening.protocol);
  }

  /** Reopens the session of every socket the object kept while it slept. */
  async restore(): Promise<void> {
    for (const socket of this.deps.accepted()) {
      const attachment = Attachment.safeParse(socket.deserializeAttachment());
      if (!attachment.success) {
        socket.close(CLOSE_REFUSED + 400, "the socket lost its session");
        continue;
      }
      const opening = await this.deps.gateway.openStream(reopening(attachment.data));
      if (opening.kind === "refused") {
        const { status } = opening.response;
        socket.close(
          CLOSE_REFUSED + status,
          closeReason(status, await refusalOf(opening.response)),
        );
        continue;
      }
      this.pump(socket, opening.session);
    }
  }

  /** The socket closed (or failed): its session ends. */
  closed(socket: HibernatingSocket): void {
    this.sessions.get(socket)?.close();
    this.sessions.delete(socket);
  }

  size(): number {
    return this.sessions.size;
  }

  private pump(socket: HibernatingSocket, session: StreamSession): void {
    this.sessions.set(socket, session);
    const send = async (): Promise<void> => {
      for await (const item of session.items) {
        socket.send(encodeWs(item));
        this.remember(socket, item);
      }
      // The gateway ended the session itself (its tenant suspended or deleted): the socket
      // closes with the reason's code, so the client stops reconnecting.
      const ended = session.ended();
      if (ended !== undefined) {
        this.sessions.delete(socket);
        socket.close(WS_CLOSE[ended], `tenant ${ended}`);
      }
    };
    send().catch((error: unknown) => {
      // A socket that went away while an event was on its way: the session ends.
      this.deps.log(`a stream socket failed: ${messageOf(error)}`);
      this.closed(socket);
    });
  }

  private remember(socket: HibernatingSocket, item: StreamItem): void {
    if (item.kind !== "event") {
      return;
    }
    const attachment = Attachment.safeParse(socket.deserializeAttachment());
    if (attachment.success) {
      socket.serializeAttachment({ ...attachment.data, last: item.event.id } satisfies Attachment);
    }
  }
}
