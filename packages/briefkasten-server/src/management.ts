import {
  BriefkastenError,
  adapterView,
  MODES,
  REFRESH_GRANT,
  base62Token,
  randomToken,
  sampleOf,
  sha256Hex,
  newSecret,
  signingSecret,
  DEFAULT_GRACE_SECONDS,
  DEFAULT_DELIVERY,
  PUSH_DELIVERY,
} from "briefkasten";

import {
  checkDelivery,
  checkEndpoint,
  deliveryHandlers,
  endpointChangeOf,
  endpointView,
  newEndpointOf,
  subscriberOf,
} from "./management-delivery";
import { eventAndTenantHandlers } from "./management-events";
import {
  scopeOf,
  summary,
  sourceCount,
  sourceView,
  streamUrlOf,
  subscriberView,
  tokenView,
  need,
  type Handlers,
  type ManagementDeps,
} from "./management-scope";

/**
 * What every management operation does, once, whoever calls it: the HTTP API, the CLI's local
 * target, the MCP server. Access (who may call) is checked before a handler runs; a handler
 * checks what depends on the data (the tenant, the project a token is limited to, the limits).
 */

export function createHandlers(deps: ManagementDeps): Handlers {
  const shared = scopeOf(deps);
  const { tenantFor, checkUnlimited, projectOf, sourceRef, change, summaryOf } = shared;
  return {
    "auth.methods": () =>
      Promise.resolve({ instance: "self-hosted", methods: [...deps.login.methods()] }),
    "auth.email.start": (input) => deps.login.emailStart(input.email),
    "auth.email.verify": (input) => deps.login.emailVerify(input.login_id, input.code),
    "auth.mfa": () =>
      Promise.reject(
        new BriefkastenError(
          "unavailable",
          "a self-hosted instance signs in without a second factor",
        ),
      ),
    "auth.token": (input) =>
      input.grant_type === REFRESH_GRANT
        ? deps.login.refresh(String(input.refresh_token))
        : deps.login.deviceToken(String(input.device_code)),
    "auth.logout": async (input) => {
      await deps.login.logout(input.refresh_token);
      return { ok: true };
    },
    "auth.device.start": () => deps.login.deviceStart(),
    "auth.device.approve": async (input, context) => {
      await deps.login.deviceApprove(need(context), input.user_code);
      return { approved: true };
    },
    whoami: (_input, context) => {
      const { settings } = deps.state();
      const who = need(context);
      const instance = {
        kind: "self-hosted" as const,
        mode: settings.mode,
        url: settings.server.publicUrl ?? "",
        hooksUrl: settings.server.publicUrl ?? "",
      };
      const scope = who.kind === "admin" ? "admin" : who.scope;
      const principal = { kind: scope, scopes: [scope], readOnly: false };
      if (who.kind === "admin") {
        return Promise.resolve({
          instance,
          account: null,
          tenant: null,
          plan: { id: "self-hosted", name: "self-hosted" },
          limits: null,
          billing: false,
          principal,
        });
      }
      const tenant = tenantFor(context);
      return Promise.resolve({
        instance,
        account: who.name.includes("@") ? { id: who.name, email: who.name } : null,
        tenant: { id: tenant.name, status: tenant.status },
        plan: { id: tenant.plan, name: tenant.plan },
        limits: tenant.limits,
        billing: false,
        principal,
      });
    },
    "projects.list": (_input, context) => {
      const tenant = tenantFor(context);
      const principal = need(context);
      return Promise.resolve({
        projects: Object.entries(tenant.projects)
          .filter(
            ([name]) =>
              principal.kind === "admin" ||
              principal.project === null ||
              principal.project === name,
          )
          .map(([name, project]) => ({ name, sources: Object.keys(project.sources).length })),
      });
    },
    "projects.create": async (input, context) => {
      const tenant = tenantFor(context);
      checkUnlimited(context);
      if (!MODES[deps.state().settings.mode].projects) {
        throw new BriefkastenError(
          "bad_request",
          "single mode has one project: use personal mode for more",
        );
      }
      await change(tenant, { kind: "project.create", project: input.name });
      return { name: input.name };
    },
    "projects.delete": async (input, context) => {
      const tenant = tenantFor(context);
      checkUnlimited(context);
      if (!MODES[deps.state().settings.mode].projects) {
        throw new BriefkastenError(
          "bad_request",
          "single mode has one project, which cannot be deleted",
        );
      }
      await change(tenant, { kind: "project.delete", project: input.project });
      return { deleted: true };
    },
    "sources.list": (input, context) => {
      const tenant = tenantFor(context);
      const project = projectOf(tenant, context, input.project);
      const { settings } = deps.state();
      return Promise.resolve({
        sources: Object.entries(project.sources).map(([name, source]) =>
          sourceView(settings, { tenant, project: input.project, name, source }),
        ),
      });
    },
    "sources.create": async (input, context) => {
      const tenant = tenantFor(context);
      const name = input.name ?? input.adapter;
      projectOf(tenant, context, input.project);
      const options = input.options ?? {};
      const adapter = await deps.instances.adapterOf(input.adapter, options);
      const { limits } = tenant;
      if (limits.sources !== null && sourceCount(tenant) >= limits.sources) {
        throw new BriefkastenError("limit", `the plan allows ${limits.sources} sources`);
      }
      const { settings } = deps.state();
      const taken = Object.entries(tenant.projects).find(
        ([, project]) => project.sources[name] !== undefined,
      );
      if (!settings.hooks.hasProject && taken !== undefined) {
        throw new BriefkastenError(
          "conflict",
          `source ${name} exists in project ${taken[0]}, and hook URLs (${settings.hooks.template}) name only the source`,
        );
      }
      const secret =
        input.secret ?? newSecret(deps.runtime.random, adapter.secret?.format ?? "whsec");
      const updated = await change(tenant, {
        kind: "source.create",
        project: input.project,
        source: name,
        adapter: input.adapter,
        options,
        secret,
        at: deps.runtime.now(),
      });
      const ref = sourceRef(updated, context, input.project, name);
      await deps.startSource(ref);
      return { ...sourceView(settings, ref), secret };
    },
    "sources.update": async (input, context) => {
      const tenant = tenantFor(context);
      const current = sourceRef(tenant, context, input.project, input.source);
      const adapter = await deps.instances.adapterOf(
        current.source.adapter,
        input.options ?? current.source.options,
      );
      const rotated =
        input.rotateSecret === true
          ? newSecret(deps.runtime.random, adapter.secret?.format ?? "whsec")
          : undefined;
      const secret = rotated ?? input.secret;
      const updated = await change(tenant, {
        kind: "source.update",
        project: input.project,
        source: input.source,
        ...(input.options === undefined ? {} : { options: input.options }),
        ...(secret === undefined
          ? {}
          : {
              rotate: {
                secret,
                graceSeconds: input.graceSeconds ?? DEFAULT_GRACE_SECONDS,
                at: deps.runtime.now(),
              },
            }),
      });
      const ref = sourceRef(updated, context, input.project, input.source);
      await deps.startSource(ref);
      return { ...sourceView(deps.state().settings, ref), secret: rotated ?? null };
    },
    "sources.delete": async (input, context) => {
      const tenant = tenantFor(context);
      sourceRef(tenant, context, input.project, input.source);
      await change(tenant, { kind: "source.delete", project: input.project, source: input.source });
      return { deleted: true };
    },
    "sources.test": async (input, context) => {
      const tenant = tenantFor(context);
      const ref = sourceRef(tenant, context, input.project, input.source);
      const adapter = await deps.instances.adapterOf(ref.source.adapter, ref.source.options);
      const sample = sampleOf(adapter, input.event);
      if (sample === undefined) {
        const known = (adapter.samples ?? []).map((each) => each.event);
        throw new BriefkastenError(
          "bad_request",
          known.length === 0
            ? `${adapter.id} has no samples`
            : `${adapter.id} has no sample ${String(input.event)}; it has: ${known.join(", ")}`,
        );
      }
      const now = deps.runtime.now();
      const secret = signingSecret(ref.source.secrets, now);
      if (secret === undefined) {
        throw new BriefkastenError("bad_request", `${ref.name} has no live secret: rotate it`);
      }
      const delivery = await sample.delivery({
        secret,
        now,
        id: randomToken("dlv", deps.runtime.random),
      });
      const fits = await deps.budget.fits(tenant.name, tenant.limits.eventsPerMonth);
      if (!fits && tenant.limits.overLimit === "refuse") {
        throw new BriefkastenError("rate_limited", "this tenant used its events for the month");
      }
      const [first] = await deps.ingest.inject(ref, delivery, !fits);
      if (first === undefined) {
        throw new BriefkastenError(
          "bad_request",
          `${adapter.id} made no event of the sample ${sample.event}`,
        );
      }
      return { event: summary(await summaryOf(tenant, first)) };
    },
    "adapters.list": async () => {
      // The registry's own, and any a source names that it can load besides.
      const named = [...deps.state().tenants.values()].flatMap((tenant) =>
        Object.values(tenant.projects).flatMap((project) =>
          Object.values(project.sources).map((source) => source.adapter),
        ),
      );
      const resolved = await Promise.all(named.map((id) => deps.adapters.resolve(id)));
      const byId = new Map(
        [
          ...(await deps.adapters.list()),
          ...resolved.flatMap((each) => (each === undefined ? [] : [each])),
        ].map((adapter) => [adapter.id, adapter]),
      );
      return { adapters: [...byId.values()].map(adapterView) };
    },
    "routes.get": (input, context) => {
      const tenant = tenantFor(context);
      return Promise.resolve({ routes: [...projectOf(tenant, context, input.project).routes] });
    },
    "routes.put": async (input, context) => {
      const tenant = tenantFor(context);
      projectOf(tenant, context, input.project);
      await change(tenant, { kind: "routes.set", project: input.project, routes: input.routes });
      return { routes: input.routes };
    },
    "tokens.list": async (input, context) => {
      const tenant = tenantFor(context);
      checkUnlimited(context);
      const tokens = [];
      for (const [name, token] of Object.entries(tenant.tokens)) {
        tokens.push(tokenView(name, token, await endpointView(deps, tenant, name)));
      }
      return {
        tokens: tokens.filter((token) => input.kind === undefined || token.kind === input.kind),
      };
    },
    "tokens.create": async (input, context) => {
      const tenant = tenantFor(context);
      checkUnlimited(context);
      const project = input.project ?? null;
      if (project !== null) {
        projectOf(tenant, context, project);
      }
      const subscriber = input.kind === "subscriber";
      // A management token here reads and writes everything: a narrower one would be a promise
      // this instance does not keep.
      const scopes = input.scopes ?? ["read", "write"];
      if (!scopes.includes("read") || !scopes.includes("write")) {
        throw new BriefkastenError(
          "bad_request",
          "this instance's management tokens read and write everything: give no scopes, or read and write",
        );
      }
      const { limits } = tenant;
      const subscribers = Object.values(tenant.tokens).filter(
        (token) => token.scope === "subscribe",
      ).length;
      if (subscriber && limits.subscribers !== null && subscribers >= limits.subscribers) {
        throw new BriefkastenError("limit", `the plan allows ${limits.subscribers} subscribers`);
      }
      if (tenant.tokens[input.name] !== undefined) {
        throw new BriefkastenError("conflict", `a token named ${input.name} exists`);
      }
      const pushed = subscriber ? input.endpoint : undefined;
      const delivery = subscriber
        ? (input.delivery ?? (pushed === undefined ? DEFAULT_DELIVERY : PUSH_DELIVERY))
        : null;
      if (delivery !== null) {
        checkDelivery(tenant, delivery);
        checkEndpoint(deps, pushed?.url, delivery);
      }
      const endpoint =
        pushed === undefined ? undefined : newEndpointOf(deps.runtime, pushed.url, pushed.secret);
      const token = base62Token(subscriber ? "bk_sub" : "bk_pat", deps.runtime.random);
      const kept = {
        scope: subscriber ? ("subscribe" as const) : ("manage" as const),
        project,
        filters: input.filters ?? [],
        tokenSha256: await sha256Hex(token),
        createdAt: new Date(deps.runtime.now()).toISOString(),
        delivery,
      };
      const updated = await change(tenant, {
        kind: "token.create",
        name: input.name,
        token: kept,
        ...(endpoint === undefined ? {} : { endpoint }),
      });
      const view = tokenView(
        input.name,
        { ...kept, endpoint: null },
        await endpointView(deps, updated, input.name),
      );
      return view.kind === "subscriber"
        ? {
            ...view,
            token,
            streamUrl:
              endpoint === undefined ? streamUrlOf(deps.state().settings, tenant.name) : null,
            endpointSecret: endpoint?.secret ?? null,
          }
        : { ...view, token };
    },
    "tokens.update": async (input, context) => {
      const tenant = tenantFor(context);
      checkUnlimited(context);
      const token = subscriberOf(tenant, input.id);
      const { endpoint } = token;
      const { change: endpointChange, secret: endpointSecret } = endpointChangeOf(
        deps.runtime,
        input.id,
        endpoint,
        input,
      );
      // A subscriber given an endpoint takes the push default unless a policy is given.
      const delivery =
        input.delivery ?? (endpointChange?.kind === "set" ? PUSH_DELIVERY : token.delivery);
      const url = input.endpoint === null ? undefined : (input.endpoint?.url ?? endpoint?.url);
      checkDelivery(tenant, delivery);
      checkEndpoint(deps, url, delivery);
      const updated = await change(tenant, {
        kind: "token.update",
        name: input.id,
        delivery,
        ...(endpointChange === undefined ? {} : { endpoint: endpointChange }),
      });
      return {
        ...subscriberView(
          input.id,
          { ...token, delivery },
          await endpointView(deps, updated, input.id),
        ),
        endpointSecret,
      };
    },
    "tokens.delete": async (input, context) => {
      const tenant = tenantFor(context);
      checkUnlimited(context);
      if (tenant.tokens[input.id] === undefined) {
        throw new BriefkastenError("not_found", `no token ${input.id}`);
      }
      await change(tenant, { kind: "token.delete", name: input.id });
      return { deleted: true };
    },
    ...eventAndTenantHandlers(deps, shared),
    ...deliveryHandlers(deps, shared),
  };
}
