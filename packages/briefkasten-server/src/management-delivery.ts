import {
  BriefkastenError,
  DEFAULT_GRACE_SECONDS,
  deliveryRefusal,
  endpointPolicyRefusal,
  endpointUrlRefusal,
  liveSecrets,
  newEndpointId,
  newWebhookSecret,
  type DeliveryPolicy,
  type Endpoint,
  type EndpointChange,
  type NewEndpoint,
  type Runtime,
  type EndpointView,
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
import { challengeEndpoint } from "./delivery/push";

/**
 * The handlers of delivery: a subscriber's status now (its connected instances and what each
 * holds, what waits, its error rate), and its dead letters (list, replay, drop).
 */

type DeliveryOperations =
  | "subscribers.enableEndpoint"
  | "subscribers.verifyEndpoint"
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

/**
 * Refuses an endpoint and a delivery policy that do not go together, and an endpoint URL this
 * instance does not POST to (the hosted service: only https, only the internet).
 */
export function checkEndpoint(
  deps: Pick<ManagementDeps, "state">,
  url: string | undefined,
  delivery: DeliveryPolicy,
): void {
  if (url === undefined) {
    return;
  }
  const refusal =
    endpointUrlRefusal(url, deps.state().settings.mode) ?? endpointPolicyRefusal({ url }, delivery);
  if (refusal !== undefined) {
    throw new BriefkastenError("bad_request", `endpoint: ${refusal}`);
  }
}

/** A new endpoint at `url`: a new id, and the secret given or a new one. */
export function newEndpointOf(runtime: Runtime, url: string, secret?: string): NewEndpoint {
  return {
    id: newEndpointId(runtime.random),
    url,
    secret: secret ?? newWebhookSecret(runtime.random),
    at: runtime.now(),
  };
}

/**
 * What a subscriber's update does to its endpoint (`endpoint: null` takes it away, a URL sets or
 * moves it, `rotateSecret` gives it a new secret), and the new secret it made, to show once.
 */
export function endpointChangeOf(
  runtime: Runtime,
  subscriber: string,
  endpoint: Endpoint | null,
  input: {
    readonly endpoint?: { readonly url: string } | null | undefined;
    readonly rotateSecret?: boolean | undefined;
    readonly graceSeconds?: number | undefined;
  },
): { readonly change: EndpointChange | undefined; readonly secret: string | null } {
  if (input.endpoint === null) {
    if (input.rotateSecret === true) {
      throw new BriefkastenError("bad_request", "rotateSecret: the endpoint is being removed");
    }
    return { change: endpoint === null ? undefined : { kind: "remove" }, secret: null };
  }
  if (input.endpoint === undefined && input.rotateSecret !== true) {
    return { change: undefined, secret: null };
  }
  if (endpoint === null) {
    if (input.endpoint === undefined) {
      throw new BriefkastenError(
        "not_found",
        `subscriber ${subscriber} has no endpoint: give it one with endpoint.url`,
      );
    }
    const made = newEndpointOf(runtime, input.endpoint.url);
    return { change: { kind: "set", ...made }, secret: made.secret };
  }
  const secret = input.rotateSecret === true ? newWebhookSecret(runtime.random) : null;
  const rotate =
    secret === null
      ? {}
      : {
          rotate: {
            secret,
            graceSeconds: input.graceSeconds ?? DEFAULT_GRACE_SECONDS,
            at: runtime.now(),
          },
        };
  return {
    change: {
      kind: "change",
      ...(input.endpoint === undefined ? {} : { url: input.endpoint.url }),
      ...rotate,
    },
    secret,
  };
}

/** A subscriber's endpoint as the API shows it, with its state; null when it has none. */
export function endpointView(
  deps: Pick<ManagementDeps, "state" | "endpoints" | "runtime">,
  tenant: Tenant,
  subscriber: string,
): Promise<EndpointView | null> {
  const endpoint = tenant.tokens[subscriber]?.endpoint ?? null;
  return endpoint === null ? Promise.resolve(null) : viewOf(deps, tenant, subscriber, endpoint);
}

/** An endpoint of a subscriber as the API shows it, with its state. */
async function viewOf(
  deps: Pick<ManagementDeps, "state" | "endpoints" | "runtime">,
  tenant: Tenant,
  subscriber: string,
  endpoint: Endpoint,
): Promise<EndpointView> {
  const disabled = await deps.endpoints.disabled(tenant.name, subscriber);
  return {
    id: endpoint.id,
    url: endpoint.url,
    status: disabled === undefined ? "active" : "disabled",
    disabledReason: disabled?.reason ?? null,
    disabledAt: disabled === undefined ? null : new Date(disabled.at).toISOString(),
    liveSecrets: liveSecrets(endpoint.secrets, deps.runtime.now()).length,
    publicKey: deps.state().settings.endpoints.publicKey,
  };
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

  /** A push subscriber's endpoint, or `not_found`. */
  function endpointFor(context: CallContext, name: string): { tenant: Tenant; endpoint: Endpoint } {
    const { tenant } = subscriberFor(context, name);
    const { endpoint } = subscriberOf(tenant, name);
    if (endpoint === null) {
      throw new BriefkastenError("not_found", `subscriber ${name} has no endpoint`);
    }
    return { tenant, endpoint };
  }

  return {
    "subscribers.enableEndpoint": async (input, context) => {
      const { tenant, endpoint } = endpointFor(context, input.subscriber);
      const enabled = await deps.endpoints.enable(tenant.name, input.subscriber);
      return { enabled, endpoint: await viewOf(deps, tenant, input.subscriber, endpoint) };
    },
    "subscribers.verifyEndpoint": (input, context) => {
      const { endpoint } = endpointFor(context, input.subscriber);
      return challengeEndpoint(deps.push, endpoint);
    },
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
        endpoint: await endpointView(deps, tenant, input.subscriber),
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
