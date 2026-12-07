import {
  BriefkastenError,
  deliveryRefusal,
  type DeliveryPolicy,
  type Tenant,
  type Token,
  type UsageRow,
} from "briefkasten";
import {
  DEFAULT_PAGE,
  summary,
  type CallContext,
  type Handlers,
  type ManagementDeps,
  type Scope,
} from "./management-scope";
import { subscribersOf } from "./routing";

/**
 * The handlers of delivery: a subscriber's status now (its connected instances and what each
 * holds, what waits, its error rate), and its dead letters (list, replay, drop).
 */

type DeliveryOperations =
  | "delivery.status"
  | "deadLetters.list"
  | "deadLetters.replay"
  | "deadLetters.drop";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The backlog is counted up to this many events. */
const BACKLOG_LIMIT = 10_000;

/** Refuses a delivery policy the tenant's plan does not allow, naming its field. */
export function checkDelivery(tenant: Tenant, policy: DeliveryPolicy): void {
  const refusal = deliveryRefusal(policy, tenant.limits.delivery);
  if (refusal !== undefined) {
    throw new BriefkastenError("limit", `${refusal.field}: ${refusal.message}`);
  }
}

/** A subscriber of the tenant, with its delivery policy, or `not_found`. */
export function subscriberOf(
  tenant: Tenant,
  name: string,
): Token & { readonly delivery: DeliveryPolicy } {
  const token = tenant.tokens[name];
  if (token?.scope !== "subscribe" || token.delivery === null) {
    throw new BriefkastenError("not_found", `no subscriber ${name}`);
  }
  return { ...token, delivery: token.delivery };
}

function rateOf(
  rows: readonly UsageRow[],
  subscriber: string,
): { done: number; failed: number; rate: number | null } {
  const row = rows.find((each) => each.subscriber === subscriber);
  const done = row?.deliveriesDone ?? 0;
  const failed = row?.deliveryFailures ?? 0;
  return { done, failed, rate: done + failed === 0 ? null : failed / (done + failed) };
}

export function deliveryHandlers(
  deps: ManagementDeps,
  scope: Scope,
): Pick<Handlers, DeliveryOperations> {
  const { store, delivery, driver, runtime } = deps;
  const { tenantFor, checkUnlimited, summaryOf } = scope;

  function subscriberFor(
    context: CallContext,
    name: string,
  ): { tenant: Tenant; policy: DeliveryPolicy } {
    const tenant = tenantFor(context);
    checkUnlimited(context);
    return { tenant, policy: subscriberOf(tenant, name).delivery };
  }

  async function backlogOf(tenant: Tenant, subscriber: string): Promise<number> {
    const cursor = await delivery.cursor(tenant.name, subscriber);
    const page = await store.after(tenant.name, cursor ?? undefined, BACKLOG_LIMIT);
    return page.events.filter((event) => subscribersOf(tenant, event).includes(subscriber)).length;
  }

  return {
    "delivery.status": async (input, context) => {
      const { tenant, policy } = subscriberFor(context, input.subscriber);
      const open = await delivery.list({ tenant: tenant.name, subscriber: input.subscriber });
      const count = (state: string): number => open.filter((row) => row.state === state).length;
      const now = runtime.now();
      const usage = (from: number): Promise<readonly UsageRow[]> =>
        store.usage(tenant.name, { from, to: now, by: ["subscriber"] });
      return {
        subscriber: input.subscriber,
        delivery: policy,
        instances: driver.instances(tenant.name, input.subscriber).map((each) => ({
          instance: each.instance,
          connections: each.connections,
          inFlight: open.filter((row) => row.state === "inflight" && row.instance === each.instance)
            .length,
          connectedAt: new Date(each.connectedAt).toISOString(),
          lastReceiptAt:
            each.lastReceiptAt === null ? null : new Date(each.lastReceiptAt).toISOString(),
        })),
        backlog: policy.mode === "one" ? await backlogOf(tenant, input.subscriber) : null,
        parked: count("parked"),
        retrying: count("retry"),
        dead: count("dead"),
        errorRate: {
          lastHour: rateOf(await usage(now - HOUR_MS), input.subscriber),
          lastDay: rateOf(await usage(now - DAY_MS), input.subscriber),
        },
      };
    },
    "deadLetters.list": async (input, context) => {
      const tenant = tenantFor(context);
      checkUnlimited(context);
      if (input.subscriber !== undefined) {
        subscriberOf(tenant, input.subscriber);
      }
      const limit = input.limit ?? DEFAULT_PAGE;
      const letters = (
        await delivery.list({
          tenant: tenant.name,
          states: ["dead"],
          ...(input.subscriber === undefined ? {} : { subscriber: input.subscriber }),
        })
      )
        .filter((row) => input.before === undefined || row.eventId < input.before)
        .toReversed()
        .slice(0, limit);
      const deadLetters = [];
      for (const row of letters) {
        const event = await store.get(tenant.name, row.eventId);
        if (event !== undefined) {
          deadLetters.push({
            subscriber: row.subscriber,
            id: row.eventId,
            delivery: row.id,
            instance: row.instance,
            attempts: Math.max(1, row.attempt),
            lastError: row.lastError,
            diedAt: new Date(row.updated).toISOString(),
            key: row.stickyKey,
            event: summary(await summaryOf(tenant, event)),
          });
        }
      }
      const last = letters.at(-1);
      return {
        deadLetters,
        next: last !== undefined && letters.length === limit ? last.eventId : null,
      };
    },
    "deadLetters.replay": async (input, context) => {
      const { tenant } = subscriberFor(context, input.subscriber);
      const replayed = await driver.replay(tenant.name, input.subscriber, input.ids ?? "all");
      return { replayed };
    },
    "deadLetters.drop": async (input, context) => {
      const { tenant } = subscriberFor(context, input.subscriber);
      const dropped = await driver.drop(tenant.name, input.subscriber, input.ids ?? "all");
      return { dropped };
    },
  };
}
