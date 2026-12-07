import {
  ERROR_STATUS,
  eventId,
  keptHeaders,
  messageOf,
  readBody,
  type ErrorCode,
  type EventStore,
  type KeyValueStore,
  type MeterEntry,
  type NewEvent,
  type Runtime,
  type SampleDelivery,
  type StoredEvent,
  type Verification,
} from "briefkasten";
import type { DeliveryDriver } from "./delivery/driver";
import type { Budget, RateLimiter } from "./limits";
import { findSource, type GatewayState, type Instances, type SourceRef } from "./state";
import type { Fanout } from "./stream";

/**
 * A provider's delivery, from the request to the subscribers: find the source the hook path
 * names, check the size, the rate and the budget, let the adapter verify and normalise it, keep
 * every event (and every refused delivery, for history), count it, and hand it to the open
 * sessions that want it.
 */

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_BAD_REQUEST = 400;
const REASON_LIMIT = 300;
const MS_PER_SECOND = 1000;
export interface IngestDeps {
  readonly state: () => GatewayState;
  readonly instances: Instances;
  readonly store: EventStore;
  /** Where the delivery ids seen are kept for their de-duplication window. */
  readonly kv: KeyValueStore;
  readonly fanout: Fanout;
  /** Hands an event to the subscribers in mode `one` or with receipts. */
  readonly driver: DeliveryDriver;
  readonly limiter: RateLimiter;
  readonly budget: Budget;
  readonly runtime: Runtime;
  readonly log: (message: string) => void;
  /** Keeps the raw delivery (an operator's debugging aid, for fixtures). */
  readonly capture?: (source: string, body: Uint8Array, headers: Headers) => Promise<void>;
}

/** The gateway's own refusal of a delivery, in the API's error shape (`{ error: { code, message } }`). */
function refusal(
  code: ErrorCode,
  message: string,
  extra: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status: ERROR_STATUS[code],
    headers: { "content-type": "application/json", ...extra },
  });
}

/** A refusal must say why: the provider shows a retry, the gateway only a status. */
async function reasonOf(response: Response): Promise<string> {
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  return text.replaceAll("\n", " ").slice(0, REASON_LIMIT);
}

export class Ingest {
  constructor(private readonly deps: IngestDeps) {}

  private meter(ref: SourceRef, event: string, counts: MeterEntry["counts"]): Promise<void> {
    return this.deps.store.meter({
      tenant: ref.tenant.name,
      at: this.deps.runtime.now(),
      project: ref.project,
      source: ref.name,
      event,
      subscriber: "",
      counts,
    });
  }

  /** The stored form of an event, before it is kept. */
  private stored(
    ref: SourceRef,
    adapter: string,
    event: NewEvent | undefined,
    extra: {
      readonly verification: Verification;
      readonly held: boolean;
      readonly size: number;
      readonly headers: Headers;
      readonly test?: boolean;
    },
  ): StoredEvent {
    const now = this.deps.runtime.now();
    return {
      id: eventId(now, this.deps.runtime.random),
      tenant: ref.tenant.name,
      project: ref.project,
      adapter,
      source: ref.name,
      target: event?.target ?? "",
      event: event?.event ?? "unverified",
      at: new Date(now).toISOString(),
      body: event?.body ?? {},
      verification: extra.verification,
      held: extra.held,
      sizeBytes: extra.size,
      headers: keptHeaders(extra.headers),
      ...(extra.test === true ? { test: true } : {}),
    };
  }

  /**
   * The delivery id of an event seen within its window, or nothing; the first time, the id is
   * kept for the window. An event without one is never a repeat.
   */
  private async seen(ref: SourceRef, event: NewEvent): Promise<string | undefined> {
    if (event.dedupe === undefined) {
      return undefined;
    }
    const { id, ttlSeconds } = event.dedupe;
    const key = `dedupe:${ref.tenant.name}/${ref.project}/${ref.name}/${id}`;
    if ((await this.deps.kv.get(key)) !== undefined) {
      return id;
    }
    const now = this.deps.runtime.now();
    await this.deps.kv.put(key, String(now), now + ttlSeconds * MS_PER_SECOND);
    return undefined;
  }

  /** Publishes an event as if the source had received it (the API's `emit`); answers its id. */
  async emit(ref: SourceRef, adapter: string, event: NewEvent, held: boolean): Promise<string> {
    const size = new TextEncoder().encode(JSON.stringify(event.body)).byteLength;
    const stored = this.stored(ref, adapter, event, {
      verification: { ok: true, method: "emit", reason: null },
      held,
      size,
      headers: new Headers(),
    });
    await this.publish(stored);
    await this.meter(ref, event.event, { events: 1, bytes: size });
    return stored.id;
  }

  /** Keeps and hands out one event a source received or `emit` made. */
  async publish(event: StoredEvent): Promise<void> {
    await this.deps.store.append(event);
    await this.deps.budget.add(event.tenant, 1);
    if (!event.held) {
      this.deps.fanout.publish(event);
      await this.deps.driver.offer(event);
    }
  }

