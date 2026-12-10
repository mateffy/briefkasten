import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { bearerOf } from "@briefkasten/server";
import {
  ReceiptsPost,
  WS_BEARER_PREFIX,
  WS_PING,
  WS_PONG,
  WS_PROTOCOL,
  decodeClientMessage,
  type ClientMessage,
  type StreamItem,
} from "briefkasten";
import { match } from "./matchers";
import type { ClientSpec, Scenario, Transport } from "./scenario";
import { OP_PING, webSocketConnection } from "./websocket";

/** What the gateway sends on a connection: a protocol item, a raw frame, or a heartbeat. */
export type Outgoing =
  | { readonly item: StreamItem }
  | { readonly raw: string }
  | { readonly heartbeat: true };

/** One accepted stream connection, over either transport, as the script drives it. */
export interface Connection {
  readonly transport: Transport;
  send(outgoing: Outgoing): void;
  /** A WebSocket closes with the code (default 1000); an SSE body just ends. */
  close(code?: number): void;
  /**
   * A WebSocket's close frame, with the TCP connection kept for `holdMs` (the client's own close
   * frame unread): the client knows the socket is closing, and cannot send on it, for that long.
   * An SSE body just ends.
   */
  closeFrame(code: number, holdMs: number): void;
  /**
   * The TCP connection goes, with no close of either transport: once what was sent left (so the
   * client reads it all), a FIN, and the socket is destroyed.
   */
  drop(): void;
  /** Resolves once the connection is gone, whoever ended it. */
  readonly ended: Promise<void>;
  isOpen(): boolean;
}

/** Where a run went wrong: the step (or `observe`), what it expected and what it got. */
export interface Failure {
  readonly step: string;
  readonly expected: unknown;
  readonly got: unknown;
}

/** What a runner reports of the app's side: what it saw, in order, and the totals. */
export interface Report {
  readonly observations: readonly unknown[];
  readonly summary?: { readonly maxConcurrent?: number | undefined } | undefined;
}

export interface Result {
  readonly ok: boolean;
  readonly failures: readonly Failure[];
  /** What happened on the wire, line by line, with the time since the session began. */
  readonly transcript: readonly string[];
}

/** What the control API needs of a session, scripted or live. */
export interface Session {
  readonly id: string;
  /** The base URL the client is given. */
  readonly url: string;
  readonly token: string;
  /** The client as the runner makes it, placeholders filled in. */
  readonly client: ClientSpec;
  /** Waits until the script ran to its end, at most `ms`; answers whether it did. */
  scriptEnded(ms: number): Promise<boolean>;
  /** Compares the app's side with the scenario, once the script ended (at most `ms`). */
  result(report: Report, ms: number): Promise<Result>;
  close(): Promise<void>;
}

/**
 * How long a dropped connection's socket may stay open after its FIN before it is destroyed: the
 * client closes it once it has read what was sent. A destroy sends a reset, and a client that had
 * not read yet (a busy event loop) loses what it had received, so this is only the fallback for
 * a client that never closes; at 1 s a loaded CI runner lost whole batches.
 */
const DROP_MS = 10_000;

/**
 * Drops a connection's TCP socket once what was written left: see `Connection.drop`. `end` sends
 * the FIN after everything already written to the socket, so nothing has to wait for a drain.
 */
export function dropSocket(socket: Duplex): void {
  socket.end();
  setTimeout(() => socket.destroy(), DROP_MS).unref();
}

/** A queue a step waits on, with a deadline. */
export class Queue<T> {
  private readonly items: T[] = [];
  private waiter: (() => void) | undefined;

  push(item: T): void {
    this.items.push(item);
    this.waiter?.();
  }

  get size(): number {
    return this.items.length;
  }

  /** Takes every item that waits. */
  drain(): T[] {
    return this.items.splice(0);
  }

  /** The next item, or undefined when none came within `ms`. */
  async next(ms: number): Promise<T | undefined> {
    const deadline = Date.now() + ms;
    for (;;) {
      const item = this.items.shift();
      if (item !== undefined) {
        return item;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        return undefined;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiter = (): void => {
          clearTimeout(timer);
          this.waiter = undefined;
          resolve();
        };
      });
    }
  }
}

