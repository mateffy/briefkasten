import {
  configSubscriber,
  BriefkastenError,
  createBriefkastenClient,
  exitFailure,
  instanceId,
  loadConfigFile,
  messageOf,
  recordOf,
  runForEvent,
  type BriefkastenEvent,
  type Delivered,
} from "briefkasten";
import type { CommandDef } from "citty";
import { z } from "zod";
import {
  credentialsOf,
  givenToken,
  tokenSource,
  withConnection,
  type TargetFlags,
} from "./connect";
import type { Deps } from "./deps";
import { eventLine, transportOf } from "./events";
import { TARGET_ARGS, targetFlags, text, cliCommand } from "./ops";
import { readJson, writeJson } from "./files";
import { forwardEvent, forwardSummary } from "./forward";
import { forwardingFromFlags, type Forwarding } from "./forward-targets";
import { guarded, type Notice } from "./output";
import { resolveTarget } from "./targets";
import { countOf, durationOf, sinceOf, type Since } from "./values";

/**
 * `briefkasten listen`: streams events, printing them or running a command for each. It can
 * start in the past (`--since`), stop after some events (`--once`, `--count`) or after a while
 * (`--timeout`, exit 124), and says on standard error once it is connected, so a caller knows
 * from when on nothing is missed.
 *
 * With `--ack` it takes part in delivery receipts: an event is `done` once printed, or once its
 * `--exec` command exits 0; any other exit is `failed`, with the exit code and the tail of its
 * stderr. A subscriber with receipts refuses a listener without `--ack`.
 *
 * With `--forward-to` or a forwards file it is a proxy: each event is POSTed to HTTP targets
 * (`./forward.ts`) instead of printed, receipts are on unless `--no-ack`, the file is read again
 * when it changes, and the run ends with a summary line. `--cursor` keeps the last event's id in
 * a file, so a restart resumes after it.
 *
 * Standard output carries only the events (one JSON object per line, or one text line each).
 * Standard error carries the status lines: with the JSON format each is a JSON object with a
 * `type` (`ready`, `gap`, `error`, `timeout`; and `forward`, `dead`, `reload`, `summary` when
 * forwarding), with the text format a `briefkasten: …` line.
 */

/** The exit code of a listener whose `--timeout` ran out, as `timeout(1)` has it. */
export const TIMED_OUT = 124;

/**
 * The `since` that replays everything a gateway keeps: an id no gateway has, which it answers
 * with a gap (no news here) and then its oldest event on.
 */
export const BEFORE_EVERYTHING = "0";

/** How many events one page of the history holds, when `--since` looks for a moment. */
const PAGE = 200;

/** Where to stream from and with which token: the target's URL, or the local config's gateway. */
export async function streamEndpoint(
  deps: Deps,
  flags: TargetFlags,
  server: string | undefined,
): Promise<{ readonly url: string; readonly token: string | undefined }> {
  const target = await resolveTarget({
    env: deps.env,
    home: deps.home,
    cwd: deps.cwd,
    flag: flags.target,
    config: flags.config,
  });
  const given = givenToken(deps, flags.token);
  if (target.kind === "remote") {
    const token = await tokenSource(deps, target.url, given, credentialsOf(deps))();
    return { url: server ?? target.url, token };
  }
  const { document } = await loadConfigFile(target.config);
  return {
    url: server ?? document.server.publicUrl ?? `http://localhost:${document.server.port}`,
    token: given ?? configSubscriber(document)?.token,
  };
}

/**
 * The event id a stream resumes after, so it starts at `--since`: the id given, or for a moment
 * the newest event before it in the target's history (`events.list`, newest first). When the
 * whole history is newer, it replays everything kept.
 */