  /** Handles a delivery to a hook path; nothing when the path is not a hook. */
  async handle(request: Request, path: string): Promise<Response | undefined> {
    const state = this.deps.state();
    const address = state.settings.hooks.match(path);
    if (address === undefined) {
      return undefined;
    }
    const ref = findSource(state, address);
    if (ref === undefined) {
      this.deps.log(`${path}: no such source`);
      return refusal("not_found", `unknown source ${address.source}`);
    }
    const where = `${ref.tenant.name}/${ref.project}/${ref.name}`;
    if (ref.tenant.status === "suspended") {
      return refusal("tenant_suspended", "this tenant is suspended");
    }
    const body = await readBody(request, state.settings.maxBodyBytes);
    if (body === undefined) {
      this.deps.log(`${where}: refused a body over ${state.settings.maxBodyBytes} bytes`);
      return refusal("too_large", `the body is larger than ${state.settings.maxBodyBytes} bytes`);
    }
    const { limits } = ref.tenant;
    if (!this.deps.limiter.take(where, limits.ratePerSourcePerMinute)) {
      await this.meter(ref, "", { rateLimited: 1 });
      return refusal("rate_limited", "too many deliveries for this source: try again in a minute", {
        "retry-after": "60",
      });
    }
    const fits = await this.deps.budget.fits(ref.tenant.name, limits.eventsPerMonth);
    if (!fits && limits.overLimit === "refuse") {
      await this.meter(ref, "", { rateLimited: 1 });
      return refusal("rate_limited", "this tenant used its events for the month");
    }
    await this.deps.capture?.(ref.name, body, request.headers).catch((error: unknown) => {
      this.deps.log(`${where}: capture failed: ${messageOf(error)}`);
    });
    return (
      await this.verify(ref, request, { path, rest: address.rest }, body, {
        held: !fits,
        test: false,
      })
    ).response;
  }

  /**
   * Runs a sample delivery through the source's adapter exactly like a provider's, marked as a
   * test: verified, kept, counted and handed out. Answers what it kept (a refused delivery too).
   */
  async inject(
    ref: SourceRef,
    delivery: SampleDelivery,
    held: boolean,
  ): Promise<readonly StoredEvent[]> {
    const path = this.deps
      .state()
      .settings.hooks.render({ tenant: ref.tenant.name, project: ref.project, source: ref.name });
    const request = new Request(`http://briefkasten.local${path}`, {
      method: "POST",
      headers: delivery.headers,
    });
    const body = new TextEncoder().encode(delivery.body);
    return (await this.verify(ref, request, { path, rest: "" }, body, { held, test: true })).kept;
  }

  private async verify(
    ref: SourceRef,
    request: Request,
    { path, rest }: { readonly path: string; readonly rest: string },
    body: Uint8Array,
    { held, test }: { readonly held: boolean; readonly test: boolean },
  ): Promise<{ readonly response: Response; readonly kept: readonly StoredEvent[] }> {
    const where = `${ref.tenant.name}/${ref.project}/${ref.name}`;
    const { adapter, instance } = await this.deps.instances.get(ref);
    const replayed = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body,
    });
    let result: Awaited<ReturnType<typeof instance.handleWebhook>>;
    try {
      result = await instance.handleWebhook(replayed, { rest });
    } catch (error) {
      const reason = messageOf(error);
      this.deps.log(`${where}: ${request.method} ${path} -> refused: ${reason}`);
      return { response: refusal("bad_request", reason), kept: [] };
    }
    const status = result.response.status;
    const reason = status >= HTTP_BAD_REQUEST ? await reasonOf(result.response) : "";
    // Every delivery is logged, accepted or not: a webhook that silently does nothing is the
    // hardest thing to debug (did it arrive, was it refused, did it hit a path nobody serves?).
    const names = result.events.map((each) => ` ${each.event}`).join(",");
    this.deps.log(
      `${where}: ${test ? "test " : ""}${request.method} ${path} -> ${status}, ${result.events.length} event(s)${names}${reason === "" ? "" : ` — ${reason}`}`,
    );
    if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
      const refused = this.stored(ref, adapter.id, undefined, {
        verification: { ok: false, method: adapter.id, reason },
        held: false,
        size: body.byteLength,
        headers: request.headers,
        test,
      });
      await this.deps.store.append(refused);
      await this.meter(ref, "", { verificationFailures: 1, bytes: body.byteLength });
      return { response: result.response, kept: [refused] };
    }
    const kept: StoredEvent[] = [];
    for (const each of result.events) {
      // A test sample is never a repeat, and is not remembered as one: a sample's id is fixed
      // (a fixture's), so `sources.test` would otherwise work once, and later drop the
      // provider's own delivery of that id.
      const repeated = test ? undefined : await this.seen(ref, each);
      if (repeated !== undefined) {
        // The provider sent this delivery before (a retry): acknowledged, not published again.
        this.deps.log(`${where}: ${each.event} ${repeated} seen before, not published`);
        continue;
      }
      const event = this.stored(ref, adapter.id, each, {
        verification: { ok: true, method: adapter.id, reason: null },
        held,
        size: body.byteLength,
        headers: request.headers,
        test,
      });
      await this.publish(event);
      await this.meter(ref, each.event, { events: 1, bytes: body.byteLength });
      kept.push(event);
    }
    return { response: result.response, kept };
  }
}
