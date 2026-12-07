import { renderTemplate, type DeliveryPolicy, type StoredEvent, type Tenant } from "briefkasten";
import { streamEvent } from "../stream";
import type { Effect } from "./effects";
import { capacityOf, leaseMs, policyOf } from "./policy";
import { deliveredRow, sendCounts } from "./sent";
import { logAfter } from "../log-after";
import { ownerOf } from "./rendezvous";
import { pick, type Candidate } from "./strategies";
import type { OpenDelivery } from "./store";
import {
  groupKey,
  MAX_PARKED,
  SENT_MEMORY,
  subscriberWants,
  type Core,
  type Live,
  type Run,
} from "./run";

export interface Sending {
  readonly sendTo: SendTo;
  /** Pumps the groups a call touched. */
  readonly finish: (run: Run) => Promise<readonly Effect[]>;
}

type SendTo = (
  run: Run,
  policy: DeliveryPolicy,
  connection: Live,
  event: StoredEvent,
  options?: {
    readonly previous?: OpenDelivery;
    readonly key?: string | null;
    readonly redelivery?: boolean;
  },
) => Promise<void>;

/** The room an instance has: its capacity less what it holds; unbounded without a cap. */
function roomOf(
  tenant: Tenant,
  policy: DeliveryPolicy,
  connection: Live,
  inFlight: ReadonlyMap<string, number>,
): number {
  const capacity = capacityOf(policy, connection.prefetch, tenant.limits.delivery.maxInFlight);
  return capacity === null
    ? Number.POSITIVE_INFINITY
    : capacity - (inFlight.get(connection.instance) ?? 0);
}

export async function keyOf(policy: DeliveryPolicy, event: StoredEvent): Promise<string | null> {
  if (policy.mode !== "one" || policy.strategy.kind !== "sticky") {
    return null;
  }
  return (await renderTemplate(policy.strategy.key, { event })) ?? null;
}

