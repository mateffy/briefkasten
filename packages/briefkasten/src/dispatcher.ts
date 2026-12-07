import { compilePattern, matchesCompiled, type BriefkastenEvent } from "./events";
import type { ListenerContext } from "./listeners";

/**
 * In-process dispatch for `app.on` / `app.hook` / `app.source` handlers.
 * Handlers are awaited inline (unlike listeners, which carry their own
 * concurrency policy) and receive a context built by the injected factory.
 */

/** Builds a handler's context; `signal` aborts when the event's delivery is revoked or runs too long. */
export type ContextFactory = (
  name: string,
  event: BriefkastenEvent,
  signal: AbortSignal,
) => ListenerContext;

interface HandlerEntry {
  readonly patterns: readonly string[];
  readonly filters: readonly RegExp[];
  readonly eventName?: string;
  readonly name: string;
  readonly handler: (context: ListenerContext) => void | Promise<void>;
}

export class Dispatcher {
  private readonly handlers: HandlerEntry[] = [];

  constructor(private readonly createContext: ContextFactory) {}

  add(
    patterns: readonly string[],
    eventName: string | undefined,
    name: string,
    handler: (context: ListenerContext) => void | Promise<void>,
  ): void {
    this.handlers.push({
      patterns: [...patterns],
      filters: patterns.map(compilePattern),
      name,
      handler,
      ...(eventName === undefined ? {} : { eventName }),
    });
  }

  /**
   * The glob patterns registered so far (used to scope the SSE subscription).
   * Must be the original globs — the server compiles them again.
   */
  patterns(): readonly string[] {
    const sources = new Set<string>();
    for (const entry of this.handlers) {
      for (const pattern of entry.patterns) {
        sources.add(pattern);
      }
    }
    return [...sources];
  }

  /** Runs the matching handlers; `signal` (default: one that never aborts) reaches their context. */
  dispatch(
    event: BriefkastenEvent,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<readonly unknown[]> {
    const tasks: Promise<unknown>[] = [];
    for (const entry of this.handlers) {
      if (entry.eventName !== undefined && entry.eventName !== event.event) {
        continue;
      }
      if (!matchesCompiled(entry.filters, event)) {
        continue;
      }
      tasks.push(Promise.resolve(entry.handler(this.createContext(entry.name, event, signal))));
    }
    return Promise.all(tasks);
  }
}