export async function startOf(deps: Deps, flags: TargetFlags, since: Since): Promise<string> {
  if (since.kind === "id") {
    return since.id;
  }
  try {
    return await withConnection(deps, flags, async ({ caller }) => {
      let before: string | undefined;
      for (;;) {
        const page = await caller.call("events.list", {
          limit: PAGE,
          ...(before === undefined ? {} : { before }),
        });
        const older = page.events.find((event) => Date.parse(event.at) < since.at);
        if (older !== undefined) {
          return older.id;
        }
        if (page.next === null) {
          return BEFORE_EVERYTHING;
        }
        before = page.next;
      }
    });
  } catch (error) {
    if (
      error instanceof BriefkastenError &&
      (error.code === "unauthorized" || error.code === "forbidden")
    ) {
      throw new Error(
        `--since with a time reads the event history, which needs a sign-in or a management token (${error.message}); with a subscriber token, pass an event id`,
        { cause: error },
      );
    }
    throw error;
  }
}

export interface ListenOptions {
  readonly url: string;
  readonly token: string | undefined;
  readonly filters: readonly string[];
  readonly project?: string | undefined;
  readonly transport?: ReturnType<typeof transportOf>;
  /** The event id to resume after. */
  readonly since?: string | undefined;
  /** Stop after this many events. */
  readonly count?: number | undefined;
  /** Stop after this long, with exit code 124. */
  readonly timeoutMs?: number | undefined;
  readonly exec?: string | undefined;
  /** Text lines instead of JSON. */
  readonly plain: boolean;
  /** Take part in delivery receipts (`--ack`). */
  readonly ack?: boolean | undefined;
  /** This listener's instance id (`--instance`, `BRIEFKASTEN_INSTANCE`). */
  readonly instance?: string | undefined;
  /** A lower prefetch than the subscriber's (`--prefetch`; 1 with `--once` or `--count`). */
  readonly prefetch?: number | undefined;
  /** Forward the events to HTTP targets instead of printing them (`--forward-to`). */
  readonly forwarding?: Forwarding | undefined;
  /** A file the last handled event's id is kept in (`--cursor`). */
  readonly cursor?: string | undefined;
}

/** What a cursor file holds: the id of the last event the listener handled. */
const CursorFile = z.strictObject({ since: z.string().min(1) });

