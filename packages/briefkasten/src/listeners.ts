import { z } from "zod";
import type { ActionCaller } from "./adapter";
import { ConfigError, zodErrorSummary } from "./errors";
import { eventAddress, type BriefkastenEvent } from "./events";
import { runForEvent, type RunOptions, type RunResult } from "./exec";
import { compileFilters, matchesAny } from "./glob";
import { messageOf } from "./messages";

/**
 * Declarative listeners: a glob (or several) over `project:adapter:source:target:event`
 * plus either a command to execute (`exec`) or a TS callback (`run`). Both
 * forms are the same engine — `exec` is sugar for `run: (ctx) => ctx.run(exec)`
 * — so matching, concurrency, timeouts, logging and shutdown behave alike.
 */

export type ListenerConcurrency = "queue" | "drop" | "parallel";
export type ListenerLogLevel = "info" | "warn" | "error";

export interface ListenerLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/**
 * The helper bundle injected into listener callbacks (and into
 * `app.on` / `app.hook` / `app.source` handlers): run subprocesses, call
 * adapter actions, log, and observe cancellation.
 */
export interface ListenerContext<Body = unknown> {
  readonly event: BriefkastenEvent & { readonly body: Body };
  /** Subprocess helper: argv (no shell) or a shell string. */
  readonly run: (command: string | readonly string[], options?: RunOptions) => Promise<RunResult>;
  /** Typed action clients for every source in the config. */
  readonly adapters: Readonly<Record<string, ActionCaller>>;
  readonly log: ListenerLogger;
  /** Aborted on listener timeout or worker shutdown. */
  readonly signal: AbortSignal;
  readonly listener: { readonly name: string };
}

export type ListenerHandler<Body = unknown> = (
  context: ListenerContext<Body>,
) => void | Promise<void>;

export interface ListenerDefinition<Body = unknown> {
  /** Unique name; used in logs, `--only`, and error messages. */
  readonly name: string;
  /** Glob(s) matched against `project:adapter:source:target:event`. */
  readonly on: string | readonly string[];
  /** Command form: string runs through a shell, array is argv (no shell). */
  readonly exec?: string | readonly string[];
  /** Callback form: receives the injected {@link ListenerContext}. */
  readonly run?: ListenerHandler<Body>;
  /** Extra environment for the subprocess (BRIEFKASTEN_* is always added). */
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  /** Default `queue`: events run one after another, in order. */
  readonly concurrency?: ListenerConcurrency;
  /** Disabled listeners stay declared but never run. Default true. */
  readonly enabled?: boolean;
  /** Restrict to one event name; set by `app.listener(source, event, …)`. */
  readonly event?: string;
}

/**
 * Factory for one declarative listener. The address names the adapter and
 * event (`"github:issues"` → glob `*:github:**` + event filter) or is a
 * full glob (`"*:github:**"`). `name` defaults to the address.
 *
 *   listen("github:issues", { run: issueAgent })
 *   listen("github:push", { exec: "deploy.sh", timeoutMs: 300_000 })
 *   listen("acme-shop:github:**", { run: auditAcme })
 */
export function listen(
  address: string | readonly string[],
  definition: Omit<ListenerDefinition, "name" | "on"> & { readonly name?: string },
): ListenerDefinition {
  const addresses = typeof address === "string" ? [address] : address;
  const first = addresses[0];
  const split = first === undefined ? undefined : splitAddress(first);
  const eventName = split?.event;
  return {
    ...definition,
    name: definition.name ?? addresses.join("|"),
    on: eventName === undefined ? address : `*:${split?.source ?? "*"}:**`,
    ...(eventName === undefined ? {} : { event: eventName }),
  };
}

/** Split `adapter:event` for the factory; anything with a glob stays a glob. */
function splitAddress(address: string): { readonly source: string; readonly event?: string } {
  if (address.includes("*")) {
    return { source: address };
  }
  const [source, event] = address.split(":");
  if (source !== undefined && event !== undefined) {
    return { source, event };
  }
  return { source: address };
}

/** A validated listener, ready for the runner. */
export interface ResolvedListener {
  readonly name: string;
  readonly patterns: readonly string[];
  readonly filters: readonly RegExp[];
  readonly eventName: string | undefined;
  readonly exec: string | readonly string[] | undefined;
  readonly run: ListenerHandler | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string | undefined;
  readonly timeoutMs: number | undefined;
  readonly concurrency: ListenerConcurrency;
  readonly enabled: boolean;
}

const commandSchema = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

const listenerSchema = z
  .object({
    name: z.string().min(1),
    on: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    exec: commandSchema.optional(),
    run: z.custom<ListenerHandler>((value) => typeof value === "function").optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().optional(),
    concurrency: z.enum(["queue", "drop", "parallel"]).optional(),
    enabled: z.boolean().optional(),
    event: z.string().min(1).optional(),
  })
  .refine((value) => (value.exec === undefined) !== (value.run === undefined), {
    message: "exactly one of exec or run is required",
  });

/** Validates and normalizes listener definitions. Throws {@link ConfigError}. */
export function resolveListeners(definitions: unknown): ResolvedListener[] {
  const parsed = listenerSchema.array().safeParse(definitions);
  if (!parsed.success) {
    throw new ConfigError(`invalid listeners config: ${zodErrorSummary(parsed.error)}`);
  }
  const resolved: ResolvedListener[] = [];
  const seen = new Set<string>();
  for (const definition of parsed.data) {
    if (seen.has(definition.name)) {
      throw new ConfigError(`duplicate listener name "${definition.name}"`);
    }
    seen.add(definition.name);
    const patterns = typeof definition.on === "string" ? [definition.on] : [...definition.on];
    resolved.push({
      name: definition.name,
      patterns,
      filters: compileFilters(patterns),
      eventName: definition.event,
      exec: definition.exec,
      run: definition.run,
      env: definition.env ?? {},
      cwd: definition.cwd,
      timeoutMs: definition.timeoutMs,
      concurrency: definition.concurrency ?? "queue",
      enabled: definition.enabled ?? true,
    });
  }
  return resolved;
}