/** A connection attempt: an HTTP GET of the stream (SSE, or a probe) or a WebSocket upgrade. */
export type Attempt = {
  readonly at: number;
  readonly request: IncomingMessage;
  /** The path below the session's base. */
  readonly path: string;
  readonly query: Readonly<Record<string, string | readonly string[]>>;
  readonly bearer: string | undefined;
} & (
  | { readonly kind: "http"; readonly response: ServerResponse }
  | { readonly kind: "upgrade"; readonly socket: Duplex; readonly head: Buffer }
);

/** A message the client sent: over its WebSocket, or in a receipts POST. */
export interface Received {
  readonly at: number;
  readonly message: ClientMessage;
}

/** A query as a scenario compares it: a repeated parameter as an array, others as a string. */
export function queryOf(params: URLSearchParams): Record<string, string | readonly string[]> {
  const query: Record<string, string | readonly string[]> = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    query[key] = values.length === 1 ? String(values[0]) : values;
  }
  return query;
}

/** The headers of a Node request as a fetch `Headers`, for `bearerOf`. */
export function headersOf(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (let index = 0; index + 1 < request.rawHeaders.length; index += 2) {
    headers.append(String(request.rawHeaders[index]), String(request.rawHeaders[index + 1]));
  }
  return headers;
}

/** The bearer token of a request, by either form the gateway reads (`bearerOf`). */
export function bearerOfRequest(request: IncomingMessage): string | undefined {
  return bearerOf(new Request("http://conformance.test/", { headers: headersOf(request) }));
}

/** How a native SDK names itself: `briefkasten-<lang>/<version> (protocol <major.minor>)`. */
export const USER_AGENT = /^briefkasten-[a-z]+\/\d+\.\d+\.\d+\S* \(protocol \d+\.\d+\)$/;

/**
 * Checks a native SDK's `User-Agent` on a request it sent. The TypeScript client sends the
 * platform's own, so it is not checked.
 */
export function checkAgent(
  transcript: Transcript,
  sdk: string,
  agent: string | undefined,
  what: string,
): void {
  if (sdk !== "ts" && (agent === undefined || !USER_AGENT.test(agent))) {
    transcript.fail(what, `User-Agent: briefkasten-${sdk}/<version> (protocol <p>)`, agent);
  }
}

/** A refusal's error body: its code, and its message (or one that names the code). */
export function refusalBody(refusal: {
  readonly code: string;
  readonly message?: string | undefined;
}): { code: string; message: string } {
  return { code: refusal.code, message: refusal.message ?? `refused: ${refusal.code}` };
}

