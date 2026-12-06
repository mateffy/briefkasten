/**
 * The PostHog adapter for briefkasten: error tracking alerts as typed `error` events.
 *
 * An error tracking alert in PostHog is an HTTP Webhook destination on one of its internal issue
 * events (`$error_tracking_issue_created`, `…_reopened`, `…_resolved`, …), signed in the Standard
 * Webhooks format. This package verifies those deliveries and publishes each as an `error` event
 * addressed `<project id>.<issue id>`.
 */
export {
  EVENT_PREFIX,
  alertBodySchema,
  errorEventSchema,
  events,
  type PostHogAlertBody,
  type PostHogErrorEvent,
} from "./posthog-schemas";
export {
  DELIVERY_WINDOW_MS,
  actionOf,
  adapter,
  isFresh,
  posthog,
  posthogInstance,
  posthogOptionsSchema,
  targetOf,
  toErrorEvent,
  type PostHogEvents,
  type PostHogOptions,
} from "./posthog";
export { samples } from "./samples";
export { MIN_SECRET_BYTES, keyOf, signatureOf, signaturesEqual, signedWith } from "./signature";
