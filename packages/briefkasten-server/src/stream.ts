import {
  decodeClientMessage,
  matchesFilters,
  messageOf,
  type BriefkastenEvent,
  type EventStore,
  type StoredEvent,
  type StreamEnd,
  type StreamEvent,
  type StreamItem,
} from "briefkasten";
import { deliveredRow } from "./delivery/sent";
import { logAfter } from "./log-after";
import type { DeliveryDriver } from "./delivery/driver";
import type { ConnectionId } from "./delivery/effects";

/**
 * The live side of the stream: open sessions, and an event's way to each that wants it. The
 * stored side (catch-up after `since`) is the event store's; a session reads the store first,
 * then what arrived live meanwhile, so a reconnecting client misses nothing still kept.
 */

/** How many stored events a catch-up reads at a time. */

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
  /** Closes the session so its client reconnects (its subscriber's delivery policy changed). */
  reset(): void;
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

  /** Closes a subscriber's open sessions: its clients reconnect under its new policy. */
  reset(tenant: string, subscriber: string): void {
    for (const listener of this.listeners) {
      if (listener.tenant === tenant && listener.subscriber === subscriber) {
        listener.reset();
      }
    }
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
  /** Meters one send to a subscriber (`redelivery`: it was asked for again). */
  readonly delivered: (event: StoredEvent, subscriber: string, redelivery: boolean) => void;
}

export interface StreamSession {
  readonly items: AsyncIterable<StreamItem>;
  close(): void;
  /** A message from the client (receipts, extends); anything else is ignored. */
  receive(text: string): Promise<void>;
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
    reset: () => {
      close();
    },
  });

  const record = (entry: LiveEntry): void => {
    const subscriber = request.subscriber;
    if (subscriber === undefined) {
      return;
    }
    const now = deps.now();
    deps.delivered(entry.event, subscriber, entry.redelivery);
    void deps.store
      .deliveries(request.tenant, entry.event.id)
      .then((log) =>
        deps.store.recordDelivery(
          request.tenant,
          entry.event.id,
          deliveredRow({
            event: entry.event,
            subscriber,
            instance: null,
            attempt: log.filter((each) => each.subscriber === subscriber).length + 1,
            now,
            redelivery: entry.redelivery,
          }),
        ),
      )
      .catch((error: unknown) => {
        deps.log(`recording a delivery failed: ${messageOf(error)}`);
      });
  };

  async function* items(): AsyncGenerator<StreamItem> {
    const seen = new Set<string>();
    try {
      const catchUp =
        request.since === undefined ? [] : logAfter(deps.store, request.tenant, request.since);
      for await (const item of catchUp) {
        if (item.kind === "gap") {
          yield item;
        } else if (wants(item.event)) {
          seen.add(item.event.id);
          record({ event: item.event, redelivery: false });
          yield { kind: "event", event: streamEvent(item.event) };
        }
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

  return { items: items(), close, receive: () => Promise.resolve(), ended: () => endedBy };
}

export interface DispatchedRequest {
  readonly tenant: string;
  readonly subscriber: string;
  readonly connection: ConnectionId;
  readonly instance: string;
  readonly prefetch: number | null;
  /** The client's own filters and project, and what the principal may see. */
  readonly wants: (event: BriefkastenEvent) => boolean;
  /** Mode `all` only: the stored events after this id are its catch-up. */
  readonly since?: string;
  /** Mode `all` with receipts: the session's own catch-up and live events go through the driver. */
  readonly catchUp: boolean;
}

/**
 * Opens a session of a subscriber the dispatcher sends to (mode `one`, or receipts): it is only a
 * connection; the driver decides what it gets. In mode `all` with receipts it reads its own
 * catch-up after `since` and hands each event to the driver, which tracks it for this instance.
 */
export function openDispatchedSession(
  deps: { readonly store: EventStore; readonly fanout: Fanout; readonly driver: DeliveryDriver },
  request: DispatchedRequest,
): StreamSession {
  const queue: StreamItem[] = [];
  let endedBy: StreamEnd | undefined;
  let wake: (() => void) | undefined;
  let closed = false;
  const remove = deps.fanout.add({
    tenant: request.tenant,
    subscriber: request.subscriber,
    // The driver sends this session its events; the fanout only ends it.
    wants: () => false,
    push: () => undefined,
    end: (reason) => {
      endedBy = reason;
      close();
    },
    reset: () => {
      close();
    },
  });

  function close(): void {
    if (closed) {
      return;
    }
    closed = true;
    remove();
    wake?.();
    void deps.driver.disconnect(request.connection);
  }

  const opened = deps.driver.connect(
    {
      connection: request.connection,
      tenant: request.tenant,
      subscriber: request.subscriber,
      instance: request.instance,
      prefetch: request.prefetch,
      wants: request.wants,
    },
    {
      push: (item) => {
        queue.push(item);
        wake?.();
      },
    },
  );

  async function catchUp(since: string): Promise<void> {
    for await (const item of logAfter(deps.store, request.tenant, since)) {
      if (closed) {
        return;
      }
      if (item.kind === "gap") {
        queue.push(item);
      } else if (request.wants(item.event)) {
        await deps.driver.offerTo(request.connection, item.event);
      }
    }
  }

  async function* items(): AsyncGenerator<StreamItem> {
    try {
      await opened;
      if (request.catchUp && request.since !== undefined) {
        await catchUp(request.since);
      }
      // `closed` changes in `close`, which another caller runs while this waits.
      for (;;) {
        const item = queue.shift();
        if (item !== undefined) {
          yield item;
        } else if (closed) {
          break;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
      }
    } finally {
      close();
    }
  }

  return {
    items: items(),
    close,
    receive: async (text) => {
      const message = decodeClientMessage(text);
      if (message !== undefined && !closed) {
        await deps.driver.receive(
          { tenant: request.tenant, subscriber: request.subscriber, instance: request.instance },
          message,
        );
      }
    },
    ended: () => endedBy,
  };
}
