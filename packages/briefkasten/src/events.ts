import { z } from "zod";
import { compileFilter } from "./glob";

/**
 * The event envelope. The gateway receives a webhook, has the source's adapter verify and
 * normalise it, and hands this shape to every subscriber the event is routed to, over SSE or a
 * WebSocket. Ids are stable: a client that sees one twice (at-least-once delivery) drops the
 * second.
 */
export const BriefkastenEvent = z.object({
  /** Gateway-generated, time-ordered; a client resumes after the last one it saw (`since`). */
  id: z.string().min(1),
  /** Whose event it is. A stream only ever carries one tenant's events. */
  tenant: z.string().min(1),
  /** The project the receiving source belongs to. */
  project: z.string().min(1),
  /** The adapter that verified and normalised the delivery, e.g. `github`. */
  adapter: z.string().min(1),
  /** The source (one webhook sender) that received it, e.g. `ada`. */
  source: z.string().min(1),
  /** Adapter-defined address inside the source, e.g. `octo/repo:pull:12`. Never empty. */
  target: z.string().min(1),
  /** Adapter-defined event name, e.g. `pull_request`. */
  event: z.string().min(1),
  /** When the gateway accepted it (ISO 8601). */
  at: z.string(),
  /** The adapter's normalised payload; `{}` when it has nothing to add. */
  body: z.record(z.string(), z.unknown()),
  /** True for a sample sent with `sources.test` (`briefkasten source test`), not a provider's. */
  test: z.boolean().optional(),
});
export type BriefkastenEvent = z.infer<typeof BriefkastenEvent>;

/**
 * The address globs match against, inside one tenant:
 * `<project>:<adapter>:<source>:<target>:<event>`. The target may itself contain `:`, so a glob
 * that names the event after a target uses `**` (`*:github:*:**:push`).
 */
export function eventAddress(
  event: Pick<BriefkastenEvent, "project" | "adapter" | "source" | "target" | "event">,
): string {
  return `${event.project}:${event.adapter}:${event.source}:${event.target}:${event.event}`;
}

/** Whether an event's address matches any of the globs; no globs match everything. */
export function matchesFilters(filters: readonly string[], event: BriefkastenEvent): boolean {
  const address = eventAddress(event);
  return filters.length === 0 || filters.some((filter) => compileFilter(filter).test(address));
}
