import type { EventStore, StoredEvent } from "briefkasten";

/**
 * The event log after an id, a page at a time: what a stream's catch-up, an `all` subscriber's
 * own catch-up and a `one` group's cursor read. When the id is gone (past the retention), a gap
 * comes first, then the oldest events kept.
 */

/** How many events of the log are read at a time. */
export const PAGE = 200;

export type LogItem =
  | { readonly kind: "gap"; readonly since: string }
  | { readonly kind: "event"; readonly event: StoredEvent };

/**
 * The events after `since` (from the start without one), in order, with a gap when it is gone.
 *
 * @yields Each event in order, after a gap item when `since` is no longer kept.
 */
export async function* logAfter(
  store: Pick<EventStore, "after">,
  tenant: string,
  since: string | undefined,
): AsyncGenerator<LogItem> {
  let cursor = since;
  for (;;) {
    const page = await store.after(tenant, cursor, PAGE);
    if (!page.found && cursor !== undefined) {
      yield { kind: "gap", since: cursor };
    }
    for (const event of page.events) {
      cursor = event.id;
      yield { kind: "event", event };
    }
    if (page.events.length < PAGE) {
      return;
    }
  }
}
