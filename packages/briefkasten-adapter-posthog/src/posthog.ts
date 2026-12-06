import { presetAdapter, presetBuilder, type NoOptions } from "briefkasten";
import { posthogPreset } from "./preset";
import { deliveries, samples } from "./samples";

/**
 * The PostHog adapter: an error tracking alert (an issue created, reopened, resolved, …) becomes
 * an `error` event, addressed `<project>.<issue>`. It is a preset (`./preset.ts`): PostHog needs
 * no code of its own.
 *
 * PostHog needs no options: the destination's Signing secret is the source's secret, a Standard
 * Webhooks secret (`whsec_` and the base64 of at least 24 bytes). The gateway makes one in that
 * form when it makes the source's secret, to paste into PostHog.
 */
export type PostHogOptions = NoOptions;

/** The `posthog` adapter's definition, which a JSON config names as `"adapter": "posthog"`. */
export const adapter = presetAdapter(posthogPreset, { deliveries, samples });

/**
 * The `posthog` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { posthog: posthog({ secrets: [env("POSTHOG_WEBHOOK_SECRET")] }) }
 */
export const posthog = presetBuilder(adapter, deliveries);

/** The PostHog adapter's event tables, for a client's typed handlers. */
export type PostHogEvents = typeof posthogPreset.events;
