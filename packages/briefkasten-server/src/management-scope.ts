import {
  BriefkastenError,
  DEFAULT_TENANT,
  MODES,
  STREAM_PATH,
  TENANT_HEADER,
  USAGE_DIMENSIONS,
  type AdapterRegistry,
  type ConfigSource,
  type EventDetail,
  type EventStore,
  type EventSummary,
  type Mutation,
  type OperationId,
  type OutputOf,
  type ParsedInputOf,
  type Principal,
  type Runtime,
  type SourceView,
  type StoredEvent,
  type Tenant,
  type TenantAdmin,
  type DeliveryPolicy,
  type EndpointView,
  type SubscriberTokenView,
  type TokenView,
} from "briefkasten";
import type { Login } from "./auth";
import type { DeliveryDriver } from "./delivery/driver";
import type { PushEndpoints } from "./delivery/endpoints";
import type { PushDeps } from "./delivery/push";
import type { DeliveryStore } from "./delivery/store";
import type { Ingest } from "./ingest";
import { monthStart, type Budget } from "./limits";
import { subscribersOf } from "./routing";
import { hookUrlOf, tenantOf, type GatewayState, type Instances, type SourceRef } from "./state";
import type { Fanout } from "./stream";

export interface CallContext {
  /** Who calls; nobody for a public operation called without a token. */
  readonly principal?: Principal;
  /** The tenant an admin names (the `Briefkasten-Tenant` header). */
  readonly tenant?: string;
}

/** The caller, for an operation that needs one (the gateway checked access already). */
export function need(context: CallContext): Principal {
  if (context.principal === undefined) {
    throw new BriefkastenError("unauthorized", "a bearer token is required");
  }
  return context.principal;
}

export interface ManagementDeps {
  readonly state: () => GatewayState;
  readonly config: ConfigSource;
  /** Loads the config again after a change, and starts what changed. */
  readonly reload: () => Promise<void>;
  readonly instances: Instances;
  /** Every adapter this instance can load, for `adapters.list`. */
  readonly adapters: AdapterRegistry;
  readonly store: EventStore;
  /** The dispatcher's state: dead letters, cursors, open deliveries. */
  readonly delivery: DeliveryStore;
  readonly fanout: Fanout;
  readonly driver: DeliveryDriver;
  /** The push endpoints: disable and enable, and how they are POSTed to (the verification check). */
  readonly endpoints: PushEndpoints;
  readonly push: PushDeps;
  readonly ingest: Ingest;
  readonly login: Login;
  readonly budget: Budget;
  readonly runtime: Runtime;
  /** Runs a source's start (e.g. registers the provider's webhooks). */
  readonly startSource: (ref: SourceRef) => Promise<void>;
}

export interface UsageWindow {
  readonly from: string;
  readonly to: string;
  readonly by: (typeof USAGE_DIMENSIONS)[number][];
}

/** Where a tenant's subscribers connect out: its `multi` stream, else the instance's stream. */
export function streamUrlOf(settings: GatewayState["settings"], tenant: string): string {
  const base = (settings.server.publicUrl ?? "").replace(/\/+$/, "");
  return MODES[settings.mode].tenants
    ? `${base}/t/${encodeURIComponent(tenant)}${STREAM_PATH}`
    : `${base}${STREAM_PATH}`;
}

export type Handlers = {
  readonly [K in OperationId]: (
    input: ParsedInputOf<K>,
    context: CallContext,
  ) => Promise<OutputOf<K>>;
};

const SECRET_KEY = /secret|token|password|key/i;
const HIDDEN = "(hidden)";
export const DEFAULT_PAGE = 50;

/** Options with every value under a secret-looking key hidden. */
export function redacted(options: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(options).map(([key, value]) => [key, SECRET_KEY.test(key) ? HIDDEN : value]),
  );
}

export function sourceView(settings: GatewayState["settings"], ref: SourceRef): SourceView {
  return {
    project: ref.project,
    name: ref.name,
    adapter: ref.source.adapter,
    options: redacted(ref.source.options),
    hookUrl: hookUrlOf(settings, ref),
  };
}

/** A subscriber as the API shows it. */
export function subscriberView(
  name: string,
  token: Tenant["tokens"][string] & { readonly delivery: DeliveryPolicy },
  endpoint: EndpointView | null,
): SubscriberTokenView {
  return {
    id: name,
    kind: "subscriber",
    name,
    project: token.project,
    filters: [...token.filters],
    delivery: token.delivery,
    endpoint,
    createdAt: token.createdAt,
  };
}

/**
 * A kept token as the API shows it; a token's id on a self-hosted instance is its name. A push
 * subscriber's endpoint is shown as `endpoint` gives it (its state is the dispatcher's).
 */