/** How events go out: one send, and the pumps that hand out what a group can take. */
export function createSending(core: Core): Sending {
  const { store, events, runtime, connections, newId } = core;
  const roundRobin = new Map<string, number>();

  /**
   * Sends an event to an instance: as it is without receipts, or as a delivery with an id and
   * a lease, kept open until its receipt. `previous` is the open delivery this attempt follows.
   */
  async function sendTo(
    run: Run,
    policy: DeliveryPolicy,
    connection: Live,
    event: StoredEvent,
    options: {
      readonly previous?: OpenDelivery;
      readonly key?: string | null;
      readonly redelivery?: boolean;
    } = {},
  ): Promise<void> {
    const { tenant, subscriber, instance } = connection;
    const previous = options.previous;
    const redelivery = options.redelivery ?? previous?.redelivery ?? false;
    const attempt = (previous?.attempt ?? 0) + 1;
    const latencyMs = Math.max(0, run.now - Date.parse(event.at));
    connection.sent.add(event.id);
    if (connection.sent.size > SENT_MEMORY) {
      for (const oldest of connection.sent) {
        connection.sent.delete(oldest);
        break;
      }
    }
    run.meter(tenant, subscriber, event, sendCounts(redelivery || attempt > 1));
    const receipts = policy.receipts;
    if (receipts === null) {
      if (previous !== undefined) {
        await store.delete(tenant, previous.id);
      }
      run.send(connection, { kind: "event", event: streamEvent(event) });
      run.effects.push({
        kind: "record",
        tenant,
        eventId: event.id,
        delivery: deliveredRow({
          event,
          subscriber,
          instance: policy.mode === "one" ? instance : null,
          attempt,
          now: run.now,
          redelivery,
        }),
      });
      return;
    }
    const lease = leaseMs(policy);
    const id = newId();
    const next: OpenDelivery = {
      id,
      tenant,
      subscriber,
      eventId: event.id,
      instance,
      state: "inflight",
      attempt,
      stickyKey: options.key ?? previous?.stickyKey ?? null,
      leaseUntil: run.now + lease,
      notBefore: null,
      goneSince: null,
      lastError: previous?.lastError ?? null,
      updated: run.now,
      past: previous === undefined ? [] : [...previous.past, previous.id],
      redelivery,
    };
    if (previous === undefined) {
      await store.put(next);
    } else {
      await store.replace(previous.id, next);
    }
    run.send(connection, {
      kind: "event",
      event: streamEvent(event),
      delivery: { id, attempt, leaseMs: lease },
    });
    run.effects.push({
      kind: "record",
      tenant,
      eventId: event.id,
      delivery: {
        id,
        subscriber,
        instance,
        attempt,
        at: new Date(run.now).toISOString(),
        status: "pending",
        latencyMs,
        durationMs: null,
        error: null,
        redelivery,
      },
    });
    run.wakeAt(run.now + lease);
  }

  /**
   * Hands out what a `one` group can take now: due retries, then parked events whose key and
   * owner allow, then the log after the cursor, while an instance has room.
   */
  async function pumpOne(
    run: Run,
    tenant: Tenant,
    subscriber: string,
    policy: DeliveryPolicy & { readonly mode: "one" },
  ): Promise<void> {
    const instances = connections.instancesOf(tenant.name, subscriber);
    if (instances.size === 0) {
      return;
    }
    const open = await store.list({
      tenant: tenant.name,
      subscriber,
      states: ["parked", "inflight", "retry"],
    });
    const inFlight = new Map<string, number>();
    const busyKeys = new Set<string>();
    const ordered = policy.receipts !== null && policy.strategy.kind === "sticky";
    for (const row of open) {
      if (row.state === "inflight" && row.instance !== null) {
        inFlight.set(row.instance, (inFlight.get(row.instance) ?? 0) + 1);
      }
      if (ordered && row.state !== "parked" && row.stickyKey !== null) {
        busyKeys.add(row.stickyKey);
      }
    }
    const room = (connection: Live): number => roomOf(tenant, policy, connection, inFlight);
    const took = (connection: Live, key: string | null): void => {
      inFlight.set(connection.instance, (inFlight.get(connection.instance) ?? 0) + 1);
      if (ordered && key !== null) {
        busyKeys.add(key);
      }
    };
    const rr = groupKey(tenant.name, subscriber);
    /** The instance for an event: the key's owner, or the strategy's choice among those with room. */
    const choose = (
      targets: readonly Live[],
      key: string | null,
      avoid: string | null,
    ): Live | undefined => {
      if (key !== null) {
        const owner = ownerOf(
          key,
          targets.map((each) => each.instance),
        );
        const found = targets.find((each) => each.instance === owner);
        return found !== undefined && room(found) > 0 ? found : undefined;
      }
      const roomy = targets.filter((each) => room(each) > 0);
      const others = roomy.filter((each) => each.instance !== avoid);
      const candidates: Candidate[] = (others.length > 0 ? others : roomy).map((each) => ({
        instance: each.instance,
        inFlight: inFlight.get(each.instance) ?? 0,
      }));
      const chosen = pick(
        policy.strategy.kind,
        candidates,
        roundRobin.get(rr) ?? 0,
        runtime.random,
      );
      roundRobin.set(rr, chosen.next);
      return targets.find((each) => each.instance === chosen.instance);
    };
    const targetsFor = (event: StoredEvent): Live[] =>
      [...instances.values()].filter((each) => each.wants(event));

    // Due retries, then parked events, in log order.
    for (const row of open) {
      const due = row.state === "retry" && (row.notBefore ?? 0) <= run.now;
      if (!due && row.state !== "parked") {
        continue;
      }
      if (row.state === "parked" && row.stickyKey !== null && busyKeys.has(row.stickyKey)) {
        continue;
      }
      const event = await events.get(tenant.name, row.eventId);
      if (event === undefined) {
        // Pruned meanwhile: nothing is left to deliver.
        await store.delete(tenant.name, row.id);
        continue;
      }
      const target = choose(targetsFor(event), row.stickyKey, row.instance);
      if (target === undefined) {
        continue;
      }
      took(target, row.stickyKey);
      await sendTo(run, policy, target, event, { previous: row, key: row.stickyKey });
    }

    // The log after the cursor.
    let parked = open.filter((row) => row.state === "parked").length;
    let cursor = await store.cursor(tenant.name, subscriber);
    if (cursor === undefined) {
      cursor = (await events.newest(tenant.name)) ?? null;
      await store.setCursor(tenant.name, subscriber, cursor);
    }
    const live = [...instances.values()];
    for await (const item of logAfter(events, tenant.name, cursor ?? undefined)) {
      if (item.kind === "gap") {
        for (const each of live) {
          run.send(each, { kind: "gap", since: item.since });
        }
        cursor = null;
        continue;
      }
      const event = item.event;
      if (policy.strategy.kind !== "sticky" && live.every((each) => room(each) <= 0)) {
        break;
      }
      if (!subscriberWants(tenant, subscriber, event)) {
        cursor = event.id;
        continue;
      }
      const targets = targetsFor(event);
      if (targets.length === 0) {
        run.note(
          { tenant: tenant.name, subscriber, eventId: event.id, instance: null, attempt: 1 },
          "skipped",
        );
        cursor = event.id;
        continue;
      }
      const key = await keyOf(policy, event);
      const target = key !== null && busyKeys.has(key) ? undefined : choose(targets, key, null);
      if (target === undefined) {
        if (key === null || parked >= MAX_PARKED) {
          break;
        }
        parked += 1;
        await store.put({
          id: newId(),
          tenant: tenant.name,
          subscriber,
          eventId: event.id,
          instance: null,
          state: "parked",
          attempt: 0,
          stickyKey: key,
          leaseUntil: null,
          notBefore: null,
          goneSince: null,
          lastError: null,
          updated: run.now,
          past: [],
          redelivery: false,
        });
        // Only a sticky group with receipts has room to run out of: its key waits in order.
        busyKeys.add(key);
        cursor = event.id;
        continue;
      }
      took(target, key);
      await sendTo(run, policy, target, event, { key });
      cursor = event.id;
    }
    await store.setCursor(tenant.name, subscriber, cursor);
  }

  /** Mode `all` with receipts: due retries go to the instance they failed on, when it is back. */
  async function pumpAll(
    run: Run,
    tenant: Tenant,
    subscriber: string,
    policy: DeliveryPolicy,
  ): Promise<void> {
    const instances = connections.instancesOf(tenant.name, subscriber);
    for (const row of await store.list({ tenant: tenant.name, subscriber, states: ["retry"] })) {
      const connection = row.instance === null ? undefined : instances.get(row.instance);
      if ((row.notBefore ?? 0) > run.now || connection === undefined) {
        continue;
      }
      const event = await events.get(tenant.name, row.eventId);
      if (event === undefined) {
        await store.delete(tenant.name, row.id);
        continue;
      }
      await sendTo(run, policy, connection, event, { previous: row });
    }
  }

  async function pump(run: Run, tenantName: string, subscriber: string): Promise<void> {
    const tenant = core.tenant(tenantName);
    const policy = policyOf(tenant, subscriber);
    if (tenant === undefined || policy === undefined || tenant.status !== "active") {
      return;
    }
    if (policy.mode === "one") {
      await pumpOne(run, tenant, subscriber, policy);
    } else if (policy.receipts !== null) {
      await pumpAll(run, tenant, subscriber, policy);
    }
  }

  /** Pumps the groups a call touched, and arms the timer for what is left. */
  async function finish(run: Run): Promise<readonly Effect[]> {
    for (const group of run.pumps) {
      const [tenant = "", subscriber = ""] = group.split("\u0000");
      await pump(run, tenant, subscriber);
    }
    return run.effects;
  }

  return { sendTo, finish };
}
