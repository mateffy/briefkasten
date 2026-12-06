import { z } from "zod";

/**
 * Laravel Nightwatch's webhook delivery, as its documentation describes it
 * (https://nightwatch.laravel.com/docs/webhooks.md):
 *
 *   { event: "issue.opened", timestamp: "2026-02-18T12:00:00.000000Z",
 *     payload: { webhook_id, application_id, organization_id, issue: { … },
 *                environment?: { id, name }, actor?: { id, name, email, type } } }
 *
 * The four events are `issue.opened`, `issue.reopened` (with `environment`), `issue.ignored`
 * and `issue.resolved` (with `actor` when a person acted). The fields this adapter publishes are
 * required; everything else passes through, so a field Nightwatch adds later does not drop a
 * delivery.
 */

/** The `issue.<action>` events Nightwatch sends. */
export const ACTIONS = ["opened", "reopened", "ignored", "resolved"] as const;
export type NightwatchAction = (typeof ACTIONS)[number];

const issueSchema = z
  .object({
    /** The issue's UUID. */
    id: z.string().min(1),
    /** The number people say: issue #42. */
    ref: z.number().int().nonnegative(),
    type: z.string().nullish(),
    title: z.string().nullish(),
    status: z.string().nullish(),
    priority: z.string().nullish(),
    url: z.string().nullish(),
  })
  .passthrough();

const environmentSchema = z.object({ id: z.string().nullish(), name: z.string().nullish() });

const actorSchema = z.object({
  id: z.string().nullish(),
  name: z.string().nullish(),
  email: z.string().nullish(),
});

/** The `payload` of an `issue.*` delivery. */
export const issuePayloadSchema = z
  .object({
    webhook_id: z.string().nullish(),
    /** The application's UUID: with the ref, what finds the issue in Nightwatch. */
    application_id: z.string().min(1),
    organization_id: z.string().nullish(),
    issue: issueSchema,
    environment: environmentSchema.nullish(),
    actor: actorSchema.nullish(),
  })
  .passthrough();
export type NightwatchIssuePayload = z.infer<typeof issuePayloadSchema>;

/** The delivery's envelope: the event, when it was sent, and its payload. */
export const deliverySchema = z.object({
  event: z.string().min(1),
  timestamp: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});
export type NightwatchDelivery = z.infer<typeof deliverySchema>;

/**
 * The body of the `error` event this adapter publishes: one Nightwatch issue changed. The target
 * is `<application>.<ref>`.
 */
export const errorEventSchema = z.object({
  action: z.enum(ACTIONS),
  /** The application's UUID. */
  application: z.string(),
  /** The issue's number in the application. */
  ref: z.number().int(),
  /** The issue's UUID. */
  issue: z.string(),
  status: z.string().optional(),
  type: z.string().optional(),
  title: z.string().optional(),
  priority: z.string().optional(),
  url: z.string().optional(),
  environment: z.string().optional(),
  actor: z.string().optional(),
  /** When Nightwatch sent it (ISO 8601). */
  at: z.string(),
});
export type NightwatchErrorEvent = z.infer<typeof errorEventSchema>;

/** The events this adapter publishes. */
export const events = {
  error: errorEventSchema,
};
