/**
 * The PostHog adapter for briefkasten: error tracking alerts as typed `error` events.
 *
 * An error tracking alert's HTTP Webhook destination posts the JSON Body briefkasten's PostHog
 * docs give, signed as Standard Webhooks. This package's preset verifies it and publishes an
 * `error` event addressed `<project>.<issue>`.
 */
export {
  EVENT_PREFIX,
  alertBodySchema,
  errorEventSchema,
  events,
  type PostHogAlertBody,
  type PostHogErrorEvent,
} from "./posthog-schemas";
export { adapter, posthog, type PostHogEvents, type PostHogOptions } from "./posthog";
export { posthogPreset } from "./preset";
export { samples } from "./samples";
