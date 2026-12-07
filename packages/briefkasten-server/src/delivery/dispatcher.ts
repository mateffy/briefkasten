import {
  base62Token,
  type ClientMessage,
  type EventStore,
  type Runtime,
  type StoredEvent,
  type Tenant,
} from "briefkasten";
import { retryDelayMs } from "./backoff";
import type { ConnectionId, Effect } from "./effects";
import { createLetters, type Letters, type Outcome } from "./letters";
import { createOutcomes } from "./outcomes";
import { capacityOf, dispatched, leaseMs, policyOf } from "./policy";
import {
  Connections,
  groupKey,
  MAX_EXTEND,
  Run,
  subscriberWants,
  type ConnectionRequest,
  type InstanceStatus,
  type Live,
  type Sender,
} from "./run";
import { createSending, keyOf } from "./sending";
import type { DeliveryStore } from "./store";

/**
 * The dispatcher: how the events of a subscriber in mode `one` or with receipts reach its
 * instances, and what becomes of each. It is pure: no timers, no sockets; it reads and writes
 * its state through `DeliveryStore` and the event log, and answers effects a driver carries out
 * (`./effects`). Its calls must not overlap: the driver runs them one at a time.
 *
 * - Mode `one`: each subscriber has a group cursor in the event log. While an instance has
 *   room, the dispatcher takes the next events after the cursor, picks an instance by the
 *   strategy, and moves the cursor on. Events that arrive while no instance is connected wait
 *   in the log; the first instance to connect gets them.
 * - Receipts: every send is a delivery with an id and a lease. `done` settles it; `failed`, a
 *   timeout or a connection lost past the grace costs an attempt and retries it with the
 *   backoff (another instance in mode `one`, the same in mode `all`); after the last attempt it
 *   is a dead letter.
 */

const ID_LENGTH = 12;

export interface DispatcherDeps {
  readonly store: DeliveryStore;
  readonly events: EventStore;
  readonly runtime: Runtime;
  /** The tenant as the live config has it. */
  readonly tenant: (name: string) => Tenant | undefined;
  readonly log?: (message: string) => void;
}

export interface Dispatcher extends Letters {
  connect(request: ConnectionRequest): Promise<readonly Effect[]>;
  disconnect(connection: ConnectionId): Promise<readonly Effect[]>;
  /**
   * A new deliverable event (its subscribers in mode `one` take it from the log), or one asked
   * for again (`redelivery`) or released from hold (`direct`), which goes out by itself.
   */
  offer(
    event: StoredEvent,
    options?: {
      readonly subscriber?: string;
      readonly redelivery?: boolean;
      readonly direct?: boolean;
    },
  ): Promise<Outcome>;
  /** An `all` connection's own catch-up: one event for it, tracked. */
  offerTo(connection: ConnectionId, event: StoredEvent): Promise<readonly Effect[]>;
  /** A client's receipts or extends. */
  receive(sender: Sender, message: ClientMessage): Promise<readonly Effect[]>;
  /** The timers: leases run out, retries come due, graces end. */
  tick(): Promise<readonly Effect[]>;
  /** After a start: every open delivery's instance counts as gone now, and the timer is armed. */
  restore(): Promise<readonly Effect[]>;
  /** The events open deliveries refer to: pruning keeps them. */
  inUse(tenant: string): Promise<ReadonlySet<string>>;
  instances(tenant: string, subscriber: string): readonly InstanceStatus[];
  /** Whether a connection is one the dispatcher sends to. */
  has(connection: ConnectionId): boolean;
}

