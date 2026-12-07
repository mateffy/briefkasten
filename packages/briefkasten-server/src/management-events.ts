import { BriefkastenError, DEFAULT_PROJECT, tenantOfDesired, verifyEnvelope } from "briefkasten";
import { tenantOf } from "./state";

import {
  DEFAULT_PAGE,
  type Handlers,
  type ManagementDeps,
  type Scope,
  summary,
  tenantView,
} from "./management-scope";

type EventAndTenantOperations =
  | "events.list"
  | "events.get"
  | "events.redeliver"
  | "events.emit"
  | "usage"
  | "tenants.usage"
  | "tenants.list"
  | "tenants.create"
  | "tenants.update"
  | "tenants.delete"
  | "tenants.config";

/** The handlers of events, usage and tenants. */
export function eventAndTenantHandlers(
  deps: ManagementDeps,
  scope: Scope,
): Pick<Handlers, EventAndTenantOperations> {
  const { store } = deps;
  const {
    tenantFor,
    checkProject,
    checkUnlimited,
    sourceRef,
    admin,
    summaryOf,
    eventOf,
    suspended,
    releaseHeld,
    tenantByName,
    windowOf,
    rowsOf,
  } = scope;
  return {
    "events.list": async (input, context) => {
      const tenant = tenantFor(context);
      if (input.project !== undefined) {
        checkProject(context, input.project);
      } else {
        checkUnlimited(context);
      }
      const limit = input.limit ?? DEFAULT_PAGE;
      const events = await store.list(tenant.name, {
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.source === undefined ? {} : { source: input.source }),
        ...(input.event === undefined ? {} : { event: input.event }),
        ...(input.since === undefined ? {} : { since: input.since }),
        ...(input.before === undefined ? {} : { before: input.before }),
        ...(input.verified === undefined ? {} : { verified: input.verified === "true" }),
        limit,
      });
      const summaries = await Promise.all(
        events.map(async (event) => summary(await summaryOf(tenant, event))),
      );
      const last = events.at(-1);
      return {
        events: summaries,
        next: last !== undefined && events.length === limit ? last.id : null,
      };
    },
    "events.get": async (input, context) => {
      const tenant = tenantFor(context);
      const event = await eventOf(tenant, input.id);
      checkProject(context, event.project);
      return summaryOf(tenant, event);
    },
    "events.redeliver": async (input, context) => {
      const tenant = tenantFor(context);
      const event = await eventOf(tenant, input.id);
      checkProject(context, event.project);
      if (!event.verification.ok) {
        throw new BriefkastenError(
          "bad_request",
          "a delivery that failed verification is never handed out",
        );
      }
      if (event.held) {
        await store.release(tenant.name, event.id);
      }
      const released = { ...event, held: false };
      const subscriber = input.subscriber === undefined ? {} : { subscriber: input.subscriber };
      const queued =
        deps.fanout.publish(released, { redelivery: !event.held, ...subscriber }) +
        (await deps.driver.offer(released, {
          redelivery: !event.held,
          direct: true,
          ...subscriber,
        }));
      return { queued };
    },
    "events.emit": async (input, context) => {
      const tenant = tenantFor(context);
      const ref = sourceRef(tenant, context, input.project, input.source);
      const adapter = await deps.instances.adapterOf(ref.source.adapter, ref.source.options);
      if (adapter.arbitraryEvents !== true && adapter.events[input.event] === undefined) {
        throw new BriefkastenError(
          "bad_request",
          `${adapter.id} has no event ${input.event} (it has ${Object.keys(adapter.events).join(", ")})`,
        );
      }
      const fits = await deps.budget.fits(tenant.name, tenant.limits.eventsPerMonth);
      if (!fits && tenant.limits.overLimit === "refuse") {
        throw new BriefkastenError("rate_limited", "this tenant used its events for the month");
      }
      const id = await deps.ingest.emit(
        ref,
        adapter.id,
        {
          event: input.event,
          target: input.target,
          body: input.body ?? {},
        },
        !fits,
      );
      return { id };
    },
    usage: async (input, context) => {
      const tenant = tenantFor(context);
      checkUnlimited(context);
      const window = windowOf(input);
      return { tenant: tenant.name, ...window, rows: await rowsOf(tenant.name, window) };
    },
    "tenants.usage": async (input) => {
      admin();
      const window = windowOf(input);
      const names = input.tenant === undefined ? [...deps.state().tenants.keys()] : [input.tenant];
      const rows = await Promise.all(
        names.map(async (tenant) =>
          (await rowsOf(tenant, window)).map((row) => ({ tenant, ...row })),
        ),
      );
      return { ...window, rows: rows.flat() };
    },
    "tenants.list": () =>
      Promise.resolve({ tenants: [...deps.state().tenants.values()].map(tenantView) }),
    "tenants.create": async (input) => {
      const tenants = admin();
      if (tenantOf(deps.state(), input.name) !== undefined) {
        throw new BriefkastenError("conflict", `tenant ${input.name} exists`);
      }
      await tenants.create({
        name: input.name,
        status: "active",
        plan: input.plan ?? "default",
        limits: input.limits ?? deps.state().settings.limits,
        version: 1,
        owners: input.owners ?? [],
        projects: { [DEFAULT_PROJECT]: { sources: {}, routes: [] } },
        tokens: {},
      });
      await deps.reload();
      return tenantView(tenantByName(input.name));
    },
    "tenants.update": async (input) => {
      const tenants = admin();
      tenantByName(input.tenant);
      await tenants.update(input.tenant, {
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.plan === undefined ? {} : { plan: input.plan }),
        ...(input.limits === undefined ? {} : { limits: input.limits }),
      });
      await deps.reload();
      const tenant = tenantByName(input.tenant);
      suspended(tenant);
      await releaseHeld(tenant);
      return tenantView(tenant);
    },
    "tenants.delete": async (input) => {
      const tenants = admin();
      tenantByName(input.tenant);
      await tenants.delete(input.tenant);
      deps.fanout.closeTenant(input.tenant, "deleted");
      await store.dropTenant(input.tenant);
      await deps.delivery.dropTenant(input.tenant);
      deps.budget.forget(input.tenant);
      await deps.reload();
      return { deleted: true };
    },
    "tenants.config": async (input) => {
      const tenants = admin();
      const keys = deps.state().settings.controlPlane?.keys;
      if (keys === undefined || Object.keys(keys).length === 0) {
        throw new BriefkastenError(
          "unavailable",
          "set controlPlane.keys to accept a control plane's configs",
        );
      }
      const config = await verifyEnvelope(
        { config: input.config, signature: input.signature },
        keys,
      );
      if (config.tenant !== input.tenant) {
        throw new BriefkastenError(
          "bad_request",
          `the config is for tenant ${config.tenant}, not ${input.tenant}`,
        );
      }
      const current = tenantOf(deps.state(), input.tenant);
      if (current !== undefined && current.version >= config.version) {
        // Already there (a retry, or a push that crossed a newer one): the version kept answers.
        return { version: current.version };
      }
      const version = await tenants.replace(config);
      await deps.reload();
      const tenant = tenantOfDesired(config);
      suspended(tenant);
      await releaseHeld(tenant);
      return { version };
    },
  };
}
