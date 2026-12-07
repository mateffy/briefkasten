import {
  BriefkastenError,
  TENANT_HEADER,
  WS_PROTOCOL,
  matchesFilters,
  tokenAllows,
  type BriefkastenEvent,
  type EventStore,
  type Principal,
  type Runtime,
} from "briefkasten";
import { dispatched, policyOf } from "./delivery/policy";
import { sendCounts } from "./delivery/sent";
import type { GatewayDelivery } from "./gateway-delivery";
import type { StreamOpening } from "./gateway";
import { TENANT_STREAM, errorResponse, namedTenant, pathOf } from "./http";
import { routedTo } from "./routing";
import type { GatewayState } from "./state";
import { openSession, type Fanout } from "./stream";

/** Opening the event stream: whose tenant, which events a token may see, and which session. */

export interface StreamOpenerDeps {
  readonly state: () => GatewayState;
  readonly principalOf: (request: Request) => Promise<Principal | undefined>;
  readonly store: EventStore;
  readonly fanout: Fanout;
  readonly runtime: Runtime;
  readonly log: (line: string) => void;
  readonly delivery: GatewayDelivery;
}

export function streamOpener(deps: StreamOpenerDeps): (request: Request) => Promise<StreamOpening> {
  /** The stream's tenant and who may see what, for a request. */
  return async function openStream(request: Request): Promise<StreamOpening> {
    try {
      const url = new URL(request.url);
      const path = pathOf(url);
      const principal = await deps.principalOf(request);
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
      const tenant = deps.state().tenants.get(tenantName);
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
      const visible = (event: BriefkastenEvent): boolean => {
        if (principal.kind === "admin") {
          return true;
        }
        const live = deps.state().tenants.get(tenantName);
        return (
          live !== undefined &&
          tokenAllows(principal, event) &&
          (subscriber === undefined || routedTo(live, event, subscriber))
        );
      };
      const policy = subscriber === undefined ? undefined : policyOf(tenant, subscriber);
      const session =
        subscriber !== undefined && policy !== undefined && dispatched(policy)
          ? deps.delivery.session(url, tenant, subscriber, policy, {
              wants: (event) =>
                (project === undefined || event.project === project) &&
                matchesFilters(filters, event) &&
                visible(event),
              ...(since.length > 0 ? { since } : {}),
            })
          : openSession(
              {
                store: deps.store,
                fanout: deps.fanout,
                now: deps.runtime.now,
                log: deps.log,
                delivered: (event, name, redelivery) => {
                  void deps.store.meter({
                    tenant: event.tenant,
                    at: deps.runtime.now(),
                    project: event.project,
                    source: event.source,
                    event: event.event,
                    subscriber: name,
                    counts: sendCounts(redelivery),
                  });
                },
              },
              {
                tenant: tenantName,
                ...(subscriber === undefined ? {} : { subscriber }),
                allowed: visible,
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
  };
}