/** The event id a cursor file says to resume after; nothing when there is no such file yet. */
export async function cursorOf(path: string): Promise<string | undefined> {
  const value = await readJson(path).catch((error: unknown) => {
    throw new Error(`${path}: not JSON`, { cause: error });
  });
  if (value === undefined) {
    return undefined;
  }
  const parsed = CursorFile.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${path}: not a cursor file: it holds { "since": "<event id>" }`);
  }
  return parsed.data.since;
}

/** Streams events until the count is reached, the time runs out, or the person stops it. */
export async function listen(deps: Deps, options: ListenOptions): Promise<void> {
  const notice: Notice = (type, words, fields = {}) => {
    deps.io.err(options.plain ? `briefkasten: ${words}` : JSON.stringify({ type, ...fields }));
  };
  const timer = options.timeoutMs === undefined ? undefined : deps.timeout(options.timeoutMs);
  const signal = timer === undefined ? deps.stopped() : AbortSignal.any([deps.stopped(), timer]);
  let ready = false;
  const client = createBriefkastenClient({
    url: options.url,
    token: options.token,
    signal,
    fetch: deps.fetch,
    connect: deps.connect,
    sleep: deps.sleep,
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.transport === undefined ? {} : { transport: options.transport }),
    ...(options.since === undefined ? {} : { since: options.since }),
    receipts: options.ack === true,
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    ...(options.prefetch === undefined ? {} : { prefetch: options.prefetch }),
    onOpen: () => {
      if (!ready) {
        ready = true;
        notice("ready", `listening on ${options.url}`, { url: options.url });
      }
    },
    onGap: (since) => {
      if (since !== BEFORE_EVERYTHING) {
        notice("gap", `events after ${since} were missed: the gateway no longer had them`, {
          since,
        });
      }
    },
    onError: (error) => {
      notice("error", `the stream failed (${messageOf(error)}); trying again`, {
        message: messageOf(error),
      });
    },
  });
  const { forwarding, cursor } = options;
  const watched = forwarding?.watched;
  const unwatch =
    watched === undefined
      ? undefined
      : deps.watch(watched.path, () => {
          void watched.reload(notice);
        });
  let seen = 0;
  try {
    for await (const delivered of client.listen(...options.filters)) {
      await handle(deps, delivered, options, notice);
      if (cursor !== undefined) {
        await writeJson(cursor, { since: delivered.event.id }, CURSOR_MODE);
      }
      seen += 1;
      if (options.count !== undefined && seen >= options.count) {
        return;
      }
    }
  } finally {
    unwatch?.();
    if (forwarding !== undefined) {
      forwardSummary(forwarding, notice);
    }
  }
  if (timer?.aborted === true) {
    notice("timeout", `no more events within --timeout (${String(seen)} seen)`, { seen });
    deps.io.exit(TIMED_OUT);
  }
}

/** A cursor file's mode: only its owner reads it. */
const CURSOR_MODE = 0o600;

export function listenCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: {
      name: "listen",
      description:
        "Stream events, run a command for each, or forward them to HTTP targets. Without --exec or --forward-to, events go to stdout; status lines (ready, gap, error, timeout, forward) to stderr",
    },
    args: {
      ...TARGET_ARGS,
      filter: {
        type: "string",
        description:
          "Patterns, comma-separated: source:event (github:pull_request.*) or the full address project:adapter:source:target:event",
      },
      project: { type: "string", description: "Only this project's events" },
      format: {
        type: "string",
        description: "json (default: one event per line, JSON status lines on stderr) or text",
      },
      server: { type: "string", description: "The gateway's URL (overrides the target's)" },
      exec: { type: "string", description: "A shell command to run per event (BRIEFKASTEN_* env)" },
      since: {
        type: "string",
        description:
          "Start in the past: after an event id, a duration back (10m, 2h) or a time (ISO 8601); then live, with no gap",
      },
      once: { type: "boolean", description: "Stop after the first event (--count 1)" },
      count: { type: "string", description: "Stop after this many events" },
      timeout: {
        type: "string",
        description: "Stop after this long (30s, 10m, 2h) with exit code 124",
      },
      transport: {
        type: "string",
        description: "sse (default; auto with --ack), websocket, or auto (a WebSocket, else SSE)",
      },
      ack: {
        type: "boolean",
        description:
          "Send delivery receipts: done once printed, once --exec exits 0 or once every forward answered 2xx; failed (with why) otherwise. On by default when forwarding",
        negativeDescription:
          "When forwarding, send no receipts: retry a failed forward here a few times, then drop it (at most once)",
      },
      instance: {
        type: "string",
        description:
          "This listener's instance id, stable across restarts (default BRIEFKASTEN_INSTANCE, else the gateway names one)",
      },
      prefetch: {
        type: "string",
        description: "At most this many events in flight (lower than the subscriber's)",
      },
      cursor: {
        type: "string",
        description:
          "A file that keeps the last handled event's id: a restart resumes after it (instead of --since)",
      },
      "forward-to": {
        type: "string",
        description:
          "POST each event to this URL instead of printing it, signed per Standard Webhooks (implies --ack)",
      },
      "forwards-file": {
        type: "string",
        description: "The forwards file (default: ./briefkasten.forward.json when it is there)",
      },
      forwards: {
        type: "boolean",
        default: true,
        description: "Forward to the targets in ./briefkasten.forward.json when it is there",
        negativeDescription: "Leave out a ./briefkasten.forward.json that is there",
      },
      as: {
        type: "string",
        description:
          "standard-webhooks (default: a signed push-shaped delivery) or raw (the event, unsigned)",
      },
      sign: {
        type: "string",
        description:
          "The whsec_ secret a standard-webhooks forward is signed with (default BRIEFKASTEN_FORWARD_SECRET, else a new one, printed once)",
      },
      "forward-timeout": {
        type: "string",
        description: "How long one forwarded request may take (30s, default; at most 1h)",
      },
      "allow-private": {
        type: "boolean",
        description:
          "Allow a forward to a private, tailnet or link-local target (default: loopback or public only)",
      },
      verbose: {
        type: "boolean",
        description: "One line per attempt, with the URL and the answer",
      },
      quiet: { type: "boolean", description: "No per-forward line: only errors and a gap" },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      await guarded(deps.io, false, async () => {
        const flags = targetFlags(record);
        const endpoint = await streamEndpoint(deps, flags, text(record, "server"));
        if (endpoint.token === undefined) {
          throw new Error("no token: pass --token, set BRIEFKASTEN_TOKEN, or sign in");
        }
        const counted = countOf(text(record, "count"), "count", "events");
        if (record["once"] === true && counted !== undefined && counted !== 1) {
          throw new Error("--once is --count 1: give one of them");
        }
        const timeout = text(record, "timeout");
        const given = text(record, "since");
        const cursor = text(record, "cursor");
        if (given !== undefined && cursor !== undefined) {
          throw new Error("--since and --cursor both say where to start: give one");
        }
        const forwarding = await forwardingFromFlags(deps, record);
        // Forwarding takes part in receipts unless --no-ack: a 2xx is what makes an event done.
        const ack = forwarding === undefined ? record["ack"] === true : !forwarding.noAck;
        const count = counted ?? (record["once"] === true ? 1 : undefined);
        const instance = instanceId(text(record, "instance"), deps.env);
        const prefetch = countOf(text(record, "prefetch"), "prefetch", "events");
        await listen(deps, {
          url: endpoint.url,
          token: endpoint.token,
          filters: (text(record, "filter") ?? "")
            .split(",")
            .map((each) => each.trim())
            .filter((each) => each !== ""),
          project: text(record, "project"),
          transport: transportOf(text(record, "transport") ?? (ack ? "auto" : undefined)),
          since:
            given === undefined
              ? cursor === undefined
                ? undefined
                : await cursorOf(cursor)
              : await startOf(deps, flags, sinceOf(given, deps.now())),
          count,
          timeoutMs: timeout === undefined ? undefined : durationOf(timeout, "timeout"),
          exec: text(record, "exec"),
          plain: text(record, "format") === "text",
          ack,
          forwarding,
          cursor,
          instance,
          // With --ack, a listener that stops after some events takes one at a time: none is
          // left to time out. Without it the stream is as it always was.
          prefetch: prefetch ?? (ack && count !== undefined ? 1 : undefined),
        });
      });
    },
  });
}

/** Prints an event or runs the command for it; with `--ack`, the outcome is its receipt. */
async function handle(
  deps: Deps,
  delivered: Delivered<BriefkastenEvent>,
  options: Pick<ListenOptions, "exec" | "plain" | "forwarding">,
  notice: Notice,
): Promise<void> {
  const { event } = delivered;
  if (options.forwarding !== undefined) {
    await forwardEvent(deps, options.forwarding, delivered, notice);
    return;
  }
  const command = options.exec;
  if (command === undefined) {
    deps.io.out(options.plain ? eventLine(event) : JSON.stringify(event));
    delivered.ack();
    return;
  }
  // A revoked or expired delivery stops its command.
  const result = await runForEvent(command, event, { signal: delivered.signal });
  const fields = { event: event.id, name: event.event, exitCode: result.exitCode };
  if (result.ok) {
    notice("exec", `ran "${command}" for ${event.event} (exit 0)`, fields);
    delivered.ack();
  } else {
    const output = result.stderr || result.stdout;
    notice(
      "exec",
      `"${command}" failed (exit ${String(result.exitCode)}) for ${event.event}: ${output}`,
      { ...fields, output },
    );
    delivered.nack({ error: exitFailure(`"${command}"`, result.exitCode, output) });
  }
}