export function tokenView(
  name: string,
  token: Tenant["tokens"][string],
  endpoint: EndpointView | null,
): TokenView {
  return token.scope === "subscribe" && token.delivery !== null
    ? subscriberView(name, { ...token, delivery: token.delivery }, endpoint)
    : { id: name, kind: "management", name, scopes: [token.scope], createdAt: token.createdAt };
}

export function timeOf(text: string | undefined, fallback: number, name: string): number {
  if (text === undefined) {
    return fallback;
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) {
    throw new BriefkastenError("bad_request", `${name}: not a date or time: ${text}`);
  }
  return parsed;
}

export function summary(detail: EventDetail): EventSummary {
  const { headers: _headers, body: _body, deliveryLog: _log, ...rest } = detail;
  return rest;
}
export function tenantView(tenant: Tenant): OutputOf<"tenants.create"> {
  return {
    name: tenant.name,
    status: tenant.status,
    plan: tenant.plan,
    limits: tenant.limits,
    version: tenant.version,
    projects: Object.keys(tenant.projects).length,
  };
}
export function sourceCount(tenant: Tenant): number {
  return Object.values(tenant.projects).reduce(
    (sum, project) => sum + Object.keys(project.sources).length,
    0,
  );
}

/** What the handlers share: the tenant a call acts on, its checks, and the changes they make. */
export interface Scope {
  readonly tenantFor: (context: CallContext) => Tenant;
  readonly checkProject: (context: CallContext, project: string) => void;
  readonly checkUnlimited: (context: CallContext) => void;
  readonly projectOf: (
    tenant: Tenant,
    context: CallContext,
    project: string,
  ) => Tenant["projects"][string];
  readonly sourceRef: (
    tenant: Tenant,
    context: CallContext,
    project: string,
    source: string,
  ) => SourceRef;
  readonly change: (tenant: Tenant, mutation: Mutation) => Promise<Tenant>;
  readonly admin: () => TenantAdmin;
  readonly summaryOf: (tenant: Tenant, event: StoredEvent) => Promise<EventDetail>;
  readonly eventOf: (tenant: Tenant, id: string) => Promise<StoredEvent>;
  readonly suspended: (tenant: Tenant) => void;
  readonly releaseHeld: (tenant: Tenant) => Promise<void>;
  readonly tenantByName: (name: string) => Tenant;
  readonly windowOf: (input: ParsedInputOf<"usage">) => UsageWindow;
  readonly rowsOf: (tenant: string, window: UsageWindow) => Promise<OutputOf<"usage">["rows"]>;
}

