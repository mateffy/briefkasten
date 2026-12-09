import {
  API_PREFIX,
  BriefkastenError,
  MODES,
  READERS,
  RECEIPTS_SUFFIX,
  STREAM_PATH,
  messageOf,
  randomBytes,
  zodErrorSummary,
  type AdapterRegistry,
  type ConfigSource,
  type EventStore,
  type InputOf,
  type KeyValueStore,
  type Mailer,
  type OperationId,
  type OutputOf,
  type Principal,
  type Runtime,
  type TokenVerifier,
} from "briefkasten";
import { Login, sessionVerifier, signedVerifier, staticVerifier, verifyToken } from "./auth";
import {
  DEVICE_PAGE,
  HTTP_OK,
  ROUTES,
  TENANT_STREAM,
  bearerOf,
  errorResponse,
  inputOf,
  json,
  namedTenant,
  pathOf,
  allowed,
} from "./http";
import { sseResponse } from "./sse";
import { Ingest } from "./ingest";
import { Budget, RateLimiter } from "./limits";
import { createHandlers } from "./management";
import type { CallContext, Handlers } from "./management-scope";
import {
  allSources,
  hookUrlOf,
  Instances,
  stateOf,
  type GatewayState,
  type SourceRef,
} from "./state";
import { policyOf } from "./delivery/policy";
import type { DeliveryStore } from "./delivery/store";
import { gatewayDelivery } from "./gateway-delivery";
import { streamOpener } from "./gateway-stream";
import { Fanout, type StreamSession } from "./stream";

/**
 * The gateway: one `fetch` handler for every route, on any runtime that speaks Request and
 * Response. Its ports (config source, event store, key-value store, adapters, mail) are given;
 * the Node runtime (`@briefkasten/server/node`) and a Cloudflare Worker pick their own.
 *
 * Routes:
 *   GET  /health                       liveness
 *   POST <hook path>                   a provider's delivery (the mode's template, e.g. /hooks/:source)
 *   GET  /api/v1/stream                the event stream (SSE; WebSocket through `openStream`)
 *   GET  /t/<tenant>/api/v1/stream     the same, where a `multi` instance's subscribers connect out
 *   *    /api/v1/...                   the management API (`briefkasten/api`)
 *   GET  /device                       where a device sign-in sends a person
 *
 * A token belongs to one tenant, so it names the tenant it acts on; an admin token names it with
 * the `Briefkasten-Tenant` header. `publicFetch` serves only `/health`, the hooks and (in `multi`
 * mode) the tenants' streams, for a listener that faces the internet.
 */

export interface GatewayDeps {
  readonly config: ConfigSource;
  readonly store: EventStore;
  readonly kv: KeyValueStore;
  /** Where the dispatcher keeps the group cursors and open deliveries (the event store's database). */
  readonly delivery: DeliveryStore;
  /**
   * Asks the runtime to call `tick` at this time (a Durable Object's alarm). Without it, a
   * `setTimeout` calls it, which is right on a runtime that stays up.
   */
  readonly wake?: (at: number) => void;
  readonly adapters: AdapterRegistry;
  readonly mailer?: Mailer;
  /** More ways to recognise a token, tried after the built-in ones. */
  readonly verifiers?: readonly TokenVerifier[];
  readonly runtime?: Runtime;
  readonly log?: (message: string) => void;
  readonly capture?: (source: string, body: Uint8Array, headers: Headers) => Promise<void>;
  readonly version?: string;
  /** How the gateway POSTs to push endpoints (default: the runtime's `fetch`). */
  readonly outbound?: (request: Request) => Promise<Response>;
  /**
   * The addresses a host resolves to, where the runtime can tell (Node's DNS): in `multi` mode a
   * push endpoint whose name resolves into a private network is refused.
   */
  readonly resolveHost?: (host: string) => Promise<readonly string[]>;
}

export interface HookInfo {
  readonly tenant: string;
  readonly project: string;
  readonly source: string;
  readonly adapter: string;
  readonly hookUrl: string;
}

export type StreamOpening =
  | { readonly kind: "session"; readonly session: StreamSession; readonly protocol?: string }
  | { readonly kind: "refused"; readonly response: Response };

export interface Gateway {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly publicFetch: (request: Request) => Promise<Response>;
  /** Authorises a stream request (SSE or a WebSocket upgrade) and opens its session. */
  openStream(request: Request): Promise<StreamOpening>;
  /** Runs an operation as `principal`, the same way the HTTP API does. */
  call<K extends OperationId>(
    id: K,
    input: InputOf<K>,
    principal: Principal,
    tenant?: string,
  ): Promise<OutputOf<K>>;
  /** Every source's hook URL. */
  hooks(): readonly HookInfo[];
  /** Runs every source's start (webhook registration) and the retention timer. */
  start(): Promise<void>;
  /** Loads the config again. */
  reload(): Promise<void>;
  /**
   * The dispatcher's timers: leases that ran out, retries due, graces over. Answers once the
   * pushes it started are answered, so a runtime that wakes for it (a Durable Object's alarm)
   * stays up for them.
   */
  tick(): Promise<void>;
  /** Drops what is past the retention (events, and dead letters counted from when they died); answers how many events. */
  prune(): Promise<number>;
  close(): Promise<void>;
}

