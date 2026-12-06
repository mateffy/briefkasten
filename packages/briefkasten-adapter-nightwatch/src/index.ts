/**
 * The Laravel Nightwatch adapter for briefkasten: issue webhooks as typed `error` events.
 *
 * Nightwatch posts `issue.opened`, `issue.reopened`, `issue.ignored` and `issue.resolved`,
 * signed with HMAC-SHA256 of the raw body (`Nightwatch-Signature`). This package verifies them
 * and publishes each as an `error` event addressed `<application id>.<ref>`.
 */
export {
  ACTIONS,
  deliverySchema,
  errorEventSchema,
  events,
  issuePayloadSchema,
  type NightwatchAction,
  type NightwatchDelivery,
  type NightwatchErrorEvent,
  type NightwatchIssuePayload,
} from "./nightwatch-schemas";
export {
  DELIVERY_WINDOW_MS,
  actionOf,
  adapter,
  isFresh,
  nightwatch,
  nightwatchInstance,
  nightwatchOptionsSchema,
  targetOf,
  toErrorEvent,
  type NightwatchEvents,
  type NightwatchOptions,
} from "./nightwatch";
export { samples } from "./samples";
export { signatureOf, signaturesEqual } from "./signature";
