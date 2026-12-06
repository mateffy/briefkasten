import {
  definePreset,
  eventTable,
  presetAdapter,
  presetBuilder,
  type NoOptions,
} from "briefkasten";
import { deliveries, samples } from "./samples";

/**
 * The generic adapter: any authenticated HTTP POST becomes a briefkasten event, without
 * provider-specific parsing. Useful for CI systems, cron pings, custom services, and testing.
 *
 * It is the engine's spec with its defaults, which are this adapter's behaviour:
 *   - target:  `x-briefkasten-target`, else `?target=`, else the path after the source's hook
 *              path (`/hooks/ci/main` → `main`), else "hook"
 *   - event:   `x-briefkasten-event` header (default "hook")
 *   - body:    parsed JSON, or `{ text }` for other content
 *   - auth:    a secret of the source, as `Authorization: Bearer <secret>` or
 *              `x-briefkasten-secret`
 *
 * A custom source is this adapter with `overrides`: the person's own spec.
 */

/** The generic adapter's preset: the spec's defaults, taking any text as a body too. */
export const genericPreset = definePreset({
  id: "generic",
  name: "Generic webhook",
  category: "generic",
  description:
    "CI jobs, cron, scripts, your own services: any sender that can send a secret header.",
  verification:
    "Each delivery carries a secret of the source, as `Authorization: Bearer <secret>` or in `x-briefkasten-secret`; the event comes from `x-briefkasten-event`, the target from `x-briefkasten-target`, `?target=` or the path after the hook URL.",
  docs: "https://briefkasten.fabrik.computer/docs/adapters/generic",
  setup: [
    "Post to the hook URL with the source's secret as `Authorization: Bearer <secret>`",
    "Name the event with `x-briefkasten-event` and the target with `x-briefkasten-target`",
  ],
  secret: { origin: "generated", format: "whsec", label: "Secret" },
  inputs: {},
  spec: { accepts: { contentTypes: ["json", "text"] } },
  events: eventTable(["hook"]),
  custom: true,
  fixtures: [],
});

export type GenericOptions = NoOptions;

/** The `generic` adapter's definition, which a JSON config names as `"adapter": "generic"`. */
export const adapter = presetAdapter(genericPreset, { deliveries, samples });

/**
 * The `generic` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { ci: generic({ secrets: [env("CI_HOOK_SECRET")] }) }
 */
export const generic = presetBuilder(adapter, deliveries);

/** The Generic adapter's event tables, for a client's typed handlers. */
export type GenericEvents = typeof genericPreset.events;