export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  const { store, runtime } = deps;
  const log = deps.log ?? ((): void => undefined);
  const connections = new Connections();
  const core = {
    store,
    events: deps.events,
    runtime,
    tenant: deps.tenant,
    connections,
    newId: (): string => base62Token("dl", runtime.random).slice(0, "dl".length + 1 + ID_LENGTH),
  };
  const sending = createSending(core);
  const outcomes = createOutcomes(core);
  const { sendTo, finish } = sending;
  const { onReceipt, arm, tickNow, markGone } = outcomes;
  const instancesOf = (tenant: string, subscriber: string): Map<string, Live> =>
    connections.instancesOf(tenant, subscriber);

  const dispatcher: Dispatcher = {
    ...createLetters(core, sending, outcomes),

    async connect(request) {
      const run = new Run(runtime.now());
      const connection: Live = {
        ...request,
        connectedAt: run.now,
        lastReceiptAt: null,
        sent: new Set(),
      };
      connections.add(connection);
      const tenant = deps.tenant(request.tenant);
      const policy = policyOf(tenant, request.subscriber);
      if (tenant === undefined || policy === undefined || !dispatched(policy)) {
        return run.effects;
      }
      run.send(connection, {
        kind: "hello",
        hello: {
          instance: request.instance,
          subscriber: request.subscriber,
          mode: policy.mode,
          receipts:
            policy.receipts === null
              ? null
              : {
                  timeoutMs: leaseMs(policy),
                  errors: policy.receipts.errors,
                  retryMs: retryDelayMs(policy.receipts.backoff, 1),
                },
          prefetch: capacityOf(policy, request.prefetch, tenant.limits.delivery.maxInFlight),
        },
      });
      // The same instance back within the grace keeps its leases.
      for (const row of await store.list({
        tenant: request.tenant,
        subscriber: request.subscriber,
        instance: request.instance,
        states: ["inflight", "retry"],
      })) {
        if (row.goneSince !== null) {
          await store.put({ ...row, goneSince: null });
        }
      }
      run.pumps.add(groupKey(request.tenant, request.subscriber));
      await finish(run);
      await arm(run);
      return run.effects;
    },

    async disconnect(connectionId) {
      const run = new Run(runtime.now());
      const connection = connections.remove(connectionId);
      if (connection === undefined) {
        return run.effects;
      }
      const rows = await store.list({
        tenant: connection.tenant,
        subscriber: connection.subscriber,
        instance: connection.instance,
        states: ["inflight", "retry"],
      });
      if (await markGone(run, rows)) {
        await arm(run);
      }
      return run.effects;
    },

    async offer(event, options = {}) {
      const run = new Run(runtime.now());
      const tenant = deps.tenant(event.tenant);
      let count = 0;
      if (tenant?.status !== "active") {
        return { effects: run.effects, count };
      }
      for (const [name] of Object.entries(tenant.tokens)) {
        const policy = policyOf(tenant, name);
        const named = options.subscriber === undefined || options.subscriber === name;
        if (
          policy === undefined ||
          !dispatched(policy) ||
          !named ||
          !subscriberWants(tenant, name, event)
        ) {
          continue;
        }
        const instances = [...instancesOf(tenant.name, name).values()].filter((each) =>
          each.wants(event),
        );
        if (policy.mode === "all") {
          for (const connection of instances) {
            const open = await store.list({
              tenant: tenant.name,
              subscriber: name,
              eventId: event.id,
              instance: connection.instance,
            });
            if (
              open.length === 0 &&
              (options.redelivery === true || !connection.sent.has(event.id))
            ) {
              await sendTo(run, policy, connection, event, {
                redelivery: options.redelivery ?? false,
              });
              count += 1;
            }
          }
          continue;
        }
        const cursor = await store.cursor(tenant.name, name);
        const behind = cursor === null || (cursor !== undefined && event.id <= cursor);
        const asked = options.redelivery === true || (options.direct === true && behind);
        const open = await store.list({ tenant: tenant.name, subscriber: name, eventId: event.id });
        if (asked && open.length === 0) {
          await store.put({
            id: core.newId(),
            tenant: tenant.name,
            subscriber: name,
            eventId: event.id,
            instance: null,
            state: "retry",
            attempt: 0,
            stickyKey: await keyOf(policy, event),
            leaseUntil: null,
            notBefore: run.now,
            goneSince: null,
            lastError: null,
            updated: run.now,
            past: [],
            redelivery: options.redelivery === true,
          });
          count += instances.length > 0 ? 1 : 0;
        }
        run.pumps.add(groupKey(tenant.name, name));
      }
      await finish(run);
      await arm(run);
      return { effects: run.effects, count };
    },

    async offerTo(connectionId, event) {
      const run = new Run(runtime.now());
      const connection = connections.get(connectionId);
      const tenant = connection === undefined ? undefined : deps.tenant(connection.tenant);
      const policy = connection === undefined ? undefined : policyOf(tenant, connection.subscriber);
      if (connection === undefined || policy?.mode !== "all" || connection.sent.has(event.id)) {
        return run.effects;
      }
      const open = await store.list({
        tenant: connection.tenant,
        subscriber: connection.subscriber,
        eventId: event.id,
        instance: connection.instance,
      });
      if (open.length === 0) {
        await sendTo(run, policy, connection, event);
      } else {
        connection.sent.add(event.id);
      }
      return run.effects;
    },

    async receive(sender, message) {
      const run = new Run(runtime.now());
      for (const each of instancesOf(sender.tenant, sender.subscriber).values()) {
        if (each.instance === sender.instance) {
          each.lastReceiptAt = run.now;
        }
      }
      let ignored = 0;
      if (message.type === "receipts") {
        for (const receipt of message.receipts) {
          if (!(await onReceipt(run, sender, receipt))) {
            ignored += 1;
          }
        }
      } else {
        for (const extension of message.deliveries) {
          const row = await store.find(sender.tenant, extension.delivery);
          const policy = policyOf(deps.tenant(sender.tenant), sender.subscriber);
          if (
            row?.subscriber !== sender.subscriber ||
            row.id !== extension.delivery ||
            row.state !== "inflight" ||
            policy === undefined
          ) {
            ignored += 1;
            continue;
          }
          const timeout = leaseMs(policy);
          const leaseUntil = run.now + Math.min(extension.leaseMs ?? timeout, MAX_EXTEND * timeout);
          await store.put({ ...row, leaseUntil, updated: run.now });
          run.wakeAt(leaseUntil);
        }
      }
      if (ignored > 0) {
        log(
          `${sender.tenant}/${sender.subscriber}: ignored ${ignored} receipt(s) or extend(s) for deliveries that are settled or unknown (duplicateReceipts)`,
        );
      }
      await finish(run);
      await arm(run);
      return run.effects;
    },

    async tick() {
      const run = new Run(runtime.now());
      await tickNow(run);
      await finish(run);
      await arm(run);
      return run.effects;
    },

    async restore() {
      const run = new Run(runtime.now());
      const rows = await store.list({});
      // A subscriber that went while the gateway was down leaves nothing behind.
      for (const row of rows) {
        if (policyOf(deps.tenant(row.tenant), row.subscriber) === undefined) {
          await store.dropSubscriber(row.tenant, row.subscriber);
        }
      }
      await markGone(run, await store.list({ states: ["inflight", "retry"] }));
      await arm(run);
      return run.effects;
    },

    async inUse(tenantName) {
      return new Set((await store.list({ tenant: tenantName })).map((row) => row.eventId));
    },

    instances(tenantName, subscriber) {
      return connections.statuses(tenantName, subscriber);
    },

    has(connectionId) {
      return connections.get(connectionId) !== undefined;
    },
  };
  return dispatcher;
}
