/**
 * The Sentry adapter for briefkasten: an internal integration's webhooks as typed events.
 *
 * Sentry posts a resource (`Sentry-Hook-Resource`) and an action, signed with HMAC-SHA256 of the
 * raw body and the integration's Client Secret (`Sentry-Hook-Signature`). This package verifies
 * them and publishes `issue.created`, `issue.resolved`, `issue.assigned`, `issue.archived`,
 * `issue.unresolved`, `error.created`, `event_alert.triggered` and `metric_alert.critical`,
 * `.warning` and `.resolved`, each with the delivery as its body.
 */
export {
  RESOURCES,
  alertEventSchema,
  deliverySchema,
  errorEventSchema,
  errorSchema,
  eventAlertEventSchema,
  events,
  issueEventSchema,
  issueSchema,
  metricAlertEventSchema,
  metricAlertSchema,
  type SentryDelivery,
  type SentryErrorEvent,
  type SentryEventAlertEvent,
  type SentryIssueEvent,
  type SentryMetricAlertEvent,
  type SentryResource,
} from "./sentry-schemas";
export {
  adapter,
  alertRuleTarget,
  isAction,
  isResource,
  issueTarget,
  sentry,
  sentryInstance,
  sentryOptionsSchema,
  toSentryEvent,
  type SentryEvents,
  type SentryOptions,
} from "./sentry";
export { samples } from "./samples";
export { signatureOf, signaturesEqual } from "./signature";
