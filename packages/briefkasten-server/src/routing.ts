import { routesSend, tokenAllows, type BriefkastenEvent, type Tenant } from "briefkasten";

/** Whether the event's project's routes send it to the subscriber (`briefkasten`'s rule). */
export function routedTo(tenant: Tenant, event: BriefkastenEvent, subscriber: string): boolean {
  return routesSend(tenant.projects[event.project]?.routes ?? [], event, subscriber);
}

/** The names of the subscribers an event goes to. */
export function subscribersOf(tenant: Tenant, event: BriefkastenEvent): readonly string[] {
  return Object.entries(tenant.tokens)
    .filter(
      ([name, token]) =>
        token.scope === "subscribe" && tokenAllows(token, event) && routedTo(tenant, event, name),
    )
    .map(([name]) => name);
}
