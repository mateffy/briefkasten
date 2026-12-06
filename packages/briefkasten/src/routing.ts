import { compileFilter } from "./glob";
import { matchesFilters, type BriefkastenEvent } from "./events";
import type { Route, Token } from "./model";

/**
 * Who gets an event, as plain functions with no Node or runtime dependency, so a gateway, a
 * control plane and a browser all decide it the same way. A subscriber token gets the events of
 * its tenant that its own scope allows (its project, its filters) and that its project's routes
 * send it. A project without routes sends every event to every subscriber.
 */

/** The parts of an event routes match on. */
export type RoutedEvent = Pick<BriefkastenEvent, "source" | "event" | "target">;

function globMatches(glob: string | undefined, value: string): boolean {
  return glob === undefined || compileFilter(glob).test(value);
}

/** Whether a route's match takes the event, whoever its subscribers are. */
export function routeMatches(route: Pick<Route, "match">, event: RoutedEvent): boolean {
  return (
    globMatches(route.match.source, event.source) &&
    globMatches(route.match.event, event.event) &&
    globMatches(route.match.target, event.target)
  );
}

/** Whether a project's routes send the event to the subscriber; no routes send everything. */
export function routesSend(
  routes: readonly Route[],
  event: RoutedEvent,
  subscriber: string,
): boolean {
  return (
    routes.length === 0 ||
    routes.some((route) => route.to.includes(subscriber) && routeMatches(route, event))
  );
}

/** Whether a token's own scope (its project, its filters) allows the event. */
export function tokenAllows(
  token: { readonly project: Token["project"]; readonly filters: readonly string[] },
  event: BriefkastenEvent,
): boolean {
  return (
    (token.project === null || token.project === event.project) &&
    matchesFilters(token.filters, event)
  );
}
