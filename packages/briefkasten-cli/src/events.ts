import {
  matchesFilters,
  recordOf,
  STREAM_PATH,
  STREAM_TRANSPORTS,
  streamItems,
  type BriefkastenEvent,
  type StreamTransport,
} from "briefkasten";
import type { CommandDef } from "citty";
import { EVENTS, marks } from "./catalog";
import { withConnection, type Connection } from "./connect";
import type { Deps } from "./deps";
import { opArgs, runOp, targetFlags, text, cliCommand } from "./ops";
import { guarded } from "./output";

/**
 * `briefkasten events`: the history (an `events.list` call), or with `--follow` new events as
 * they arrive: a remote target's stream (`/api/v1/stream`, SSE or with `--transport websocket` a
 * WebSocket, reconnected with backoff), or on the local target the history read again every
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
export function eventLine(event: BriefkastenEvent): string {
  return `${event.at} ${event.project}:${event.adapter}:${event.source}:${event.target} ${event.event}${event.test === true ? " (test)" : ""}`;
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
  const stream = new URL(`${url}${STREAM_PATH}`);
  const filter = followFilter(options);
  if (filter !== undefined) {
    stream.searchParams.set("filter", filter);
  }
  if (options.project !== undefined) {
    stream.searchParams.set("project", options.project);
  }
  const items = streamItems({
    url: stream.toString(),
    token: await connection.token(),
    transport: options.transport,
    signal,
    fetch: deps.fetch,
    connect: deps.connect,
    sleep: deps.sleep,
  });
  for await (const item of items) {
    if (item.kind === "gap") {
      deps.io.err(`(events after ${item.since} were missed: the gateway no longer had them)`);
    } else if (filter === undefined || matchesFilters([filter], item.event)) {
      // Filtered here too, for a target whose stream does not filter.
      deps.io.out(options.json ? JSON.stringify(item.event) : eventLine(item.event));
    }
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
      const line = `${event.at} ${event.project}:${event.adapter}:${event.source}:${event.target ?? "-"} ${event.event}${marks(event)}`;
      deps.io.out(options.json ? JSON.stringify(event) : line);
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
