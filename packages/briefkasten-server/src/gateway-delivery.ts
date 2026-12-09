import {
  BriefkastenError,
  InstanceId,
  ReceiptsPost,
  STREAM_PARAMS,
  base62Token,
  zodErrorSummary,
  type BriefkastenEvent,
  type DeliveryPolicy,
  type EventStore,
  type Principal,
  type Runtime,
  type Tenant,
} from "briefkasten";
import { createDispatcher } from "./delivery/dispatcher";
import { deliveryDriver, type DeliveryDriver } from "./delivery/driver";
import { pushEndpoints, type PushEndpoints } from "./delivery/endpoints";
import { nodeTimer, type DeliveryTimer } from "./delivery/node-timer";
import type { PushDeps } from "./delivery/push";
import type { DeliveryStore } from "./delivery/store";
import { Fanout, openDispatchedSession, type StreamSession } from "./stream";

/**
 * The gateway's side of delivery: the dispatcher and its driver, the timer (a Node timer, or the
 * host's `wake`, a Durable Object's alarm), the sessions of the subscribers it sends to, and the
 * receipts an SSE client posts.
 */

const HTTP_NO_CONTENT = 204;
const INSTANCE_LENGTH = 14;

export interface GatewayDeliveryDeps {
  readonly store: EventStore;
  readonly delivery: DeliveryStore;
  readonly fanout: Fanout;
  readonly runtime: Runtime;
  readonly log: (line: string) => void;
  readonly tenant: (name: string) => Tenant | undefined;
  /** Asks the host to call `tick` at this time; without, a Node timer does. */
  readonly wake?: (at: number) => void;
  /** How push endpoints are POSTed to. */
  readonly push: PushDeps;
}

export interface GatewayDelivery {
  readonly driver: DeliveryDriver;
  /** The push endpoints: connected while active, POSTed each event the dispatcher sends them. */
  readonly endpoints: PushEndpoints;
  readonly push: PushDeps;
  /** A dispatched subscriber's session: refused without receipts it needs, or past the caps. */
  session(
    url: URL,
    tenant: Tenant,
    subscriber: string,
    policy: DeliveryPolicy,
    request: { readonly wants: (event: BriefkastenEvent) => boolean; readonly since?: string },
  ): StreamSession;
  /** `POST <stream URL>/receipts`: an SSE client's receipts and extends. */
  receipts(request: Request, principal: Principal | undefined): Promise<Response>;
  close(): void;
}

export function gatewayDelivery(deps: GatewayDeliveryDeps): GatewayDelivery {
  const { runtime, log } = deps;
  let timer: DeliveryTimer | undefined;
  const driver: DeliveryDriver = deliveryDriver({
    dispatcher: createDispatcher({
      store: deps.delivery,
      events: deps.store,
      runtime,
      tenant: deps.tenant,
      log,
    }),
    events: deps.store,
    log,
    wakeAt: (at) => {
      if (deps.wake === undefined) {
        timer ??= nodeTimer(runtime.now, () => driver.tick());
        timer.wakeAt(at);
      } else {
        deps.wake(at);
      }
    },
  });

  /**
   * The session of a subscriber the dispatcher sends to: it declares receipts when the
   * subscriber has them, names its instance (or is given one), and keeps to the plan's caps.
   */
  function session(
    url: URL,
    tenant: Tenant,
    subscriber: string,
    policy: DeliveryPolicy,
    request: { readonly wants: (event: BriefkastenEvent) => boolean; readonly since?: string },
  ): StreamSession {
    if ((tenant.tokens[subscriber]?.endpoint ?? null) !== null) {
      throw new BriefkastenError(
        "conflict",
        `subscriber ${subscriber} has an endpoint: the gateway POSTs its events there, so it takes no stream`,
      );
    }
    const params = url.searchParams;
    if (policy.receipts !== null && params.get(STREAM_PARAMS.receipts) !== "1") {
      throw new BriefkastenError(
        "receipts_required",
        `subscriber ${subscriber} uses delivery receipts: connect with the SDK, or with \`briefkasten listen --ack\``,
      );
    }
    const named = params.get(STREAM_PARAMS.instance);
    if (named !== null && !InstanceId.safeParse(named).success) {
      throw new BriefkastenError("bad_request", "instance: 1–64 of A-Z a-z 0-9 . _ -");
    }
    const instance = named ?? base62Token("i", runtime.random).slice(0, INSTANCE_LENGTH);
    const prefetch = Number(params.get(STREAM_PARAMS.prefetch) ?? "");
    const { maxInstances } = tenant.limits.delivery;
    const others = driver
      .instances(tenant.name, subscriber)
      .filter((each) => each.instance !== instance);
    if (maxInstances !== null && others.length >= maxInstances) {
      throw new BriefkastenError(
        "limit",
        `the plan allows ${maxInstances} connected instance(s) per subscriber`,
      );
    }
    return openDispatchedSession(
      { store: deps.store, fanout: deps.fanout, driver },
      {
        tenant: tenant.name,
        subscriber,
        connection: base62Token("c", runtime.random),
        instance,
        prefetch: Number.isInteger(prefetch) && prefetch > 0 ? prefetch : null,
        wants: request.wants,
        catchUp: policy.mode === "all",
        ...(policy.mode === "all" && request.since !== undefined ? { since: request.since } : {}),
      },
    );
  }

  /** `POST <stream URL>/receipts`: an SSE client's receipts and extends. */
  async function receipts(request: Request, principal: Principal | undefined): Promise<Response> {
    if (principal?.kind !== "tenant" || principal.scope !== "subscribe") {
      throw new BriefkastenError("unauthorized", "a subscriber's token is required");
    }
    const body: unknown = await request.json().catch(() => undefined);
    const parsed = ReceiptsPost.safeParse(body);
    if (!parsed.success) {
      throw new BriefkastenError("bad_request", zodErrorSummary(parsed.error));
    }
    for (const message of parsed.data.messages) {
      await driver.receive(
        { tenant: principal.tenant, subscriber: principal.name, instance: parsed.data.instance },
        message,
      );
    }
    return new Response(null, { status: HTTP_NO_CONTENT });
  }

  const endpoints = pushEndpoints({
    driver,
    store: deps.delivery,
    push: deps.push,
    tenant: deps.tenant,
    log,
  });

  return {
    driver,
    endpoints,
    push: deps.push,
    session,
    receipts,
    close: () => {
      timer?.stop();
    },
  };
}
