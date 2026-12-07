import {
  tokenAllows,
  type BriefkastenEvent,
  type DeliveryStatus,
  type EventStore,
  type ReceiptError,
  type Runtime,
  type StoredEvent,
  type Tenant,
} from "briefkasten";
import { routedTo } from "../routing";
import type { ConnectionId, Effect } from "./effects";
import type { DeliveryStore, OpenDelivery } from "./store";

/** The dispatcher's parts: one call's effects, the live connections, and what they share. */

/** At most this many parked events per group; at the cap the cursor stops (back-pressure). */
export const MAX_PARKED = 1000;
/** At most this many dead letters per subscriber; past it the oldest is dropped. */
export const MAX_DEAD = 1000;
/** A connection remembers this many event ids it sent, not to send one twice. */
export const SENT_MEMORY = 10_000;
/** A lease extends by at most this many times the timeout per extend. */
export const MAX_EXTEND = 10;

/** One open connection the dispatcher sends to. */
export interface ConnectionRequest {
  readonly connection: ConnectionId;
  readonly tenant: string;
  readonly subscriber: string;
  readonly instance: string;
  /** The connection's own lower prefetch (`prefetch=`); `null` for the subscriber's. */
  readonly prefetch: number | null;
  /** The connection's own filters and project. */
  readonly wants: (event: BriefkastenEvent) => boolean;
}

export interface Live extends ConnectionRequest {
  readonly connectedAt: number;
  lastReceiptAt: number | null;
  readonly sent: Set<string>;
}

/** Who sent a receipt: the subscriber its token is, and the instance it says it is. */
export interface Sender {
  readonly tenant: string;
  readonly subscriber: string;
  readonly instance: string;
}

export interface InstanceStatus {
  readonly instance: string;
  readonly connections: number;
  readonly connectedAt: number;
  readonly lastReceiptAt: number | null;
}

export const groupKey = (tenant: string, subscriber: string): string =>
  `${tenant}\u0000${subscriber}`;

/** Whether a subscriber is sent the event at all: its token's scope and its project's routes. */
export function subscriberWants(
  tenant: Tenant,
  subscriber: string,
  event: BriefkastenEvent,
): boolean {
  const token = tenant.tokens[subscriber];
  return token !== undefined && tokenAllows(token, event) && routedTo(tenant, event, subscriber);
}

/** The connections the dispatcher sends to. */
export class Connections {
  private readonly live = new Map<ConnectionId, Live>();

  add(connection: Live): void {
    this.live.set(connection.connection, connection);
  }

  /** Forgets a connection, and answers it. */
  remove(id: ConnectionId): Live | undefined {
    const connection = this.live.get(id);
    this.live.delete(id);
    return connection;
  }

  get(id: ConnectionId): Live | undefined {
    return this.live.get(id);
  }

  /** The live connections of a subscriber, in the order they connected. */
  of(tenant: string, subscriber: string): Live[] {
    return [...this.live.values()].filter(
      (each) => each.tenant === tenant && each.subscriber === subscriber,
    );
  }

  /** One connection per live instance, the newest, in the order the instances first connected. */
  instancesOf(tenant: string, subscriber: string): Map<string, Live> {
    const byInstance = new Map<string, Live>();
    for (const each of this.of(tenant, subscriber)) {
      byInstance.delete(each.instance);
      byInstance.set(each.instance, each);
    }
    return byInstance;
  }

  /** The connection a delivery's instance (or a receipt's sender) has now. */
  holderOf(row: Sender | OpenDelivery): Live | undefined {
    return row.instance === null
      ? undefined
      : this.instancesOf(row.tenant, row.subscriber).get(row.instance);
  }

  /** A subscriber's instances, each with its connections. */
  statuses(tenant: string, subscriber: string): InstanceStatus[] {
    const statuses = new Map<string, InstanceStatus>();
    for (const each of this.of(tenant, subscriber)) {
      const known = statuses.get(each.instance);
      statuses.set(each.instance, {
        instance: each.instance,
        connections: (known?.connections ?? 0) + 1,
        connectedAt: Math.min(known?.connectedAt ?? each.connectedAt, each.connectedAt),
        lastReceiptAt: Math.max(known?.lastReceiptAt ?? 0, each.lastReceiptAt ?? 0) || null,
      });
    }
    return [...statuses.values()];
  }
}

/** What the dispatcher's parts share. */
export interface Core {
  readonly store: DeliveryStore;
  readonly events: EventStore;
  readonly runtime: Runtime;
  /** The tenant as the live config has it. */
  readonly tenant: (name: string) => Tenant | undefined;
  readonly connections: Connections;
  /** A new delivery id. */
  readonly newId: () => string;
}

/** One call's effects, gathered. */
export class Run {
  readonly effects: Effect[] = [];
  /** Groups to pump once the call's own work is done. */
  readonly pumps = new Set<string>();

  constructor(readonly now: number) {}

  send(connection: Live, item: Extract<Effect, { kind: "send" }>["item"]): void {
    this.effects.push({ kind: "send", connection: connection.connection, item });
  }

  wakeAt(at: number): void {
    this.effects.push({ kind: "wakeAt", at });
  }

  meter(
    tenant: string,
    subscriber: string,
    event: StoredEvent | undefined,
    counts: Extract<Effect, { kind: "meter" }>["entry"]["counts"],
  ): void {
    this.effects.push({
      kind: "meter",
      entry: {
        tenant,
        at: this.now,
        project: event?.project ?? "",
        source: event?.source ?? "",
        event: event?.event ?? "",
        subscriber,
        counts,
      },
    });
  }

  /** A row of the log, apart from a send's (a skip, a dead letter, a drop). */
  note(
    delivery: Pick<OpenDelivery, "tenant" | "subscriber" | "eventId" | "instance" | "attempt"> & {
      readonly redelivery?: boolean;
    },
    status: DeliveryStatus,
    error: ReceiptError | null = null,
  ): void {
    this.effects.push({
      kind: "record",
      tenant: delivery.tenant,
      eventId: delivery.eventId,
      delivery: {
        id: null,
        subscriber: delivery.subscriber,
        instance: delivery.instance,
        attempt: Math.max(1, delivery.attempt),
        at: new Date(this.now).toISOString(),
        status,
        latencyMs: null,
        durationMs: null,
        error,
        redelivery: delivery.redelivery ?? false,
      },
    });
  }

  outcome(
    delivery: OpenDelivery,
    deliveryId: string,
    status: DeliveryStatus,
    more: { readonly durationMs?: number; readonly error?: ReceiptError | null } = {},
  ): void {
    this.effects.push({
      kind: "update",
      tenant: delivery.tenant,
      eventId: delivery.eventId,
      deliveryId,
      patch: {
        status,
        ...(more.durationMs === undefined ? {} : { durationMs: more.durationMs }),
        ...(more.error === undefined ? {} : { error: more.error }),
      },
    });
  }
}
