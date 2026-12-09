import type { Endpoint, StreamItem, Tenant } from "briefkasten";
import type { DeliveryDriver } from "./driver";
import { pushEvent, type PushDeps } from "./push";
import type { DeliveryStore, EndpointDisabled } from "./store";

/**
 * The push endpoints, as connections of the dispatcher: a push subscriber is a group of one
 * instance, its endpoint (the instance id is the endpoint's id). While the endpoint is active it
 * is connected, so the dispatcher hands it events like any instance, with its group cursor,
 * prefetch, leases, retries, backoff and dead letters; each event it is sent is POSTed, and the
 * answer comes back to the dispatcher as the delivery's receipt. An endpoint that answers 410
 * Gone is disabled: its connection goes, and its events wait in the log, and its open deliveries
 * wait, until it is enabled again (or given a new URL).
 */

export interface PushEndpoints {
  /** Connects every active endpoint of these tenants, and lets go of every other one. */
  sync(tenants: Iterable<Tenant>): Promise<void>;
  /** Stops POSTing to a subscriber's endpoint, and says why. */
  disable(tenant: string, subscriber: string, reason: string): Promise<void>;
  /** POSTs to a subscriber's endpoint again: what waited goes out. Answers whether it was disabled. */
  enable(tenant: string, subscriber: string): Promise<boolean>;
  /** Whether a subscriber's endpoint is disabled (at its current URL), and why. */
  disabled(tenant: string, subscriber: string): Promise<EndpointDisabled | undefined>;
  /** Waits for the POSTs on their way. */
  idle(): Promise<void>;
}

export interface PushEndpointsDeps {
  readonly driver: DeliveryDriver;
  readonly store: DeliveryStore;
  readonly push: PushDeps;
  /** The tenant as the live config has it. */
  readonly tenant: (name: string) => Tenant | undefined;
  readonly log: (message: string) => void;
}

/** The connection id of a subscriber's endpoint. */
export function endpointConnection(tenant: string, subscriber: string): string {
  return `push:${tenant}/${subscriber}`;
}

/** A subscriber's endpoint, as the live config has it. */
function endpointOf(tenant: Tenant | undefined, subscriber: string): Endpoint | undefined {
  const token = tenant?.tokens[subscriber];
  return token?.scope === "subscribe" && token.endpoint !== null ? token.endpoint : undefined;
}

export function pushEndpoints(deps: PushEndpointsDeps): PushEndpoints {
  const { driver, store } = deps;
  /** The connected endpoints: connection id → the instance (endpoint id) it is connected as. */
  const connected = new Map<string, string>();
  const pending = new Set<Promise<void>>();
  const aborts = new Map<string, AbortController>();

  async function disabledAt(
    tenant: string,
    subscriber: string,
    url: string,
  ): Promise<EndpointDisabled | undefined> {
    const disabled = await store.disabled(tenant, subscriber);
    return disabled?.url === url ? disabled : undefined;
  }

  /** POSTs an event the dispatcher sent, and hands the answer back as its receipt. */
  function post(
    tenantName: string,
    subscriber: string,
    item: Extract<StreamItem, { kind: "event" }>,
  ): void {
    const endpoint = endpointOf(deps.tenant(tenantName), subscriber);
    const { delivery } = item;
    if (endpoint === undefined || delivery === undefined) {
      return;
    }
    const abort = new AbortController();
    aborts.set(delivery.id, abort);
    const work = (async (): Promise<void> => {
      const result = await pushEvent(deps.push, endpoint, item.event, delivery, abort.signal);
      aborts.delete(delivery.id);
      await driver.receive(
        { tenant: tenantName, subscriber, instance: endpoint.id },
        { type: "receipts", receipts: [result.receipt] },
      );
      if (result.gone) {
        await disable(tenantName, subscriber, "the endpoint answered 410 Gone");
      }
    })().catch((error: unknown) => {
      deps.log(
        `${tenantName}/${subscriber}: push failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    pending.add(work);
    void work.finally(() => pending.delete(work));
  }

  async function connect(tenant: string, subscriber: string, endpoint: Endpoint): Promise<void> {
    const connection = endpointConnection(tenant, subscriber);
    connected.set(connection, endpoint.id);
    await driver.connect(
      {
        connection,
        tenant,
        subscriber,
        instance: endpoint.id,
        prefetch: null,
        wants: () => true,
      },
      {
        push: (item) => {
          if (item.kind === "event") {
            post(tenant, subscriber, item);
          } else if (item.kind === "revoke") {
            aborts.get(item.delivery)?.abort(new Error("the delivery was revoked"));
          }
        },
      },
    );
  }

  async function letGo(connection: string): Promise<void> {
    connected.delete(connection);
    await driver.disconnect(connection);
  }

  async function disable(tenant: string, subscriber: string, reason: string): Promise<void> {
    const endpoint = endpointOf(deps.tenant(tenant), subscriber);
    if (endpoint === undefined) {
      return;
    }
    await store.setDisabled(tenant, subscriber, {
      url: endpoint.url,
      at: deps.push.runtime.now(),
      reason,
    });
    deps.log(`${tenant}/${subscriber}: endpoint ${endpoint.url} disabled: ${reason}`);
    const connection = endpointConnection(tenant, subscriber);
    if (connected.has(connection)) {
      await letGo(connection);
    }
  }

  return {
    async sync(tenants) {
      const wanted = new Map<string, { tenant: string; subscriber: string; endpoint: Endpoint }>();
      for (const tenant of tenants) {
        if (tenant.status !== "active") {
          continue;
        }
        for (const subscriber of Object.keys(tenant.tokens)) {
          const endpoint = endpointOf(tenant, subscriber);
          if (
            endpoint !== undefined &&
            (await disabledAt(tenant.name, subscriber, endpoint.url)) === undefined
          ) {
            wanted.set(endpointConnection(tenant.name, subscriber), {
              tenant: tenant.name,
              subscriber,
              endpoint,
            });
          }
        }
      }
      for (const [connection, instance] of connected) {
        if (wanted.get(connection)?.endpoint.id !== instance) {
          await letGo(connection);
        }
      }
      for (const [connection, { tenant, subscriber, endpoint }] of wanted) {
        if (!connected.has(connection)) {
          await connect(tenant, subscriber, endpoint);
        }
      }
    },
    disable,
    async enable(tenant, subscriber) {
      const was = await store.disabled(tenant, subscriber);
      await store.setDisabled(tenant, subscriber, undefined);
      const found = deps.tenant(tenant);
      const endpoint = endpointOf(found, subscriber);
      const connection = endpointConnection(tenant, subscriber);
      if (endpoint !== undefined && found?.status === "active" && !connected.has(connection)) {
        await connect(tenant, subscriber, endpoint);
      }
      return was !== undefined;
    },
    disabled: (tenant, subscriber) => {
      const endpoint = endpointOf(deps.tenant(tenant), subscriber);
      return endpoint === undefined
        ? Promise.resolve(undefined)
        : disabledAt(tenant, subscriber, endpoint.url);
    },
    async idle() {
      while (pending.size > 0) {
        await Promise.all(pending);
      }
    },
  };
}