const PRUNE_MS = 10 * 60 * 1000;
/** A generated instance id: `i_` and 12 base62 characters. */
const DAY_MS = 86_400_000;

export async function createGateway(deps: GatewayDeps): Promise<Gateway> {
  const runtime: Runtime = deps.runtime ?? { now: Date.now, random: randomBytes };
  const log = deps.log ?? ((): void => undefined);
  let state: GatewayState = stateOf(await deps.config.load());
  const current = (): GatewayState => state;
  const fanout = new Fanout();
  const delivery = gatewayDelivery({
    store: deps.store,
    delivery: deps.delivery,
    fanout,
    runtime,
    log,
    tenant: (name) => state.tenants.get(name),
    ...(deps.wake === undefined ? {} : { wake: deps.wake }),
    push: {
      fetch: deps.outbound ?? ((request): Promise<Response> => fetch(request)),
      runtime,
      mode: () => state.settings.mode,
      signing: () => state.settings.endpoints,
      ...(deps.resolveHost === undefined ? {} : { resolve: deps.resolveHost }),
      userAgent: `briefkasten/${deps.version ?? "dev"} (+https://briefkasten.dev)`,
    },
  });
  const { driver } = delivery;
  const openStream = streamOpener({
    state: current,
    principalOf: (request) => principalOf(request),
    store: deps.store,
    fanout,
    runtime,
    log,
    delivery,
  });
  await driver.restore();
  await delivery.endpoints.sync(state.tenants.values());
  const instances = new Instances(deps.adapters, runtime.now);
  const budget = new Budget(deps.store, runtime.now);
  const ingest = new Ingest({
    state: current,
    instances,
    store: deps.store,
    kv: deps.kv,
    fanout,
    driver,
    limiter: new RateLimiter(runtime.now),
    budget,
    runtime,
    log,
    ...(deps.capture === undefined ? {} : { capture: deps.capture }),
  });
  const login = new Login({
    kv: deps.kv,
    runtime,
    state: current,
    ...(deps.mailer === undefined ? {} : { mailer: deps.mailer }),
  });
  const verifiers: readonly TokenVerifier[] = [
    staticVerifier(current),
    sessionVerifier(deps.kv),
    signedVerifier(current, runtime.now),
    ...(deps.verifiers ?? []),
  ];

  async function startSource(ref: SourceRef): Promise<void> {
    try {
      const { instance } = await instances.get(ref);
      const { publicUrl } = state.settings.server;
      await instance.start?.({
        source: ref.name,
        ...(publicUrl === undefined ? {} : { hookUrl: hookUrlOf(state.settings, ref) }),
      });
    } catch (error) {
      // Provisioning is best effort: it must never take the gateway down.
      log(`${ref.tenant.name}/${ref.project}/${ref.name}: start failed: ${messageOf(error)}`);
    }
  }

  /** A subscriber's delivery policy changed (or it went): its streams reconnect under the new one. */
  async function reconcile(before: GatewayState, after: GatewayState): Promise<void> {
    const names = new Set([...before.tenants.keys(), ...after.tenants.keys()]);
    for (const name of names) {
      const was = before.tenants.get(name);
      const is = after.tenants.get(name);
      const subscribers = new Set([
        ...Object.keys(was?.tokens ?? {}),
        ...Object.keys(is?.tokens ?? {}),
      ]);
      for (const subscriber of subscribers) {
        if (
          JSON.stringify(policyOf(was, subscriber)) !== JSON.stringify(policyOf(is, subscriber))
        ) {
          fanout.reset(name, subscriber);
        }
      }
      await driver.reconcile(was, is);
    }
    await delivery.endpoints.sync(after.tenants.values());
  }

  async function reload(): Promise<void> {
    const before = state;
    state = stateOf(await deps.config.load());
    await reconcile(before, state);
  }

  const handlers: Handlers = createHandlers({
    state: current,
    config: deps.config,
    reload,
    instances,
    adapters: deps.adapters,
    store: deps.store,
    delivery: deps.delivery,
    fanout,
    driver,
    endpoints: delivery.endpoints,
    push: delivery.push,
    ingest,
    login,
    budget,
    runtime,
    startSource,
  });

  async function invoke<K extends OperationId>(
    id: K,
    raw: unknown,
    context: CallContext,
  ): Promise<OutputOf<K>> {
    const parsed = READERS[id].readInput(raw);
    if (!parsed.success) {
      throw new BriefkastenError("bad_request", zodErrorSummary(parsed.error));
    }
    const output = await handlers[id](parsed.data, context);
    return output;
  }

  async function principalOf(request: Request): Promise<Principal | undefined> {
    const token = bearerOf(request);
    return token === undefined ? undefined : await verifyToken(verifiers, token);
  }

  async function api(request: Request, url: URL, path: string): Promise<Response> {
    for (const compiled of ROUTES) {
      const match = compiled.pattern.exec(path);
      if (match === null || compiled.operation.method !== request.method) {
        continue;
      }
      const principal = allowed(
        compiled.operation,
        await principalOf(request),
        MODES[state.settings.mode].tenants,
      );
      const input = await inputOf(request, url, compiled, match);
      const tenant = compiled.operation.tenant ? namedTenant(request) : undefined;
      const context: CallContext = {
        ...(principal === undefined ? {} : { principal }),
        ...(tenant === undefined ? {} : { tenant }),
      };
      return json(HTTP_OK, await invoke(compiled.id, input, context));
    }
    throw new BriefkastenError("not_found", `no route ${request.method} ${path}`);
  }

  async function sse(request: Request): Promise<Response> {
    const opening = await openStream(request);
    if (opening.kind === "refused") {
      return opening.response;
    }
    return sseResponse(opening.session);
  }

  function health(): Response {
    return json(HTTP_OK, {
      ok: true,
      ...(deps.version === undefined ? {} : { version: deps.version }),
    });
  }

  /** Whether a request asks for a stream this listener serves. */
  function isStream(request: Request, path: string, internal: boolean): boolean {
    return (
      request.method === "GET" &&
      ((internal && path === STREAM_PATH) ||
        (MODES[state.settings.mode].tenants && TENANT_STREAM.test(path)))
    );
  }

  /** Whether a request posts receipts to a stream this listener serves. */
  function isReceipts(request: Request, path: string, internal: boolean): boolean {
    return (
      request.method === "POST" &&
      path.endsWith(RECEIPTS_SUFFIX) &&
      isStream(
        new Request(request.url, { method: "GET" }),
        path.slice(0, -RECEIPTS_SUFFIX.length),
        internal,
      )
    );
  }

  async function publicRoute(request: Request): Promise<Response> {
    const path = pathOf(new URL(request.url));
    if (request.method === "GET" && path === "/health") {
      return health();
    }
    if (isStream(request, path, false)) {
      return sse(request);
    }
    if (isReceipts(request, path, false)) {
      return principalOf(request)
        .then((principal) => delivery.receipts(request, principal))
        .catch(errorResponse);
    }
    if (request.method === "POST") {
      const response = await ingest.handle(request, path).catch(errorResponse);
      if (response !== undefined) {
        return response;
      }
    }
    return json(404, { error: { code: "not_found", message: "not found" } });
  }

  function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = pathOf(url);
    if (isStream(request, path, true)) {
      return sse(request);
    }
    if (isReceipts(request, path, true)) {
      return principalOf(request)
        .then((principal) => delivery.receipts(request, principal))
        .catch(errorResponse);
    }
    if (path.startsWith(`${API_PREFIX}/`)) {
      return api(request, url, path.slice(API_PREFIX.length)).catch(errorResponse);
    }
    if (request.method === "GET" && path === "/device") {
      return Promise.resolve(
        new Response(DEVICE_PAGE, {
          status: HTTP_OK,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    }
    return publicRoute(request);
  }

  let pruning: ReturnType<typeof setInterval> | undefined;

  async function prune(): Promise<number> {
    let dropped = 0;
    for (const tenant of state.tenants.values()) {
      const before = runtime.now() - tenant.limits.retentionDays * DAY_MS;
      await driver.expire(tenant.name, before);
      dropped += await deps.store.prune(tenant.name, before, await driver.inUse(tenant.name));
    }
    return dropped;
  }

  return {
    fetch: route,
    publicFetch: publicRoute,
    openStream,
    call: (id, input, principal, tenant) =>
      invoke(id, input, { principal, ...(tenant === undefined ? {} : { tenant }) }),
    hooks: () =>
      allSources(state).map((ref) => ({
        tenant: ref.tenant.name,
        project: ref.project,
        source: ref.name,
        adapter: ref.source.adapter,
        hookUrl: hookUrlOf(state.settings, ref),
      })),
    start: async () => {
      for (const ref of allSources(state)) {
        await startSource(ref);
      }
      await prune();
      pruning = setInterval(() => {
        prune().catch((error: unknown) => {
          log(`pruning failed: ${messageOf(error)}`);
        });
      }, PRUNE_MS);
    },
    reload,
    tick: async () => {
      await driver.tick();
      await delivery.endpoints.idle();
    },
    prune,
    close: async () => {
      clearInterval(pruning);
      delivery.close();
      await delivery.endpoints.idle();
    },
  };
}
