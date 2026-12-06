import {
  API_PREFIX,
  BriefkastenError,
  MODES,
  READERS,
  STREAM_PATH,
  TENANT_HEADER,
  WS_PROTOCOL,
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
  tokenAllows,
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
import { routedTo } from "./routing";
import {
  allSources,
  hookUrlOf,
  Instances,
  stateOf,
  type GatewayState,
  type SourceRef,
} from "./state";
import { Fanout, openSession, type StreamSession } from "./stream";

/**
 * The gateway: one `fetch` handler for every route, on any runtime that speaks Request and
 * Response. Its ports (config source, event store, key-value store, adapters, mail) are given;
 * the Node runtime (`@briefkasten/server/node`) and a Cloudflare Worker pick their own.
 *
 * Routes:
 *   GET  /health                       liveness
 *   POST <hook path>                   a provider's delivery (the mode's template, e.g. /hooks/:source)
 *   GET  /api/v1/stream                the event stream (SSE; WebSocket through `openStream`)
 *   GET  /t/<tenant>/stream            the same, where a `multi` instance's subscribers connect out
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
  readonly adapters: AdapterRegistry;
  readonly mailer?: Mailer;
  /** More ways to recognise a token, tried after the built-in ones. */
  readonly verifiers?: readonly TokenVerifier[];
  readonly runtime?: Runtime;
  readonly log?: (message: string) => void;
  readonly capture?: (source: string, body: Uint8Array, headers: Headers) => Promise<void>;
  readonly version?: string;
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
  close(): Promise<void>;
}

const PRUNE_MS = 10 * 60 * 1000;
const DAY_MS = 86_400_000;

export async function createGateway(deps: GatewayDeps): Promise<Gateway> {
  const runtime: Runtime = deps.runtime ?? { now: Date.now, random: randomBytes };
  const log = deps.log ?? ((): void => undefined);
  let state: GatewayState = stateOf(await deps.config.load());
  const current = (): GatewayState => state;
  const fanout = new Fanout();
  const instances = new Instances(deps.adapters, runtime.now);
  const budget = new Budget(deps.store, runtime.now);
  const ingest = new Ingest({
    state: current,
    instances,
    store: deps.store,
    kv: deps.kv,
    fanout,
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

  async function reload(): Promise<void> {
    state = stateOf(await deps.config.load());
  }

  const handlers: Handlers = createHandlers({
    state: current,
    config: deps.config,
    reload,
    instances,
    adapters: deps.adapters,
    store: deps.store,
    fanout,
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

  /** The stream's tenant and who may see what, for a request. */
  async function openStream(request: Request): Promise<StreamOpening> {
    try {
      const url = new URL(request.url);
      const path = pathOf(url);
      const principal = await principalOf(request);
      if (principal === undefined) {
        throw new BriefkastenError("unauthorized", "a bearer token is required");
      }
      const inPath = TENANT_STREAM.exec(path);
      const named = inPath === null ? namedTenant(request) : decodeURIComponent(String(inPath[1]));
      let tenantName: string;
      if (principal.kind === "admin") {
        if (named === undefined) {
          throw new BriefkastenError(
            "bad_request",
            `an admin token names the tenant: the ${TENANT_HEADER} header`,
          );
        }
        tenantName = named;
      } else {
        if (named !== undefined && named !== principal.tenant) {
          throw new BriefkastenError("forbidden", "this token belongs to another tenant");
        }
        tenantName = principal.tenant;
      }
      const tenant = state.tenants.get(tenantName);
      if (tenant === undefined) {
        throw new BriefkastenError("not_found", `no tenant ${tenantName}`);
      }
      if (tenant.status === "suspended") {
        throw new BriefkastenError("tenant_suspended", "this tenant is suspended");
      }
      const since = (
        request.headers.get("last-event-id") ??
        url.searchParams.get("since") ??
        ""
      ).trim();
      const project = url.searchParams.get("project") ?? undefined;
      const filters = url.searchParams
        .getAll("filter")
        .flatMap((value) => value.split(","))
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
      const subscriber =
        principal.kind === "tenant" && principal.scope === "subscribe" ? principal.name : undefined;
      const session = openSession(
        {
          store: deps.store,
          fanout,
          now: runtime.now,
          log,
          delivered: (event) => {
            void deps.store.meter({
              tenant: event.tenant,
              at: runtime.now(),
              project: event.project,
              source: event.source,
              event: event.event,
              counts: { deliveries: 1 },
            });
          },
        },
        {
          tenant: tenantName,
          ...(subscriber === undefined ? {} : { subscriber }),
          allowed: (event) => {
            if (principal.kind === "admin") {
              return true;
            }
            const live = state.tenants.get(tenantName);
            return (
              live !== undefined &&
              tokenAllows(principal, event) &&
              (subscriber === undefined || routedTo(live, event, subscriber))
            );
          },
          filters,
          ...(project === undefined ? {} : { project }),
          ...(since.length > 0 ? { since } : {}),
        },
      );
      const offered = (request.headers.get("sec-websocket-protocol") ?? "")
        .split(",")
        .map((each) => each.trim());
      return {
        kind: "session",
        session,
        ...(offered.includes(WS_PROTOCOL) ? { protocol: WS_PROTOCOL } : {}),
      };
    } catch (error) {
      return { kind: "refused", response: errorResponse(error) };
    }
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

  async function publicRoute(request: Request): Promise<Response> {
    const path = pathOf(new URL(request.url));
    if (request.method === "GET" && path === "/health") {
      return health();
    }
    if (isStream(request, path, false)) {
      return sse(request);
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

  let timer: ReturnType<typeof setInterval> | undefined;

  async function prune(): Promise<void> {
    for (const tenant of state.tenants.values()) {
      await deps.store.prune(tenant.name, runtime.now() - tenant.limits.retentionDays * DAY_MS);
    }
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
      timer = setInterval(() => {
        prune().catch((error: unknown) => {
          log(`pruning failed: ${messageOf(error)}`);
        });
      }, PRUNE_MS);
    },
    reload,
    close: () => {
      clearInterval(timer);
      return Promise.resolve();
    },
  };
}
