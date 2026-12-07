import type { Tenant } from "briefkasten";
import type { Effect } from "./effects";
import { policyOf } from "./policy";
import type { Sending } from "./sending";
import type { OpenDelivery } from "./store";
import { groupKey, Run, type Core } from "./run";
import type { Outcomes } from "./outcomes";

/** A call's effects and how many dead letters (or instances) it concerned. */
export interface Outcome {
  readonly effects: readonly Effect[];
  readonly count: number;
}

export interface Letters {
  replay(tenant: string, subscriber: string, ids: readonly string[] | "all"): Promise<Outcome>;
  drop(tenant: string, subscriber: string, ids: readonly string[] | "all"): Promise<Outcome>;
  /**
   * The config changed: what each subscriber's new policy (or its absence) means for what is
   * open. The gateway closes the subscriber's connections; its clients reconnect under it.
   */
  reconcile(before: Tenant | undefined, after: Tenant | undefined): Promise<readonly Effect[]>;
  /** Dead letters that died before `before` expire, with their events' hold. */
  expire(tenant: string, before: number): Promise<readonly Effect[]>;
}

/** Dead letters replayed, dropped and expired, and what a config change means for what is open. */
export function createLetters(core: Core, sending: Sending, outcomes: Outcomes): Letters {
  const { store, events, runtime, connections } = core;
  const { sendTo, finish } = sending;
  const { arm } = outcomes;

  return {
    async replay(tenantName, subscriber, ids) {
      const run = new Run(runtime.now());
      const policy = policyOf(core.tenant(tenantName), subscriber);
      const letters = (
        await store.list({ tenant: tenantName, subscriber, states: ["dead"] })
      ).filter((row) => ids === "all" || ids.includes(row.eventId));
      if (policy === undefined) {
        return { effects: run.effects, count: 0 };
      }
      for (const row of letters) {
        const back: OpenDelivery = {
          ...row,
          state: "retry",
          attempt: 0,
          notBefore: run.now,
          goneSince: null,
          updated: run.now,
          redelivery: true,
        };
        const away = policy.mode === "all" && connections.holderOf(row) === undefined;
        if (!away) {
          await store.put(back);
          continue;
        }
        // An `all` instance that is gone: every live instance gets its own copy instead.
        await store.delete(tenantName, row.id);
        const event = await events.get(tenantName, row.eventId);
        if (event !== undefined) {
          for (const connection of connections.instancesOf(tenantName, subscriber).values()) {
            await sendTo(run, policy, connection, event, { redelivery: true });
          }
        }
      }
      run.pumps.add(groupKey(tenantName, subscriber));
      await finish(run);
      await arm(run);
      return { effects: run.effects, count: letters.length };
    },

    async drop(tenantName, subscriber, ids) {
      const run = new Run(runtime.now());
      const letters = (
        await store.list({ tenant: tenantName, subscriber, states: ["dead"] })
      ).filter((row) => ids === "all" || ids.includes(row.eventId));
      for (const row of letters) {
        await store.delete(tenantName, row.id);
        run.note(row, "dropped");
      }
      return { effects: run.effects, count: letters.length };
    },

    async reconcile(before, after) {
      const run = new Run(runtime.now());
      const name = after?.name ?? before?.name;
      if (name === undefined) {
        return run.effects;
      }
      const subscribers = new Set([
        ...Object.keys(before?.tokens ?? {}),
        ...Object.keys(after?.tokens ?? {}),
      ]);
      for (const subscriber of subscribers) {
        const was = policyOf(before, subscriber);
        const is = policyOf(after, subscriber);
        if (JSON.stringify(was) === JSON.stringify(is)) {
          continue;
        }
        if (is === undefined) {
          await store.dropSubscriber(name, subscriber);
          continue;
        }
        if (is.mode === "one" && (await store.cursor(name, subscriber)) === undefined) {
          // A subscriber that becomes `one` takes the events from now on.
          await store.setCursor(name, subscriber, (await events.newest(name)) ?? null);
        }
        if (is.mode === "all") {
          await store.dropCursor(name, subscriber);
          for (const row of await store.list({ tenant: name, subscriber, states: ["parked"] })) {
            await store.delete(name, row.id);
          }
        }
        if (is.receipts === null) {
          for (const row of await store.list({
            tenant: name,
            subscriber,
            states: ["inflight", "retry"],
          })) {
            await store.delete(name, row.id);
            if (row.state === "inflight") {
              run.outcome(row, row.id, "abandoned");
            } else {
              run.note(row, "abandoned");
            }
          }
        }
      }
      return run.effects;
    },

    async expire(tenantName, before) {
      const run = new Run(runtime.now());
      for (const row of await store.list({ tenant: tenantName, states: ["dead"] })) {
        if (row.updated < before) {
          await store.delete(tenantName, row.id);
          run.note(row, "dropped");
        }
      }
      return run.effects;
    },
  };
}