/** Answers a refusal as the gateway does: the code's status and `{ error: { code, message } }`. */
export function refuse(
  response: ServerResponse,
  refusal: {
    readonly status: number;
    readonly code: string;
    readonly message?: string | undefined;
  },
): void {
  const body = JSON.stringify({ error: refusalBody(refusal) });
  response.writeHead(refusal.status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

/** How a result shows a value that is not there. */
export const ABSENT = "(absent)";

const ms = (value: number): string => `+${String(value).padStart(5, " ")}ms`;

/** What a session keeps of a run: its failures, and its transcript. */
export class Transcript {
  readonly failures: Failure[] = [];
  readonly transcript: string[] = [];
  readonly began = Date.now();

  /** Also writes each line to stderr as it happens (`BRIEFKASTEN_CONFORMANCE_TRACE=1`). */
  constructor(private readonly trace = process.env["BRIEFKASTEN_CONFORMANCE_TRACE"] === "1") {}

  log(line: string): void {
    const stamped = `${ms(Date.now() - this.began)} ${line}`;
    this.transcript.push(stamped);
    if (this.trace) {
      process.stderr.write(`${stamped}\n`);
    }
  }

  fail(step: string, expected: unknown, got: unknown): void {
    this.failures.push({ step, expected, got });
    this.log(`✗ ${step}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
  }

  /** The result of a run: these failures and those of the app's side. */
  resultWith(failures: readonly Failure[]): Result {
    // JSON has no undefined: what is not there says so.
    const all = [...this.failures, ...failures].map((each) => ({
      step: each.step,
      expected: each.expected ?? ABSENT,
      got: each.got ?? ABSENT,
    }));
    return { ok: all.length === 0, failures: all, transcript: this.transcript };
  }
}

/**
 * A scripted session: what the conformance gateway holds for one scenario run. It takes the
 * client's requests below its base URL, queues the connection attempts and the client's messages
 * for the script (`script.ts`), and checks what holds on every request whatever the script says:
 * the session's token, the `briefkasten.v1` subprotocol, a native SDK's `User-Agent`, a receipts
 * POST's body and instance, and no WebSocket ping frames.
 */
export class Wire extends Transcript {
  readonly attempts = new Queue<Attempt>();
  readonly messages = new Queue<Received>();
  readonly pings = new Queue<number>();
  connection: Connection | undefined;
  /** When the last connection or attempt ended: a reconnect's wait is measured from it. */
  lastEnded = Date.now();
  /** The instance receipts POSTs must name: the connection's URL's, else its hello's. */
  instance: string | undefined;
  /** The instance the current connection's URL names. */
  named: string | undefined;
  /** The next receipts POST is refused with this. */
  refuseReceipts: { readonly status: number; readonly code: string } | undefined;
  /** The next receipts POST is answered this many milliseconds late (its messages count at once). */
  slowReceipts: number | undefined;
  /** Whether the script still runs: later messages are not queued. */
  running = true;
  private readonly held = new Set<{ destroy(): void }>();

  constructor(
    readonly transport: Transport,
    readonly token: string,
    /** The SDK that runs, as it names itself (`ts`, `python`, `go`, `rust`). */
    readonly sdk: string,
  ) {
    super();
  }

  /** What every request must carry: a native SDK's User-Agent. */
  private checkAgent(request: IncomingMessage, what: string): void {
    checkAgent(this, this.sdk, request.headers["user-agent"], what);
  }

  /** An HTTP request below the session's base: the stream, or its receipts. */
  request(request: IncomingMessage, response: ServerResponse, url: URL, path: string): void {
    this.held.add(response);
    response.once("close", () => this.held.delete(response));
    if (request.method === "POST" && path.endsWith("/stream/receipts")) {
      void this.receipts(request, response);
      return;
    }
    if (request.method === "GET" && path.endsWith("/stream")) {
      this.attempt({ kind: "http", response, request, url, path });
      return;
    }
    refuse(response, { status: 404, code: "not_found", message: `no route ${path}` });
  }

  /** A WebSocket upgrade below the session's base. */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, url: URL, path: string): void {
    this.held.add(socket);
    socket.once("close", () => this.held.delete(socket));
    this.attempt({ kind: "upgrade", socket, head, request, url, path });
  }

  private attempt(
    attempt: { readonly request: IncomingMessage; readonly url: URL; readonly path: string } & (
      | { readonly kind: "http"; readonly response: ServerResponse }
      | { readonly kind: "upgrade"; readonly socket: Duplex; readonly head: Buffer }
    ),
  ): void {
    const { url, request, ...rest } = attempt;
    this.log(`← ${attempt.kind === "http" ? "GET" : "upgrade"} ${attempt.path}${url.search}`);
    this.attempts.push({
      ...rest,
      request,
      at: Date.now(),
      query: queryOf(url.searchParams),
      bearer: bearerOfRequest(request),
    });
  }

  /**
   * What every attempt must carry, checked as a step takes it: the session's token (unless the
   * step expects another), the `briefkasten.v1` subprotocol and nothing but a bearer beside it,
   * and a native SDK's User-Agent.
   */
  checkAttempt(step: string, attempt: Attempt, bearer: unknown): void {
    for (const each of match(bearer ?? this.token, attempt.bearer, "bearer")) {
      this.fail(`${step} ${each.path}`, each.expected, each.got);
    }
    if (attempt.kind === "upgrade") {
      const offered = (attempt.request.headers["sec-websocket-protocol"] ?? "")
        .split(",")
        .map((each) => each.trim());
      if (
        !offered.includes(WS_PROTOCOL) ||
        offered.some((each) => each !== WS_PROTOCOL && !each.startsWith(WS_BEARER_PREFIX))
      ) {
        this.fail(`${step} subprotocols`, `${WS_PROTOCOL}, and at most bearer.<token>`, offered);
      }
    }
    if (attempt.kind === "http" && attempt.request.headers.accept !== "text/event-stream") {
      this.fail(`${step} accept`, "text/event-stream", attempt.request.headers.accept);
    }
    this.checkAgent(attempt.request, `${step} user-agent`);
  }

  /** Opens a WebSocket on an upgrade the script accepts. */
  openWebSocket(attempt: Attempt & { readonly kind: "upgrade" }): Connection {
    return webSocketConnection(attempt.request, attempt.socket, attempt.head, {
      message: (text) => {
        if (text === WS_PING) {
          this.connection?.send({ raw: WS_PONG });
          this.pings.push(Date.now());
          return;
        }
        this.receive(text, "websocket");
      },
      opcode: (opcode) => {
        if (opcode === OP_PING) {
          this.fail("websocket", "the text ping, never a ping frame", "a ping frame");
        }
      },
    });
  }

  /** A client message: queued for the script while it runs. */
  private receive(text: string, via: string): void {
    const message = decodeClientMessage(text);
    if (message === undefined) {
      this.fail(via, "a receipts or extend message", text);
      return;
    }
    this.log(`← ${via} ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`);
    if (this.running) {
      this.messages.push({ at: Date.now(), message });
    }
  }

  /** `POST <stream>/receipts`: an SSE client's messages, each queued as if it came alone. */
  private async receipts(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    this.checkAgent(request, "receipts POST user-agent");
    const bearer = bearerOfRequest(request);
    if (bearer !== this.token) {
      this.fail("receipts POST bearer", this.token, bearer);
      refuse(response, { status: 401, code: "unauthorized" });
      return;
    }
    const refusal = this.refuseReceipts;
    if (refusal !== undefined) {
      this.refuseReceipts = undefined;
      this.log(`→ receipts POST refused ${refusal.status} ${refusal.code}`);
      refuse(response, refusal);
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      body = undefined;
    }
    const parsed = ReceiptsPost.safeParse(body);
    if (!parsed.success) {
      this.fail("receipts POST", "{ instance, messages }", body);
      refuse(response, { status: 400, code: "bad_request" });
      return;
    }
    if (parsed.data.instance !== this.instance) {
      this.fail("receipts POST instance", this.instance, parsed.data.instance);
    }
    for (const message of parsed.data.messages) {
      this.receive(JSON.stringify(message), "POST");
    }
    const slow = this.slowReceipts ?? 0;
    this.slowReceipts = undefined;
    if (slow > 0) {
      this.log(`→ receipts POST answered in ${slow} ms`);
      await new Promise((resolve) => setTimeout(resolve, slow));
    }
    response.writeHead(204).end();
  }

  /** Ends whatever the session still holds: the connection, attempts, the answers. */
  close(): void {
    this.running = false;
    this.connection?.drop();
    for (const each of this.held) {
      each.destroy();
    }
    this.held.clear();
  }
}

/** Compares what the app saw with the scenario's `observe` and `summary`. */
export function compareReport(scenario: Scenario, report: Report): Failure[] {
  const failures = match(scenario.observe, report.observations, "observe").map((each) => ({
    step: each.path,
    expected: each.expected,
    got: each.got,
  }));
  const max = scenario.summary?.maxConcurrent;
  if (max !== undefined && report.summary?.maxConcurrent !== max) {
    failures.push({
      step: "summary.maxConcurrent",
      expected: max,
      got: report.summary?.maxConcurrent,
    });
  }
  return failures;
}
