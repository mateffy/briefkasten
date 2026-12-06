import type { z } from "zod";
import type { ActionCaller, Adapter, AdapterBinding, EventsTable } from "./adapter";
import { actionCallers } from "./actions";
import { createBriefkastenClient } from "./client";
import {
  parseDocument,
  type ConfigDocument,
  type ConfigDocumentInput,
  type SourceDocument,
} from "./document";
import { Dispatcher } from "./dispatcher";
import { ConfigError } from "./errors";
import type { BriefkastenEvent } from "./events";
import { runForEvent, type RunOptions, type RunResult } from "./exec";
import {
  commandLabel,
  createListenerRunner,
  listenerRunnerFor,
  resolveListeners,
  type ListenerContext,
  type ListenerDefinition,
  type ListenerHandler,
  type ListenerLogger,
  type ListenerLogLevel,
  type ResolvedListener,
} from "./listeners";
import { DEFAULT_PROJECT, type Route } from "./model";
import { recordOf } from "./object";

// ──────────────────────────────────────────────────────────────
// Typed plumbing
// ──────────────────────────────────────────────────────────────

/** Body type of a schema value (zod output). */
export type SchemaBody<S> = S extends z.ZodType<infer Out> ? Out : unknown;

/**
 * The helper bundle injected into every handler — `app.on` / `app.hook` / `app.source` and
 * config listeners alike: the event, a subprocess runner, typed action clients, a logger, and an
 * abort signal.
 */
export type EventContext<Body = unknown> = ListenerContext<Body>;

export type EventHandler<Body = unknown> = ListenerHandler<Body>;

/** Registration for a typed listener (see `app.listener`). */
export type ListenerRegistration<Body = unknown> = Omit<
  ListenerDefinition<Body>,
  "name" | "on" | "event"
> & {
  readonly name?: string;
  readonly on?: string | readonly string[];
};

export type TypedSource<TEvents extends EventsTable> = {
  readonly [eventName in keyof TEvents]: (
    handler: EventHandler<SchemaBody<TEvents[eventName]>>,
  ) => void;
};

export type { ActionCaller } from "./adapter";

type AnyBinding = AdapterBinding<string, EventsTable>;

/** A project's sources, keyed by source name. */
export type SourcesInput = Readonly<Record<string, AnyBinding>>;

export interface ProjectInput {
  readonly sources: SourcesInput;
  readonly routes?: readonly Route[];
}

/** The union of every binding a config declares, in `sources` or in `projects`. */
export type BindingsOf<I> =
  | (I extends { readonly sources: infer S extends SourcesInput } ? S[keyof S] : never)
  | (I extends { readonly projects: infer P extends Readonly<Record<string, ProjectInput>> }
      ? { [K in keyof P]: P[K]["sources"][keyof P[K]["sources"]] }[keyof P]
      : never);

/** The adapter ids a config uses (literal). */
export type AdapterIdsOf<B extends AnyBinding> = B["id"];

/** The event table of one adapter, by id. */
export type EventsOf<B extends AnyBinding, Id extends string> = Extract<
  B,
  { readonly id: Id }
>["events"];

/**
 * A `briefkasten.config.ts`: the config document's settings, with sources written as adapter
 * builders (`github({ secrets: [env("…")], ... })`) for typed options and events, and listeners.
 */
export interface DefineBriefkastenInput extends Omit<
  ConfigDocumentInput,
  "sources" | "projects" | "$schema"
> {
  /** `single` mode: the one project's sources. */
  readonly sources?: SourcesInput;
  /** `personal` mode: the projects and their sources. */
  readonly projects?: Readonly<Record<string, ProjectInput>>;
  /**
   * Declarative listeners: a glob plus either a command (`exec`) or a TS callback (`run`).
   * Build one with `listen(address, { ... })`. Executed by `briefkasten run`.
   */
  readonly listeners?: readonly ListenerDefinition[];
}

/** One configured source and where it is. */
export interface ConfiguredSource {
  readonly project: string;
  readonly name: string;
  readonly binding: AnyBinding;
}

