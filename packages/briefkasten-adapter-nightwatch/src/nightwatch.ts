import { presetAdapter, presetBuilder, type NoOptions } from "briefkasten";
import { nightwatchPreset } from "./preset";
import { deliveries, samples } from "./samples";

/**
 * The Laravel Nightwatch adapter: an issue opened, reopened, ignored or resolved becomes an
 * `error` event, addressed `<application>.<ref>`. It is a preset (`./preset.ts`): Nightwatch
 * needs no code of its own.
 *
 * Nightwatch needs no options: the signing secret from the application's Issues settings →
 * Webhooks → Edit is the source's secret.
 */
export type NightwatchOptions = NoOptions;

/** The `nightwatch` adapter's definition, which a JSON config names as `"adapter": "nightwatch"`. */
export const adapter = presetAdapter(nightwatchPreset, { deliveries, samples });

/**
 * The `nightwatch` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { nightwatch: nightwatch({ secrets: [env("NIGHTWATCH_WEBHOOK_SECRET")] }) }
 */
export const nightwatch = presetBuilder(adapter, deliveries);

/** The Nightwatch adapter's event tables, for a client's typed handlers. */
export type NightwatchEvents = typeof nightwatchPreset.events;
