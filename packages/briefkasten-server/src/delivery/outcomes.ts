import { trimError, type Receipt, type ReceiptError, type Receipts } from "briefkasten";
import { retryDelayMs } from "./backoff";
import { graceMs, policyOf } from "./policy";
import type { OpenDelivery } from "./store";
import { groupKey, MAX_DEAD, type Core, type Run, type Sender } from "./run";

export interface Outcomes {
  readonly onReceipt: (run: Run, sender: Sender, receipt: Receipt) => Promise<boolean>;
  /** Arms the timer for the earliest deadline left. */
  readonly arm: (run: Run) => Promise<void>;
  readonly tickNow: (run: Run) => Promise<void>;
  readonly markGone: (run: Run, rows: readonly OpenDelivery[]) => Promise<boolean>;
}

/** What becomes of a delivery: done, failed, timed out, lost, dead; and the timers for it. */
export function createOutcomes(core: Core): Outcomes {
  const { store, events, connections } = core;

  async function dead(run: Run, row: OpenDelivery, lastError: ReceiptError | null): Promise<void> {
    await store.put({
      ...row,
      state: "dead",
      leaseUntil: null,
      notBefore: null,
      goneSince: null,
      lastError,
      updated: run.now,
    });
    const event = await events.get(row.tenant, row.eventId);
    run.meter(row.tenant, row.subscriber, event, { deadLetters: 1 });
    run.note(row, "dead", lastError);
    const letters = await store.list({
      tenant: row.tenant,
      subscriber: row.subscriber,
      states: ["dead"],
    });
    const over = letters.length - MAX_DEAD;
    for (const oldest of letters
      .toSorted((a, b) => a.updated - b.updated)
      .slice(0, Math.max(0, over))) {
      await store.delete(oldest.tenant, oldest.id);
      run.note(oldest, "dropped");
    }
    run.pumps.add(groupKey(row.tenant, row.subscriber));
  }

  /** A failed attempt: it costs an attempt, then waits for its retry, or is a dead letter. */
  async function fail(
    run: Run,
    receipts: Receipts,
    row: OpenDelivery,
    status: "failed" | "timeout" | "lost",
    more: {
      readonly retryIn?: number;
      readonly error?: ReceiptError;
      readonly durationMs?: number;
    } = {},
  ): Promise<void> {
    const error = receipts.errors && more.error !== undefined ? trimError(more.error) : null;
    run.outcome(row, row.id, status, {
      error,
      ...(more.durationMs === undefined ? {} : { durationMs: more.durationMs }),
    });
    const event = await events.get(row.tenant, row.eventId);
    run.meter(row.tenant, row.subscriber, event, { deliveryFailures: 1 });
    if (row.attempt >= receipts.attempts) {
      await dead(run, row, error ?? row.lastError);
      return;
    }
    const notBefore =
      run.now + retryDelayMs(receipts.backoff, row.attempt, more.retryIn, core.runtime.random);
    await store.put({
      ...row,
      state: "retry",
      leaseUntil: null,
      notBefore,
      goneSince: null,
      lastError: error ?? row.lastError,
      updated: run.now,
    });
    run.wakeAt(notBefore);
    run.pumps.add(groupKey(row.tenant, row.subscriber));
  }

  /** The event is handled: its delivery goes, and whoever else holds it is told. */
  async function settle(run: Run, row: OpenDelivery, receipt: Receipt): Promise<void> {
    await store.delete(row.tenant, row.id);
    run.outcome(row, receipt.delivery, "done", { durationMs: receipt.durationMs });
    if (receipt.delivery !== row.id && row.state === "inflight") {
      run.outcome(row, row.id, "abandoned");
      const holder = connections.holderOf(row);
      if (holder !== undefined) {
        run.send(holder, { kind: "revoke", delivery: row.id, reason: "settled" });
      }
    }
    const event = await events.get(row.tenant, row.eventId);
    run.meter(row.tenant, row.subscriber, event, { deliveriesDone: 1 });
    run.pumps.add(groupKey(row.tenant, row.subscriber));
  }

  async function onReceipt(run: Run, sender: Sender, receipt: Receipt): Promise<boolean> {
    const row = await store.find(sender.tenant, receipt.delivery);
    if (row?.subscriber !== sender.subscriber || row.state === "parked") {
      return false;
    }
    const receipts = policyOf(core.tenant(sender.tenant), sender.subscriber)?.receipts;
    if (receipts === undefined || receipts === null) {
      return false;
    }
    if (receipt.outcome === "done") {
      await settle(run, row, receipt);
      return true;
    }
    // A failure counts only for the attempt that holds the event: after a timeout, it is spent.
    if (row.id !== receipt.delivery || row.state !== "inflight") {
      return false;
    }
    await fail(run, receipts, row, "failed", {
      ...(receipt.retryIn === undefined ? {} : { retryIn: receipt.retryIn }),
      ...(receipt.error === undefined ? {} : { error: receipt.error }),
      durationMs: receipt.durationMs,
    });
    return true;
  }

  // ── Timers ─────────────────────────────────────────────────────────────────

  /** The earliest deadline among what is open: a lease, a grace, a retry not due yet. */
  async function arm(run: Run): Promise<void> {
    let earliest = Number.POSITIVE_INFINITY;
    for (const row of await store.list({ states: ["inflight", "retry"] })) {
      const policy = policyOf(core.tenant(row.tenant), row.subscriber);
      if (policy === undefined) {
        continue;
      }
      const at =
        row.goneSince === null
          ? row.state === "inflight"
            ? (row.leaseUntil ?? 0)
            : (row.notBefore ?? 0)
          : row.goneSince + graceMs(policy);
      // A retry that is due waits for room, not for a time: a receipt or a connection pumps it.
      if (at > run.now) {
        earliest = Math.min(earliest, at);
      }
    }
    if (earliest !== Number.POSITIVE_INFINITY) {
      run.wakeAt(earliest);
    }
  }

  async function tickNow(run: Run): Promise<void> {
    for (const row of await store.list({ states: ["inflight", "retry"] })) {
      const policy = policyOf(core.tenant(row.tenant), row.subscriber);
      const receipts = policy?.receipts;
      if (policy === undefined || receipts === undefined || receipts === null) {
        continue;
      }
      const group = groupKey(row.tenant, row.subscriber);
      if (row.goneSince !== null) {
        if (row.goneSince + graceMs(policy) > run.now) {
          continue;
        }
        if (policy.mode === "all") {
          // An instance that left for good: the others got their own copies.
          await store.delete(row.tenant, row.id);
          if (row.state === "inflight") {
            run.outcome(row, row.id, "abandoned");
          } else {
            run.note(row, "abandoned");
          }
        } else if (row.state === "inflight") {
          await fail(run, receipts, row, "lost");
        }
        continue;
      }
      if (row.state === "inflight" && (row.leaseUntil ?? 0) <= run.now) {
        const holder = connections.holderOf(row);
        if (holder !== undefined) {
          run.send(holder, { kind: "revoke", delivery: row.id, reason: "expired" });
        }
        await fail(run, receipts, row, "timeout");
      } else if (row.state === "retry" && (row.notBefore ?? 0) <= run.now) {
        run.pumps.add(group);
      }
    }
  }

  /** Marks the open deliveries of instances that are not connected as gone since now. */
  async function markGone(run: Run, rows: readonly OpenDelivery[]): Promise<boolean> {
    let marked = false;
    for (const row of rows) {
      const policy = policyOf(core.tenant(row.tenant), row.subscriber);
      const tracked = row.state === "inflight" || policy?.mode === "all";
      if (row.goneSince === null && tracked && connections.holderOf(row) === undefined) {
        await store.put({ ...row, goneSince: run.now });
        marked = true;
      }
    }
    return marked;
  }

  return { onReceipt, arm, tickNow, markGone };
}
