import { ADAPTERS } from "@briefkasten/presets";
import { flattenBuilders, type DeliveryBuilder } from "briefkasten";

/**
 * The typed delivery builders of every built-in adapter, by adapter id, named as `--event` takes
 * them: the code's own (`github.events.pullRequest.opened` is `pull_request.opened`), or one per
 * fixture of a preset, signed by its spec's signer.
 */

/** An adapter's builders, by event name, in the order the adapter declares them. */
export function buildersOf(id: string): ReadonlyMap<string, DeliveryBuilder> {
  const adapter = ADAPTERS.find((each) => each.id === id);
  if (adapter === undefined) {
    throw new Error(
      `the CLI cannot build ${id} deliveries (it can: ${ADAPTERS.map((each) => each.id).join(", ")})`,
    );
  }
  const builders = flattenBuilders(adapter.deliveries);
  if (builders.size === 0) {
    // A provider that signs with its private key: only it can make a delivery.
    throw new Error(`the CLI cannot build ${id} deliveries: only ${adapter.name} can sign them`);
  }
  return builders;
}