export function matchesListener(listener: ResolvedListener, event: BriefkastenEvent): boolean {
  if (listener.eventName !== undefined && listener.eventName !== event.event) {
    return false;
  }
  return matchesAny(listener.filters, eventAddress(event));
}

function timeoutLabel(timeoutMs: number | undefined): string {
  return timeoutMs === undefined ? "none" : `${timeoutMs}ms`;
}

/** Renders a command (argv or shell string) for logs and `--check`. */
export function commandLabel(command: string | readonly string[]): string {
  return typeof command === "string" ? command : command.join(" ");
}

/** One-line human description for `run --check` and startup logs. */
export function describeListener(listener: ResolvedListener): string {
  const form =
    listener.exec === undefined ? "run: handler" : `exec: ${commandLabel(listener.exec)}`;
  const extras = [
    `concurrency=${listener.concurrency}`,
    `timeout=${timeoutLabel(listener.timeoutMs)}`,
    ...(listener.enabled ? [] : ["disabled"]),
  ];
  return `${listener.name} on ${listener.patterns.join(" | ")} — ${form} (${extras.join(", ")})`;
}

export interface ListenerRunner {
  readonly listeners: readonly ResolvedListener[];
  /** Dispatch an event to every matching listener; never blocks or rejects. */
  handle(event: BriefkastenEvent): void;
  /** Resolves once every queued and in-flight handler has settled. */
  drain(): Promise<void>;
  /** Stop accepting work, abort in-flight handlers, then drain. */
  close(): Promise<void>;
}

export interface ListenerRunnerOptions {
  readonly listeners: readonly ResolvedListener[];
  /** Runs one listener for one event. Must honour `signal` (abort = stop). */
  readonly execute: (
    listener: ResolvedListener,
    event: BriefkastenEvent,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly log?: (level: ListenerLogLevel, message: string) => void;
}

function defaultLog(level: ListenerLogLevel, message: string): void {
  process.stderr.write(`briefkasten ${level}: ${message}\n`);
}

/**
 * The listener engine. `handle()` is deliberately synchronous: it matches and
 * schedules, so a slow deploy never stalls the SSE stream. Each listener gets
 * its own queue/busy state; `drain()`/`close()` make shutdown deterministic.
 */
export function createListenerRunner(options: ListenerRunnerOptions): ListenerRunner {
  const log = options.log ?? defaultLog;
  const active = options.listeners.filter((listener) => listener.enabled);
  const pending = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  const tails = new Map<string, Promise<void>>();
  const busy = new Set<string>();
  let closed = false;

  function track(promise: Promise<void>): Promise<void> {
    const tracked = promise
      .catch(() => undefined)
      .finally(() => {
        pending.delete(tracked);
      });
    pending.add(tracked);
    return tracked;
  }

  function execute(listener: ResolvedListener, event: BriefkastenEvent): Promise<void> {
    if (closed) {
      return Promise.resolve();
    }
    const controller = new AbortController();
    controllers.add(controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (listener.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        log(
          "warn",
          `listener "${listener.name}" timed out after ${listener.timeoutMs}ms (${eventAddress(event)})`,
        );
        controller.abort(new Error("listener timeout"));
      }, listener.timeoutMs);
    }
    return track(
      options
        .execute(listener, event, controller.signal)
        .catch((error: unknown) => {
          log("error", `listener "${listener.name}" failed: ${messageOf(error)}`);
        })
        .finally(() => {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          controllers.delete(controller);
        }),
    );
  }

  function enqueue(listener: ResolvedListener, event: BriefkastenEvent): Promise<void> {
    const previous = tails.get(listener.name) ?? Promise.resolve();
    const next = previous.then(() => execute(listener, event));
    tails.set(listener.name, next);
    return track(next);
  }

  return {
    listeners: options.listeners,
    handle: (event): void => {
      if (closed) {
        return;
      }
      for (const listener of active) {
        if (!matchesListener(listener, event)) {
          continue;
        }
        if (listener.concurrency === "parallel") {
          void execute(listener, event);
          continue;
        }
        if (listener.concurrency === "drop") {
          if (busy.has(listener.name)) {
            log("warn", `listener "${listener.name}" is busy — dropped ${eventAddress(event)}`);
            continue;
          }
          busy.add(listener.name);
          void execute(listener, event).finally(() => {
            busy.delete(listener.name);
          });
          continue;
        }
        void enqueue(listener, event);
      }
    },
    drain: async (): Promise<void> => {
      while (pending.size > 0) {
        await Promise.all(pending);
      }
    },
    close: async (): Promise<void> => {
      closed = true;
      for (const controller of controllers) {
        controller.abort(new Error("worker shutdown"));
      }
      while (pending.size > 0) {
        await Promise.all(pending);
      }
    },
  };
}

/** Builds the `run` helper bound to a listener definition's env/cwd/timeout. */
export function listenerRunnerFor(
  listener: ResolvedListener,
  event: BriefkastenEvent,
  signal: AbortSignal,
): (command: string | readonly string[], options?: RunOptions) => Promise<RunResult> {
  return (command, options) => {
    const cwd = options?.cwd ?? listener.cwd;
    const timeoutMs = options?.timeoutMs ?? listener.timeoutMs;
    return runForEvent(command, event, {
      env: { ...listener.env, ...options?.env },
      signal,
      ...(cwd === undefined ? {} : { cwd }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  };
}