export function scopeOf(deps: ManagementDeps): Scope {
  const { store } = deps;

  /** The tenant a call acts on. */
  function tenantFor(context: CallContext): Tenant {
    const principal = need(context);
    const state = deps.state();
    let name: string;
    if (principal.kind === "tenant") {
      if (context.tenant !== undefined && context.tenant !== principal.tenant) {
        throw new BriefkastenError("forbidden", "this token belongs to another tenant");
      }
      name = principal.tenant;
    } else if (context.tenant !== undefined) {
      name = context.tenant;
    } else if (MODES[state.settings.mode].tenants) {
      throw new BriefkastenError(
        "bad_request",
        `an admin token names the tenant: the ${TENANT_HEADER} header`,
      );
    } else {
      name = DEFAULT_TENANT;
    }
    const tenant = tenantOf(state, name);
    if (tenant === undefined) {
      throw new BriefkastenError("not_found", `no tenant ${name}`);
    }
    return tenant;
  }

  /** Refuses a project a token limited to another project may not touch. */
  function checkProject(context: CallContext, project: string): void {
    const principal = need(context);
    if (
      principal.kind === "tenant" &&
      principal.project !== null &&
      principal.project !== project
    ) {
      throw new BriefkastenError(
        "forbidden",
        `this token is limited to project ${principal.project}`,
      );
    }
  }

  function checkUnlimited(context: CallContext): void {
    const principal = need(context);
    if (principal.kind === "tenant" && principal.project !== null) {
      throw new BriefkastenError(
        "forbidden",
        `this token is limited to project ${principal.project}`,
      );
    }
  }

  function projectOf(
    tenant: Tenant,
    context: CallContext,
    project: string,
  ): Tenant["projects"][string] {
    checkProject(context, project);
    const found = tenant.projects[project];
    if (found === undefined) {
      throw new BriefkastenError("not_found", `no project ${project}`);
    }
    return found;
  }

  function sourceRef(
    tenant: Tenant,
    context: CallContext,
    project: string,
    source: string,
  ): SourceRef {
    const found = projectOf(tenant, context, project).sources[source];
    if (found === undefined) {
      throw new BriefkastenError("not_found", `no source ${source} in project ${project}`);
    }
    return { tenant, project, name: source, source: found };
  }

  async function change(tenant: Tenant, mutation: Mutation): Promise<Tenant> {
    await deps.config.apply(tenant.name, mutation);
    await deps.reload();
    const updated = tenantOf(deps.state(), tenant.name);
    if (updated === undefined) {
      throw new BriefkastenError("not_found", `no tenant ${tenant.name}`);
    }
    return updated;
  }

  function admin(): TenantAdmin {
    const tenants = deps.config.tenants;
    if (tenants === undefined) {
      throw new BriefkastenError("unavailable", "tenants exist only in multi mode");
    }
    return tenants;
  }

  async function summaryOf(tenant: Tenant, event: StoredEvent): Promise<EventDetail> {
    const log = await store.deliveries(tenant.name, event.id);
    const sent = new Set(
      log
        .filter((each) => each.status !== "skipped" && each.status !== "dropped")
        .map((each) => each.subscriber),
    );
    const delivered = new Set(
      log.filter((each) => each.status === "delivered").map((each) => each.subscriber),
    );
    const count = (status: string): number => log.filter((each) => each.status === status).length;
    const routed = event.verification.ok && !event.held ? subscribersOf(tenant, event) : [];
    const first = log.find((each) => each.latencyMs !== null);
    return {
      id: event.id,
      project: event.project,
      adapter: event.adapter,
      source: event.source,
      event: event.event,
      target: event.target === "" ? null : event.target,
      at: event.at,
      sizeBytes: event.sizeBytes,
      verification: event.verification,
      held: event.held,
      test: event.test === true,
      deliveries: {
        delivered: delivered.size,
        done: count("done"),
        failed: count("failed") + count("timeout") + count("lost"),
        pending: count("pending") + routed.filter((name) => !sent.has(name)).length,
        dead: count("dead"),
      },
      latencyMs: first?.latencyMs ?? null,
      headers: { ...event.headers },
      body: event.body,
      deliveryLog: [...log],
    };
  }

  async function eventOf(tenant: Tenant, id: string): Promise<StoredEvent> {
    const event = await store.get(tenant.name, id);
    if (event === undefined) {
      throw new BriefkastenError("not_found", `no event ${id}`);
    }
    return event;
  }

  /** Closes a suspended tenant's open streams: it gets nothing more until it is active again. */
  function suspended(tenant: Tenant): void {
    if (tenant.status === "suspended") {
      deps.fanout.closeTenant(tenant.name, "suspended");
    }
  }

  /** Hands out held events, oldest first, while the budget allows. */
  async function releaseHeld(tenant: Tenant): Promise<void> {
    deps.budget.forget(tenant.name);
    const limit = tenant.limits.eventsPerMonth;
    // Held events are counted already: they go out once the budget covers them.
    if (limit !== null && (await deps.budget.used(tenant.name)) > limit) {
      return;
    }
    for (const event of await store.held(tenant.name, DEFAULT_PAGE)) {
      await store.release(tenant.name, event.id);
      const released = { ...event, held: false };
      deps.fanout.publish(released);
      // Behind a `one` group's cursor: the dispatcher hands it out by itself.
      await deps.driver.offer(released, { direct: true });
    }
  }

  function tenantByName(name: string): Tenant {
    const tenant = tenantOf(deps.state(), name);
    if (tenant === undefined) {
      throw new BriefkastenError("not_found", `no tenant ${name}`);
    }
    return tenant;
  }

  /** The window and grouping a usage query asks for: the month so far, ungrouped, by default. */
  function windowOf(input: ParsedInputOf<"usage">): UsageWindow {
    const now = deps.runtime.now();
    const by = input.by ?? [];
    return {
      from: new Date(timeOf(input.from, monthStart(now), "from")).toISOString(),
      to: new Date(timeOf(input.to, now, "to")).toISOString(),
      by: USAGE_DIMENSIONS.filter((dimension) => by.includes(dimension)),
    };
  }

  /** A tenant's usage rows in a window; latency is not measured yet, so it is unknown. */
  async function rowsOf(tenant: string, window: UsageWindow): Promise<OutputOf<"usage">["rows"]> {
    const rows = await store.usage(tenant, {
      from: Date.parse(window.from),
      to: Date.parse(window.to),
      by: window.by,
    });
    return rows.map((row) => ({ ...row, latencyP50Ms: null, latencyP95Ms: null }));
  }

  return {
    tenantFor,
    checkProject,
    checkUnlimited,
    projectOf,
    sourceRef,
    change,
    admin,
    summaryOf,
    eventOf,
    suspended,
    releaseHeld,
    tenantByName,
    windowOf,
    rowsOf,
  };
}
