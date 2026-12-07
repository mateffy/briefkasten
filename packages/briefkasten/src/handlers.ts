import type { ActionCaller } from "./adapter";
import { matchesPattern, type BriefkastenEvent } from "./events";
import { messageOf } from "./messages";
import type { AnyBody, TypedEvent } from "./patterns";
import type { DeliveryInfo } from "./protocol";
import type { NackOptions } from "./receipts";

/**
 * The handlers an embedded app and a client register with `on(pattern, handler)`, and how an
 * event runs them: every handler whose pattern matches, one after another, each with a context.
 */

/** What a handler gets beside the event. */
export interface HandlerContext {
  /** A line for the app's log, naming the event. */
  log(message: string): void;
  /** Aborted when the app or client closes. */
  readonly signal: AbortSignal;
  /** The actions of the event's adapter, where it has any (`context.actions.github.call(…)`). */
  readonly actions: Readonly<Record<string, ActionCaller>>;
  /**
   * With delivery receipts: the event's delivery (its attempt, its lease); `null` without them.
   * A handler that returns answers `done`, one that throws `failed`; `ack()` and `nack()` answer
   * by hand, after which the return is ignored. Without receipts they do nothing.
   */
  readonly delivery: DeliveryInfo | null;
  ack(): void;
  nack(options?: NackOptions): void;
}

export type Handler<Body = AnyBody> = (
  event: TypedEvent<Body>,
  context: HandlerContext,
) => void | Promise<void>;

/**
 * Any handler, as the registry keeps it. `handle` is declared as a method, so a handler typed
 * for one pattern's body is kept beside the others (it only ever gets the events its pattern
 * matched).
 */
export interface AnyHandler {
  handle(event: BriefkastenEvent, context: HandlerContext): void | Promise<void>;
}

interface Registered extends AnyHandler {
  readonly pattern: string | readonly string[];
}

/** How a handler that throws runs again: `attempts` in all, waiting `backoffMs`, then doubling. */
export interface RetryOptions {
  readonly attempts: number;
  readonly backoffMs: number;
}

export interface RunOptions {
  readonly context: HandlerContext;
  readonly retry: RetryOptions;
  /** Waits before a retry; needed only when a handler may run more than once. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** A handler failed for good (after its last attempt). */
  readonly failed: (error: unknown, event: BriefkastenEvent) => void;
}

function noWait(): Promise<void> {
  return Promise.resolve();
}

export class Handlers {
  private readonly registered: Registered[] = [];

  /** Adds a handler, given as `{ handle }`: a method, so one typed for its pattern's body fits. */
  add(pattern: string | readonly string[], handler: AnyHandler): void {
    this.registered.push({ pattern, handle: (event, context) => handler.handle(event, context) });
  }

  /** Runs every matching handler, in the order they were added; answers how many ran. */
  async run(event: BriefkastenEvent, options: RunOptions): Promise<number> {
    let ran = 0;
    for (const each of this.registered) {
      if (!matchesPattern(each.pattern, event)) {
        continue;
      }
      ran += 1;
      await this.attempt(each, event, options);
    }
    return ran;
  }

  private async attempt(
    handler: Registered,
    event: BriefkastenEvent,
    options: RunOptions,
  ): Promise<void> {
    let wait = options.retry.backoffMs;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await handler.handle(event, options.context);
        return;
      } catch (error) {
        if (attempt >= options.retry.attempts || options.context.signal.aborted) {
          options.failed(error, event);
          return;
        }
        options.context.log(
          `${event.source}:${event.event} ${event.id}: attempt ${attempt} failed (${messageOf(error)}); again in ${wait} ms`,
        );
        await (options.sleep ?? noWait)(wait);
        wait *= 2;
      }
    }
  }
}