export interface RunAppOptions {
  /** The gateway's URL; default `server.publicUrl`, else `http://localhost:<port>`. */
  readonly url?: string;
  /** A subscriber token; default the config's one subscriber token given as a value. */
  readonly token?: string;
  /** Run only these listeners (by name); unknown names throw. */
  readonly only?: readonly string[];
  /** Stop after the first event has been handled. */
  readonly once?: boolean;
  /** Aborting ends the stream and drains in-flight listeners. */
  readonly signal?: AbortSignal;
}

export interface BriefkastenApp<B extends AnyBinding> {
  /** The config as data: what the gateway runs. */
  readonly document: ConfigDocument;
  /** The adapter definitions the config's sources use. */
  readonly adapters: readonly Adapter<unknown>[];
  readonly sources: readonly ConfiguredSource[];
  /** Typed action clients per adapter (runtime names; call via .call). */
  readonly actions: Readonly<Record<string, ActionCaller>>;
  /** Optional logger for handler-side messages; the CLI wires this to stderr. */
  onLog?: ((message: string) => void) | undefined;
  /** Typed event hooks: `app.hook("github", "push", handler)`. */
  hook<Id extends AdapterIdsOf<B>, E extends keyof EventsOf<B, Id>>(
    id: Id,
    event: E,
    handler: EventHandler<SchemaBody<EventsOf<B, Id>[E]>>,
  ): void;
  /** Per-adapter typed facade: `app.source("github").push(handler)`. */
  source<Id extends AdapterIdsOf<B>>(id: Id): TypedSource<EventsOf<B, Id>>;
  /**
   * Register a glob handler, called for every event whose address
   * `project:adapter:source:target:event` matches any pattern. It runs inline (awaited by the
   * dispatch loop) and carries no policy, unlike a listener.
   */
  on(
    pattern: string | readonly string[],
    handler: (context: EventContext) => void | Promise<void>,
  ): void;
  /** Register a typed listener, with the full listener policy (name, timeout, concurrency). */
  listener<Id extends AdapterIdsOf<B>, E extends keyof EventsOf<B, Id>>(
    id: Id,
    event: E,
    definition: ListenerRegistration<SchemaBody<EventsOf<B, Id>[E]>>,
  ): void;
  /** The validated listeners from the config (array + `app.listener`). */
  listeners(): readonly ResolvedListener[];
  /** Dispatch an event to every registered handler in this process. */
  dispatch(event: BriefkastenEvent): Promise<readonly unknown[]>;
  /** Connect to the gateway and dispatch events until interrupted. */
  run(options?: RunAppOptions): Promise<void>;
}

// ──────────────────────────────────────────────────────────────
// Runtime: dispatcher + action callers
// ──────────────────────────────────────────────────────────────

function loggerFor(name: string, write: (message: string) => void): ListenerLogger {
  return {
    info: (message): void => write(`briefkasten[${name}] ${message}`),
    warn: (message): void => write(`briefkasten[${name}] warn: ${message}`),
    error: (message): void => write(`briefkasten[${name}] error: ${message}`),
  };
}

function buildContext(options: {
  readonly event: BriefkastenEvent;
  readonly adapters: Readonly<Record<string, ActionCaller>>;
  readonly name: string;
  readonly log: ListenerLogger;
  readonly signal: AbortSignal;
  readonly run: (
    command: string | readonly string[],
    runOptions?: RunOptions,
  ) => Promise<RunResult>;
}): ListenerContext {
  return {
    event: { ...options.event, body: recordOf(options.event.body) },
    run: options.run,
    adapters: options.adapters,
    log: options.log,
    signal: options.signal,
    listener: { name: options.name },
  };
}

