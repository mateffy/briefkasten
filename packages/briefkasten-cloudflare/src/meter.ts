import { COUNTERS, type EventStore } from "briefkasten";
import type { AnalyticsDataset } from "./runtime";

/**
 * Metering on Cloudflare: every count goes to the object's SQLite (the meter the usage API reads)
 * and, when the Worker has an Analytics Engine dataset bound, to it as well, one data point per
 * entry: indexed by tenant, blobs `project, source, event, subscriber`, doubles in the order of `COUNTERS`.
 */
export function analyticsMeter(
  store: EventStore,
  dataset: AnalyticsDataset | undefined,
): EventStore {
  if (dataset === undefined) {
    return store;
  }
  return {
    ...store,
    meter: async (entry) => {
      await store.meter(entry);
      dataset.writeDataPoint({
        indexes: [entry.tenant],
        blobs: [entry.project, entry.source, entry.event, entry.subscriber],
        doubles: COUNTERS.map((counter) => entry.counts[counter] ?? 0),
      });
    },
  };
}
