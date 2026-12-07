import type { Delivery, MeterEntry, StoredEvent } from "briefkasten";

/**
 * What one send of an event to a subscriber leaves behind, the same on every path (a default
 * subscriber's session, or the dispatcher): the meter's counts, and the delivery log's row of a
 * send without receipts.
 */

/** The counts of one send: a delivery, and a redelivery when it was asked for again or retried. */
export function sendCounts(redelivery: boolean): MeterEntry["counts"] {
  return { deliveries: 1, ...(redelivery ? { redeliveries: 1 } : {}) };
}

/** The log's row of a send without receipts: `delivered`, with how long the event waited. */
export function deliveredRow(send: {
  readonly event: StoredEvent;
  readonly subscriber: string;
  readonly instance: string | null;
  readonly attempt: number;
  readonly now: number;
  readonly redelivery: boolean;
}): Delivery {
  return {
    id: null,
    subscriber: send.subscriber,
    instance: send.instance,
    attempt: send.attempt,
    at: new Date(send.now).toISOString(),
    status: "delivered",
    latencyMs: Math.max(0, send.now - Date.parse(send.event.at)),
    durationMs: null,
    error: null,
    redelivery: send.redelivery,
  };
}
