import {
  createBriefkastenClient,
  recordOf,
  STREAM_TRANSPORTS,
  type BriefkastenEvent,
  type StreamTransport,
} from "briefkasten";
import type { CommandDef } from "citty";
import { EVENTS } from "./catalog";
import { marks } from "./catalog-delivery";
import { withConnection, type Connection } from "./connect";
import type { Deps } from "./deps";
import { opArgs, runOp, targetFlags, text, cliCommand } from "./ops";
import { guarded } from "./output";

/**
 * `briefkasten events`: the history (an `events.list` call), or with `--follow` new events as
 * they arrive: a remote target's stream, read with the SDK's client like `listen` (SSE or with
 * `--transport websocket` a WebSocket, reconnected with backoff), or on the local target the history read again every
 * second (there is no running gateway to stream from).
 */

const POLL_MS = 1000;

/** The `--transport` a person asked for. */
export function transportOf(value: string | undefined): StreamTransport | undefined {
  if (value === undefined) {
    return undefined;
  }
  const known = STREAM_TRANSPORTS.find((each) => each === value);
  if (known === undefined) {
    throw new Error(`--transport is ${STREAM_TRANSPORTS.join(" or ")}, not ${value}`);
  }
  return known;
}

/** A streamed event as one line. */
/**
 * One event as a line: when, its address, its name, and its marks (test, held, unverified, its
 * outcomes, as far as the event says them). The one format of `events --follow` and `listen`.
 */
export function eventLine(
  event: Pick<BriefkastenEvent, "at" | "project" | "adapter" | "source" | "event"> & {
    readonly target: string | null;
  } & Parameters<typeof marks>[0],
): string {
  return `${event.at} ${event.project}:${event.adapter}:${event.source}:${event.target ?? "-"} ${event.event}${marks(event)}`;
}

export interface FollowOptions {
  readonly project?: string | undefined;
  readonly source?: string | undefined;
  readonly event?: string | undefined;
  readonly json: boolean;
  /** How a remote target's stream is read: `sse` (default) or `websocket`. */
  readonly transport?: StreamTransport | undefined;
}

/** The address glob for `--source` and `--event`: `<project>:<adapter>:<source>:<target>:<event>`. */
export function followFilter(options: FollowOptions): string | undefined {
  if (options.source === undefined && options.event === undefined) {
    return undefined;
  }
  return `*:*:${options.source ?? "*"}:**:${options.event ?? "*"}`;
}

async function followRemote(
  deps: Deps,
  connection: Connection,
  url: string,
  options: FollowOptions,
  signal: AbortSignal,
): Promise<void> {
  const filter = followFilter(options);
  const client = createBriefkastenClient({
    url,
    token: await connection.token(),
    signal,
    fetch: deps.fetch,
    connect: deps.connect,
    sleep: deps.sleep,
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.transport === undefined ? {} : { transport: options.transport }),
    onGap: (since) => {
      deps.io.err(`(events after ${since} were missed: the gateway no longer had them)`);
    },
  });
  for await (const { event } of client.listen(...(filter === undefined ? [] : [filter]))) {
    deps.io.out(options.json ? JSON.stringify(event) : eventLine(event));
  }
}

async function followLocal(
  deps: Deps,
  connection: Connection,
  options: FollowOptions,
  signal: AbortSignal,
): Promise<void> {
  const query = {
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.source === undefined ? {} : { source: options.source }),
    ...(options.event === undefined ? {} : { event: options.event }),
  };
  const first = await connection.caller.call("events.list", { ...query, limit: 1 });
  let since = first.events[0]?.id;
  while (!signal.aborted) {
    await deps.sleep(POLL_MS);
    const page = await connection.caller.call("events.list", {
      ...query,
      limit: 200,
      ...(since === undefined ? {} : { since }),
    });
    for (const event of page.events.toReversed()) {
      since = event.id;
      deps.io.out(options.json ? JSON.stringify(event) : eventLine(event));
    }
  }
}

/** Prints new events until the person stops it. */
export async function follow(
  deps: Deps,
  connection: Connection,
  options: FollowOptions,
): Promise<void> {
  const signal = deps.stopped();
  if (connection.target.kind === "remote") {
    await followRemote(deps, connection, connection.target.url, options, signal);
    return;
  }
  await followLocal(deps, connection, options, signal);
}

export function eventsCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "events", description: EVENTS.description },
    args: {
      ...opArgs(EVENTS),
      follow: { type: "boolean", description: "Print new events as they arrive" },
      transport: {
        type: "string",
        description:
          "How --follow streams: sse (default), websocket, or auto (a WebSocket, else SSE)",
      },
    },
    run: async ({ args, rawArgs }) => {
      const record = recordOf(args);
      if (record["follow"] !== true) {
        await runOp(deps, EVENTS, record, rawArgs);
        return;
      }
      const json = record["json"] === true;
      await guarded(deps.io, json, async () => {
        const options: FollowOptions = {
          project: text(record, "project"),
          source: text(record, "source"),
          event: text(record, "event"),
          json,
          transport: transportOf(text(record, "transport")),
        };
        await withConnection(deps, targetFlags(record), (connection) =>
          follow(deps, connection, options),
        );
      });
    },
  });
}
