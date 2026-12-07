import type { DeliveryPolicy, Tenant } from "briefkasten";

/**
 * A subscriber's delivery policy as the dispatcher reads it from the live config: who sends its
 * events, how long an instance holds one, how much it may hold, and how long a dropped
 * connection keeps its leases.
 */

const MS = 1000;
/** How long a dropped connection keeps its leases for the same instance id to come back. */
export const GRACE_MS = 10_000;

/** A subscriber's policy, or nothing when the tenant has no such subscriber. */
export function policyOf(
  tenant: Tenant | undefined,
  subscriber: string,
): DeliveryPolicy | undefined {
  const token = tenant?.tokens[subscriber];
  return token?.scope === "subscribe" && token.delivery !== null ? token.delivery : undefined;
}

/**
 * Whether the dispatcher sends a subscriber's events: in mode `one`, or with receipts. Anyone
 * else's stream is today's: every connection, every event, nothing tracked.
 */
export function dispatched(policy: DeliveryPolicy): boolean {
  return policy.mode === "one" || policy.receipts !== null;
}

/** How long an instance holds an event before it counts as lost. */
export function leaseMs(policy: DeliveryPolicy): number {
  return (policy.receipts?.timeoutSeconds ?? 0) * MS;
}

/** The grace of a dropped connection: 10 seconds, or the timeout when that is shorter. */
export function graceMs(policy: DeliveryPolicy): number {
  return policy.receipts === null ? GRACE_MS : Math.min(GRACE_MS, leaseMs(policy));
}

/**
 * How many events one instance may hold at once: the policy's prefetch, the connection's own
 * lower one, and the plan's cap; `null` is unbounded. Without receipts nothing is ever held.
 */
export function capacityOf(
  policy: DeliveryPolicy,
  connection: number | null,
  maxInFlight: number | null,
): number | null {
  if (policy.receipts === null || policy.mode !== "one") {
    return null;
  }
  const caps = [policy.prefetch, connection, maxInFlight].filter(
    (each): each is number => each !== null,
  );
  return caps.length === 0 ? null : Math.min(...caps);
}