/** Runs one listener: the callback form, or the `exec` sugar. */
async function executeListener(
  listener: ResolvedListener,
  event: BriefkastenEvent,
  signal: AbortSignal,
  adapters: Readonly<Record<string, ActionCaller>>,
  write: (message: string) => void,
): Promise<void> {
  const context = buildContext({
    event,
    adapters,
    name: listener.name,
    log: loggerFor(listener.name, write),
    signal,
    run: listenerRunnerFor(listener, event, signal),
  });
  const command = listener.exec;
  if (command === undefined) {
    // A resolved listener has exactly one of `exec` and `run`.
    await listener.run?.(context);
    return;
  }
  const printable = commandLabel(command);
  const result = await context.run(command);
  if (result.ok) {
    context.log.info(`ran \`${printable}\` (exit 0)`);
    return;
  }
  context.log.error(
    `\`${printable}\` failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
  );
}

function sourceDocument(binding: AnyBinding): SourceDocument {
  return {
    adapter: binding.id,
    options: { ...binding.options },
    secrets: binding.secrets.map((secret) =>
      secret.expiresAt === null ? secret.value : { value: secret.value, expiresAt: secret.expiresAt },
    ),
  };
}

function sourcesDocument(sources: SourcesInput): Record<string, SourceDocument> {
  return Object.fromEntries(
    Object.entries(sources).map(([name, binding]) => [name, sourceDocument(binding)]),
  );
}

function configuredSources(input: DefineBriefkastenInput): ConfiguredSource[] {
  const projects: Readonly<Record<string, ProjectInput>> =
    input.projects ??
    (input.sources === undefined ? {} : { [DEFAULT_PROJECT]: { sources: input.sources } });
  return Object.entries(projects).flatMap(([project, value]) =>
    Object.entries(value.sources).map(([name, binding]) => ({ project, name, binding })),
  );
}

function buildSources(
  bindings: readonly AnyBinding[],
  dispatcher: Dispatcher,
): Readonly<Record<string, TypedSource<EventsTable>>> {
  const record: Record<string, TypedSource<EventsTable>> = {};
  for (const binding of bindings) {
    const facade: Record<string, (handler: EventHandler) => void> = {};
    for (const name of Object.keys(binding.events)) {
      facade[name] = (handler): void => {
        dispatcher.add([`*:${binding.id}:**`], name, `${binding.id}:${name}`, handler);
      };
    }
    record[binding.id] = facade;
  }
  return record;
}

/** The one subscriber token a config gives as a value, which `run` connects with. */
function onlyToken(document: ConfigDocument): string | undefined {
  const plain = Object.values(document.tokens ?? {}).flatMap((token) =>
    token.scope === "subscribe" && "token" in token && typeof token.token === "string"
      ? [token.token]
      : [],
  );
  return plain.length === 1 ? plain[0] : undefined;
}

/**
 * Assembles a briefkasten application from a typed config. Returns the config as data (what
 * the gateway runs) and the typed SDK: `source()` / `hook()` event hooks, `actions`, listeners.
 */
/** The names a record has, for a message. */
function have(record: Readonly<Record<string, unknown>>): string {
  return Object.keys(record).join(", ") || "none";
}

export function defineBriefkasten<const I extends DefineBriefkastenInput>(
  input: I,
): BriefkastenApp<BindingsOf<I>> {
  const { listeners: listenerInput, sources, projects, ...settings } = input;
  const document = parseDocument(
    {
      ...settings,
      ...(sources === undefined ? {} : { sources: sourcesDocument(sources) }),
      ...(projects === undefined
        ? {}
        : {
            projects: Object.fromEntries(
              Object.entries(projects).map(([name, project]) => [
                name,
                { sources: sourcesDocument(project.sources), routes: project.routes ?? [] },
              ]),
            ),
          }),
    },
    "briefkasten config",
  );
  const configured = configuredSources(input);
  const bindings = configured.map((each) => each.binding);
  const definitions = [...new Map(bindings.map((each) => [each.id, each.definition])).values()];
  const adapters = actionCallers(bindings);
  let onLogHandler: ((message: string) => void) | undefined;
  const writeLog = (message: string): void => {
    if (onLogHandler === undefined) {
      process.stderr.write(`${message}\n`);
      return;
    }
    onLogHandler(message);
  };
  const dispatcher = new Dispatcher((name, event) =>
    buildContext({
      event,
      adapters,
      name,
      log: loggerFor(name, writeLog),
      signal: new AbortController().signal,
      run: (command, runOptions) => runForEvent(command, event, runOptions),
    }),
  );
  const typedSources = buildSources(bindings, dispatcher);
  const listenerRegistry = resolveListeners(listenerInput ?? []);
  const listenerNames = new Set(listenerRegistry.map((listener) => listener.name));

  const sourceFacade: BriefkastenApp<BindingsOf<I>>["source"] = (id) => {
    const facade = typedSources[id];
    if (facade === undefined) {
      throw new ConfigError(`briefkasten: unknown adapter "${id}" (have: ${have(typedSources)})`);
    }
    return facade;
  };

  const registerListener: BriefkastenApp<BindingsOf<I>>["listener"] = (id, event, definition) => {
    // A key can be a number or a symbol; the messages and the listener name need text.
    const eventText = String(event);
    const facade = sourceFacade(id);
    if (facade[eventText] === undefined) {
      throw new ConfigError(
        `briefkasten: unknown event "${eventText}" for adapter "${id}" (have: ${have(facade)})`,
      );
    }
    const name = definition.name ?? `${id}:${eventText}`;
    if (listenerNames.has(name)) {
      throw new ConfigError(`duplicate listener name "${name}"`);
    }
    listenerRegistry.push(
      ...resolveListeners([
        { ...definition, name, on: definition.on ?? `*:${id}:**`, event: eventText },
      ]),
    );
    listenerNames.add(name);
  };

  const hook: BriefkastenApp<BindingsOf<I>>["hook"] = (id, event, handler) => {
    const facade = sourceFacade(id);
    const register: (typeof facade)[typeof event] | undefined = facade[event];
    if (register === undefined) {
      throw new ConfigError(
        `briefkasten: unknown event "${String(event)}" for adapter "${id}" (have: ${have(facade)})`,
      );
    }
    register(handler);
  };

  return {
    document,
    adapters: definitions,
    sources: configured,
    actions: adapters,
    get onLog(): ((message: string) => void) | undefined {
      return onLogHandler;
    },
    set onLog(value: ((message: string) => void) | undefined) {
      onLogHandler = value;
    },
    on: (pattern, handler): void => {
      const patterns = typeof pattern === "string" ? [pattern] : pattern;
      dispatcher.add(patterns, undefined, `on(${patterns.join("|")})`, handler);
    },
    listener: registerListener,
    listeners: (): readonly ResolvedListener[] => listenerRegistry,
    dispatch: (event): Promise<readonly unknown[]> => dispatcher.dispatch(event),
    source: sourceFacade,
    hook,
    run: async (options): Promise<void> => {
      const only = options?.only;
      const unknown = (only ?? []).filter((name) => !listenerNames.has(name));
      if (unknown.length > 0) {
        throw new ConfigError(
          `briefkasten: unknown listener ${unknown.map((name) => `"${name}"`).join(", ")} (have: ${[...listenerNames].join(", ") || "none"})`,
        );
      }
      const url =
        options?.url ?? document.server.publicUrl ?? `http://localhost:${document.server.port}`;
      const token = options?.token ?? onlyToken(document);
      if (token === undefined) {
        throw new ConfigError(
          "briefkasten: run() needs a subscriber token (give one subscribe token as a value in the config, or pass --token)",
        );
      }
      const activeListeners = listenerRegistry.filter(
        (listener) => only === undefined || only.includes(listener.name),
      );
      const runner = createListenerRunner({
        listeners: activeListeners,
        execute: (listener, event, signal) =>
          executeListener(listener, event, signal, adapters, writeLog),
        log: (level: ListenerLogLevel, message: string): void =>
          writeLog(`briefkasten[${level}] ${message}`),
      });
      const patterns = [
        ...new Set([
          ...dispatcher.patterns(),
          ...activeListeners.flatMap((listener) => listener.patterns),
        ]),
      ];
      const client = createBriefkastenClient({
        url,
        token,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
      for await (const event of client.listen(...patterns)) {
        runner.handle(event);
        await dispatcher.dispatch(event);
        if (options?.once === true) {
          await runner.drain();
          return;
        }
      }
      await runner.close();
    },
  };
}
