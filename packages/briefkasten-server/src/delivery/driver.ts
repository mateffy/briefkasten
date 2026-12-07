import type { ClientMessage, EventStore, StoredEvent, StreamItem, Tenant } from "briefkasten";
import type { Dispatcher } from "./dispatcher";
import type { ConnectionRequest, InstanceStatus, Sender } from "./run";
import { applyEffects, type ConnectionId, type Effect } from "./effects";

/**
 * The dispatcher's driver: it runs the core's calls one at a time and carries out their effects
 * before the next call, so a delivery's log row is written before its outcome, and sends go to
 * the sessions that asked for them. Its timer is the runtime's: a `setTimeout` on Node
 * (`./node-timer`), the Durable Object's alarm on Cloudflare.
 */

export interface DeliveryDriverDeps {
  readonly dispatcher: Dispatcher;
  readonly events: EventStore;
  /** Asks the runtime to call `tick` at (or soon after) this time. */
  readonly wakeAt: (at: number) => void;
  readonly log: (message: string) => void;
}

/** Where a session's items go. */
export interface Output {
  readonly push: (item: StreamItem) => void;
}

export interface DeliveryDriver {
  connect(request: ConnectionRequest, output: Output): Promise<void>;
  disconnect(connection: ConnectionId): Promise<void>;
  offer(
    event: StoredEvent,
    options?: {
      readonly subscriber?: string;
      readonly redelivery?: boolean;
      readonly direct?: boolean;
    },
  ): Promise<number>;
  offerTo(connection: ConnectionId, event: StoredEvent): Promise<void>;
  receive(sender: Sender, message: ClientMessage): Promise<void>;
  tick(): Promise<void>;
  restore(): Promise<void>;
  replay(tenant: string, subscriber: string, ids: readonly string[] | "all"): Promise<number>;
  drop(tenant: string, subscriber: string, ids: readonly string[] | "all"): Promise<number>;
  reconcile(before: Tenant | undefined, after: Tenant | undefined): Promise<void>;
  expire(tenant: string, before: number): Promise<void>;
  inUse(tenant: string): Promise<ReadonlySet<string>>;
  instances(tenant: string, subscriber: string): readonly InstanceStatus[];
}

export function deliveryDriver(deps: DeliveryDriverDeps): DeliveryDriver {
  const { dispatcher, events } = deps;
  const outputs = new Map<ConnectionId, Output>();
  let queue: Promise<unknown> = Promise.resolve();

  const sink = {
    send: (connection: ConnectionId, item: StreamItem): void => {
      outputs.get(connection)?.push(item);
    },
    wakeAt: deps.wakeAt,
    record: events.recordDelivery.bind(events),
    update: events.updateDelivery.bind(events),
    meter: events.meter.bind(events),
  };

  /** Runs a call after the ones before it, then its effects; a failure is logged, never thrown on. */
  function serial<T>(
    work: () => Promise<{ readonly effects: readonly Effect[]; readonly value: T }>,
    fallback: T,
  ): Promise<T> {
    const result = queue.then(async () => {
      const { effects, value } = await work();
      await applyEffects(effects, sink);
      return value;
    });
    queue = result.catch(() => undefined);
    return result.catch((error: unknown) => {
      deps.log(`delivery: ${error instanceof Error ? error.message : String(error)}`);
      return fallback;
    });
  }

  const effects = (call: () => Promise<readonly Effect[]>) => (): Promise<void> =>
    serial(async () => ({ effects: await call(), value: undefined }), undefined);
  const counted = (
    call: () => Promise<{ readonly effects: readonly Effect[]; readonly count: number }>,
  ): Promise<number> =>
    serial(async () => {
      const outcome = await call();
      return { effects: outcome.effects, value: outcome.count };
    }, 0);

  return {
    connect: (request, output) => {
      outputs.set(request.connection, output);
      return effects(() => dispatcher.connect(request))();
    },
    disconnect: (connection) =>
      effects(() => {
        outputs.delete(connection);
        return dispatcher.disconnect(connection);
      })(),
    offer: (event, options) => counted(() => dispatcher.offer(event, options)),
    offerTo: (connection, event) => effects(() => dispatcher.offerTo(connection, event))(),
    receive: (sender, message) => effects(() => dispatcher.receive(sender, message))(),
    tick: effects(() => dispatcher.tick()),
    restore: effects(() => dispatcher.restore()),
    replay: (tenant, subscriber, ids) => counted(() => dispatcher.replay(tenant, subscriber, ids)),
    drop: (tenant, subscriber, ids) => counted(() => dispatcher.drop(tenant, subscriber, ids)),
    reconcile: (before, after) => effects(() => dispatcher.reconcile(before, after))(),
    expire: (tenant, before) => effects(() => dispatcher.expire(tenant, before))(),
    inUse: (tenant) =>
      serial(
        async () => ({ effects: [], value: await dispatcher.inUse(tenant) }),
        new Set<string>(),
      ),
    instances: (tenant, subscriber) => dispatcher.instances(tenant, subscriber),
  };
}
