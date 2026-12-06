import { presetAdapter, presetBuilder, type NoOptions } from "briefkasten";
import { sentryPreset } from "./preset";
import { deliveries, samples } from "./samples";

/**
 * The Sentry adapter: an internal integration's webhooks become events named
 * `<resource>.<action>` (`issue.created`, `error.created`, `event_alert.triggered`,
 * `metric_alert.critical`), each carrying the delivery as Sentry posted it. It is a preset
 * (`./preset.ts`): Sentry needs no code of its own.
 *
 * Sentry needs no options: the Client Secret of the internal integration (Settings → Developer
 * Settings → Custom Integrations) is the source's secret.
 */
export type SentryOptions = NoOptions;

/** The `sentry` adapter's definition, which a JSON config names as `"adapter": "sentry"`. */
export const adapter = presetAdapter(sentryPreset, { deliveries, samples });

/**
 * The `sentry` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { sentry: sentry({ secrets: [env("SENTRY_CLIENT_SECRET")] }) }
 */
export const sentry = presetBuilder(adapter, deliveries);

/** The Sentry adapter's event tables, for a client's typed handlers. */
export type SentryEvents = typeof sentryPreset.events;
