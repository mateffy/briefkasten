import {
  matchesFilters,
  messageOf,
  type BriefkastenEvent,
  type Delivery,
  type EventStore,
  type StoredEvent,
  type StreamEnd,
  type StreamEvent,
  type StreamItem,
} from "briefkasten";

/**
 * The live side of the stream: open sessions, and an event's way to each that wants it. The
 * stored side (catch-up after `since`) is the event store's; a session reads the store first,
 * then what arrived live meanwhile, so a reconnecting client misses nothing still kept.
 */

/** How many stored events a catch-up reads at a time. */
const PAGE = 200;

export interface LiveEntry {
  readonly event: StoredEvent;
  readonly redelivery: boolean;
}

export interface Listener {
  readonly tenant: string;
  /** The subscriber's name, for a subscriber's session; deliveries to it are recorded. */
  readonly subscriber?: string;
  wants(event: BriefkastenEvent): boolean;
  push(entry: LiveEntry): void;
  /** Ends the session: its tenant was suspended or deleted. */
  end(reason: StreamEnd): void;
}

export class Fanout {
  private readonly listeners = new Set<Listener>();

  add(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Hands the event to every open session of its tenant that wants it (only `subscriber`'s
   * when given); answers how many took it.
   */
  publish(
    event: StoredEvent,
    options: { readonly redelivery?: boolean; readonly subscriber?: string } = {},
  ): number {
    let count = 0;
    for (const listener of this.listeners) {
      const named = options.subscriber === undefined || listener.subscriber === options.subscriber;
      if (listener.tenant === event.tenant && named && listener.wants(event)) {
        listener.push({ event, redelivery: options.redelivery ?? false });
        count += 1;
      }
    }
    return count;
  }

  /** Ends every open session of a tenant, saying why. */
  closeTenant(tenant: string, reason: StreamEnd): void {
    // Deleting the element a Set's iteration is on is safe: the iteration goes on with the next.
    for (const listener of this.listeners) {
      if (listener.tenant === tenant) {
        listener.end(reason);
      }
    }
  }

  size(): number {
    return this.listeners.size;
  }
}

/**
 * The event a stream carries: the stored event without what only the gateway keeps (its headers),
 * with its summary as it is when it is sent. Its deliveries are still to come then, so they are
 * none and its latency unknown; `events.get` answers them later.
 */
export function streamEvent(event: StoredEvent): StreamEvent {
  return {
    id: event.id,
    tenant: event.tenant,
    project: event.project,
    adapter: event.adapter,
    source: event.source,
    target: event.target,
    event: event.event,
    at: event.at,
    body: event.body,
    sizeBytes: event.sizeBytes,
    verification: event.verification,
    held: event.held,
    test: event.test === true,
    deliveries: { delivered: 0, failed: 0, pending: 0 },
    latencyMs: null,
  };
}

export interface SessionRequest {
  readonly tenant: string;
  readonly subscriber?: string;
  /** Whether the principal may see the event: its scope and routes. */
  readonly allowed: (event: BriefkastenEvent) => boolean;
  /** The client's own filters (address globs) and project. */
  readonly filters: readonly string[];
  readonly project?: string;
  readonly since?: string;
}

export interface SessionDeps {
  readonly store: EventStore;
  readonly fanout: Fanout;
  readonly now: () => number;
  readonly log: (message: string) => void;
  /** Counts a delivery to a subscriber in the meter. */
  readonly delivered: (event: StoredEvent) => void;
}

export interface StreamSession {
  readonly items: AsyncIterable<StreamItem>;
  close(): void;
  /**
   * Why the gateway ended the session itself (its tenant was suspended or deleted), once it has;
   * a runtime closes the connection with that (a WebSocket with `WS_CLOSE[reason]`).
   */
  ended(): StreamEnd | undefined;
}

/** Opens a session: the stored events after `since`, then the live ones, each once. */
export function openSession(deps: SessionDeps, request: SessionRequest): StreamSession {
  const wants = (event: BriefkastenEvent): boolean =>
    (request.project === undefined || event.project === request.project) &&
    matchesFilters(request.filters, event) &&
    request.allowed(event);
  const queue: LiveEntry[] = [];
  let endedBy: StreamEnd | undefined;
  let wake: (() => void) | undefined;
  let closed = false;
  const remove = deps.fanout.add({
    tenant: request.tenant,
    ...(request.subscriber === undefined ? {} : { subscriber: request.subscriber }),
    wants,
    push: (entry) => {
      queue.push(entry);
      wake?.();
    },
    end: (reason) => {
      endedBy = reason;
      close();
    },
  });

  const record = (entry: LiveEntry): void => {
    const subscriber = request.subscriber;
    if (subscriber === undefined) {
      return;
    }
    const now = deps.now();
    deps.delivered(entry.event);
    void deps.store
      .deliveries(request.tenant, entry.event.id)
      .then((log) => {
        const delivery: Delivery = {
          subscriber,
          attempt: log.filter((each) => each.subscriber === subscriber).length + 1,
          at: new Date(now).toISOString(),
          status: "delivered",
          latencyMs: Math.max(0, now - Date.parse(entry.event.at)),
          error: null,
          redelivery: entry.redelivery,
        };
        return deps.store.recordDelivery(request.tenant, entry.event.id, delivery);
      })
      .catch((error: unknown) => {
        deps.log(`recording a delivery failed: ${messageOf(error)}`);
      });
  };

  async function* items(): AsyncGenerator<StreamItem> {
    const seen = new Set<string>();
    try {
      let cursor = request.since;
      while (cursor !== undefined) {
        const page = await deps.store.after(request.tenant, cursor, PAGE);
        if (!page.found) {
          yield { kind: "gap", since: cursor };
        }
        for (const event of page.events) {
          if (wants(event)) {
            seen.add(event.id);
            record({ event, redelivery: false });
            yield { kind: "event", event: streamEvent(event) };
          }
        }
        cursor = page.events.length === PAGE ? page.events.at(-1)?.id : undefined;
      }
      // `closed` changes in `close`, which another caller runs while this waits.
      for (;;) {
        if (closed) {
          break;
        }
        const entry = queue.shift();
        if (entry === undefined) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        } else if (entry.redelivery || !seen.has(entry.event.id)) {
          record(entry);
          yield { kind: "event", event: streamEvent(entry.event) };
        }
      }
    } finally {
      closed = true;
      remove();
    }
  }

  function close(): void {
    closed = true;
    remove();
    wake?.();
  }

  return { items: items(), close, ended: () => endedBy };
}
