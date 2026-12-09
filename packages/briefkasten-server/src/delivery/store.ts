import type { ReceiptError } from "briefkasten";

/**
 * What the dispatcher keeps, in the same store as the events, so a restart or a hibernating
 * Durable Object loses nothing: each `one` subscriber's group cursor, and every delivery that is
 * not settled yet. A delivery is one event for one instance of one subscriber; `done` deletes it
 * (the delivery log keeps the history).
 */

/**
 * - `parked`: taken from the log, not sendable yet (its sticky key is busy, or its owner full).
 * - `inflight`: sent, held by its instance until `leaseUntil`.
 * - `retry`: failed, waiting until `notBefore` for its next attempt.
 * - `dead`: out of attempts, a dead letter.
 */
export const OPEN_STATES = ["parked", "inflight", "retry", "dead"] as const;
export type OpenState = (typeof OPEN_STATES)[number];

export interface OpenDelivery {
  /** The delivery id of the current attempt (`dl_…`). */
  readonly id: string;
  readonly tenant: string;
  readonly subscriber: string;
  readonly eventId: string;
  /** Who holds it, held it last (a retry, a dead letter), or `null` (parked, a replayed `one`). */
  readonly instance: string | null;
  readonly state: OpenState;
  /** The attempt it is on; 0 before its first (a parked event, a replay). */
  readonly attempt: number;
  readonly stickyKey: string | null;
  readonly leaseUntil: number | null;
  readonly notBefore: number | null;
  /** When its instance's connection went, while it waits out the grace. */
  readonly goneSince: number | null;
  readonly lastError: ReceiptError | null;
  /** When it last changed: for a dead letter, when it died. */
  readonly updated: number;
  /** The delivery ids of its earlier attempts: a late receipt names one of them. */
  readonly past: readonly string[];
  /** Whether it was asked for again (a redelivery, a replay): metered as a redelivery. */
  readonly redelivery: boolean;
}

/**
 * A push endpoint the gateway stopped POSTing to: it answered 410 Gone (or a person disabled it).
 * Its events wait in the log behind the group cursor, and its open deliveries wait, until it is
 * enabled again. An endpoint without a row is active.
 */
export interface EndpointDisabled {
  /** The URL it was disabled at: an endpoint given a new URL is active again. */
  readonly url: string;
  /** When (epoch ms). */
  readonly at: number;
  /** Why, in words: `the endpoint answered 410 Gone`. */
  readonly reason: string;
}

export interface OpenQuery {
  /** Every tenant's when left out (the timers'). */
  readonly tenant?: string;
  readonly subscriber?: string;
  readonly states?: readonly OpenState[];
  readonly eventId?: string;
  readonly instance?: string;
}

export interface DeliveryStore {
  /** A `one` group's cursor: `undefined` when it has none yet, `null` when it took nothing yet. */
  cursor(tenant: string, subscriber: string): Promise<string | null | undefined>;
  setCursor(tenant: string, subscriber: string, cursor: string | null): Promise<void>;
  dropCursor(tenant: string, subscriber: string): Promise<void>;
  /** Writes a delivery by its id, replacing what was there. */
  put(delivery: OpenDelivery): Promise<void>;
  /** Writes a delivery under a new id (its next attempt), dropping the old one. */
  replace(oldId: string, delivery: OpenDelivery): Promise<void>;
  delete(tenant: string, id: string): Promise<void>;
  /** The delivery whose current or an earlier attempt has this id. */
  find(tenant: string, deliveryId: string): Promise<OpenDelivery | undefined>;
  /** The matching deliveries, in log order (event id, then delivery id). */
  list(query: OpenQuery): Promise<readonly OpenDelivery[]>;
  /** Whether a subscriber's endpoint is disabled, and why; `undefined` when it is active. */
  disabled(tenant: string, subscriber: string): Promise<EndpointDisabled | undefined>;
  /** Disables a subscriber's endpoint, or (`undefined`) enables it again. */
  setDisabled(
    tenant: string,
    subscriber: string,
    disabled: EndpointDisabled | undefined,
  ): Promise<void>;
  /** Drops everything of a subscriber: its cursor, its deliveries, its endpoint's state. */
  dropSubscriber(tenant: string, subscriber: string): Promise<void>;
  dropTenant(tenant: string): Promise<void>;
}

/** Whether a delivery matches a query. */
export function matchesOpen(delivery: OpenDelivery, query: OpenQuery): boolean {
  return (
    (query.tenant === undefined || delivery.tenant === query.tenant) &&
    (query.subscriber === undefined || delivery.subscriber === query.subscriber) &&
    (query.states === undefined || query.states.includes(delivery.state)) &&
    (query.eventId === undefined || delivery.eventId === query.eventId) &&
    (query.instance === undefined || delivery.instance === query.instance)
  );
}

/** Log order: by event id (time-ordered), then by delivery id. */
export function byLogOrder(a: OpenDelivery, b: OpenDelivery): number {
  if (a.eventId !== b.eventId) {
    return a.eventId < b.eventId ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
