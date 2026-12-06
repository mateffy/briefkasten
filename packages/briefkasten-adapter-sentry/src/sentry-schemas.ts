import { z } from "zod";

/**
 * Sentry's integration webhooks, as its documentation describes them
 * (https://docs.sentry.io/organization/integrations/integration-platform/webhooks/):
 *
 *   headers: Sentry-Hook-Resource: issue, Sentry-Hook-Timestamp, Sentry-Hook-Signature, Request-ID
 *   body:    { action: "created", installation: { uuid }, data: { issue: { … } }, actor: { … } }
 *
 * The resource names what changed and the action what happened to it. This adapter publishes
 * the four resources an integration subscribes to for errors and alerts:
 *
 * | Resource       | Actions                                                     | `data` holds           |
 * | -------------- | ----------------------------------------------------------- | ---------------------- |
 * | `issue`        | `created`, `resolved`, `assigned`, `archived`, `unresolved` | `issue`                |
 * | `error`        | `created`                                                   | `error`                |
 * | `event_alert`  | `triggered`                                                 | `event`, `triggered_rule` |
 * | `metric_alert` | `critical`, `warning`, `resolved`                           | `metric_alert`, `description_title`, … |
 *
 * The fields this adapter addresses an event by are required; everything else passes through,
 * so a field Sentry adds later does not drop a delivery.
 */

/** The actions of each resource this adapter publishes, as Sentry's resource pages list them. */
export const RESOURCES = {
  issue: ["created", "resolved", "assigned", "archived", "unresolved"],
  error: ["created"],
  event_alert: ["triggered"],
  metric_alert: ["critical", "warning", "resolved"],
} as const;
export type SentryResource = keyof typeof RESOURCES;

/** An id Sentry sends as text in one place and as a number in another; always text here. */
const id = z
  .union([z.string().min(1), z.number().int().nonnegative()])
  .transform((value) => String(value));

/** Who caused it: a user, the integration itself, or Sentry (`{ type: "application" }`). */
const actorSchema = z
  .object({ type: z.string().nullish(), id: id.nullish(), name: z.string().nullish() })
  .passthrough();

const installationSchema = z.object({ uuid: z.string().min(1) }).passthrough();

/** What every delivery has: the action, the installation, the resource's data and the actor. */
export const deliverySchema = z
  .object({
    action: z.string().min(1),
    installation: installationSchema.nullish(),
    data: z.record(z.string(), z.unknown()),
    actor: actorSchema.nullish(),
  })
  .passthrough();
export type SentryDelivery = z.infer<typeof deliverySchema>;

/** What every event body has besides its action and data: the delivery as Sentry posted it. */
const envelope = {
  installation: installationSchema.nullish(),
  actor: actorSchema.nullish(),
};

const projectSchema = z
  .object({ id: id, name: z.string().nullish(), slug: z.string().nullish() })
  .passthrough();

/** An issue: `data.issue` of an `issue` delivery. */
export const issueSchema = z
  .object({
    id: id,
    shortId: z.string().nullish(),
    title: z.string(),
    culprit: z.string().nullish(),
    level: z.string().nullish(),
    status: z.string().nullish(),
    substatus: z.string().nullish(),
    priority: z.string().nullish(),
    project: projectSchema.nullish(),
    web_url: z.string().nullish(),
    permalink: z.string().nullish(),
    assignedTo: z.unknown().optional(),
  })
  .passthrough();

/** An error event: `data.error` of an `error` delivery. */
export const errorSchema = z
  .object({
    event_id: z.string().min(1),
    issue_id: id,
    title: z.string(),
    project: id.nullish(),
    level: z.string().nullish(),
    culprit: z.string().nullish(),
    datetime: z.string().nullish(),
    environment: z.string().nullish(),
    release: z.string().nullish(),
    web_url: z.string().nullish(),
    issue_url: z.string().nullish(),
  })
  .passthrough();

/** The event an issue alert fired on: `data.event` of an `event_alert` delivery. */
export const alertEventSchema = errorSchema;

/** An incident: `data.metric_alert` of a `metric_alert` delivery. */
export const metricAlertSchema = z
  .object({
    id: id,
    identifier: id.nullish(),
    title: z.string().nullish(),
    status: z.number().nullish(),
    projects: z.array(z.string()).nullish(),
    alert_rule: z.object({ id: id, name: z.string() }).passthrough(),
  })
  .passthrough();

/** The body of an `issue.<action>` event: the delivery as Sentry posted it. */
export const issueEventSchema = z
  .object({
    ...envelope,
    action: z.enum(RESOURCES.issue),
    data: z.object({ issue: issueSchema }).passthrough(),
  })
  .passthrough();
export type SentryIssueEvent = z.infer<typeof issueEventSchema>;

/** The body of an `error.created` event. */
export const errorEventSchema = z
  .object({
    ...envelope,
    action: z.enum(RESOURCES.error),
    data: z.object({ error: errorSchema }).passthrough(),
  })
  .passthrough();
export type SentryErrorEvent = z.infer<typeof errorEventSchema>;

/** The body of an `event_alert.triggered` event: the event and the rule that fired. */
export const eventAlertEventSchema = z
  .object({
    ...envelope,
    action: z.enum(RESOURCES.event_alert),
    data: z.object({ event: alertEventSchema, triggered_rule: z.string() }).passthrough(),
  })
  .passthrough();
export type SentryEventAlertEvent = z.infer<typeof eventAlertEventSchema>;

/** The body of a `metric_alert.<action>` event: the incident and its alert rule. */
export const metricAlertEventSchema = z
  .object({
    ...envelope,
    action: z.enum(RESOURCES.metric_alert),
    data: z
      .object({
        metric_alert: metricAlertSchema,
        description_title: z.string().nullish(),
        description_text: z.string().nullish(),
        web_url: z.string().nullish(),
      })
      .passthrough(),
  })
  .passthrough();
export type SentryMetricAlertEvent = z.infer<typeof metricAlertEventSchema>;

/**
 * The events this adapter publishes, by resource: an event is named `<resource>.<action>`
 * (`issue.created`, `metric_alert.critical`).
 */
export const events = {
  issue: issueEventSchema,
  error: errorEventSchema,
  event_alert: eventAlertEventSchema,
  metric_alert: metricAlertEventSchema,
};
