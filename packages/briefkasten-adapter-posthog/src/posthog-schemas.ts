import { z } from "zod";

/**
 * What a PostHog error tracking alert posts to briefkasten.
 *
 * PostHog has no fixed webhook payload for error tracking: an alert ("Issue created",
 * "Issue reopened", …) is an HTTP Webhook destination (`template-webhook`, a Hog function) that
 * runs on one of error tracking's internal events (`$error_tracking_issue_created`,
 * `$error_tracking_issue_reopened`, `$error_tracking_issue_resolved`, …) and posts the JSON body
 * its **JSON Body** input templates. So the body is the one `docs/posthog.md` tells to paste:
 *
 *   { "event": "{event.event}", "issue": "{event.distinct_id}", "project": "{project.id}",
 *     "title": "{event.properties.name}", "status": "{event.properties.status}",
 *     "fingerprint": "{event.properties.fingerprint}" }
 *
 * On these events `event.distinct_id` is the issue's id (PostHog's own alert templates key on it),
 * and `project.id` is the project's numeric id. `title`, `status` and `fingerprint` are hints
 * for people reading the event; `status` is missing on `_spiking`. Anything else passes through.
 */

/** The prefix of error tracking's internal issue events. */
export const EVENT_PREFIX = "$error_tracking_issue_";

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PROJECT = /^[0-9]+$/;

/** An optional text a template may render empty: empty is absent. */
const hint = z
  .string()
  .nullish()
  .transform((value) => (value === "" || value === null ? undefined : value));

export const alertBodySchema = z
  .object({
    /** The internal event: `$error_tracking_issue_created`, `…_reopened`, `…_resolved`, … */
    event: z.string().min(1),
    /** The issue's id (`event.distinct_id`). */
    issue: z.string().regex(UUID),
    /** The project's id (`project.id`): a number, or its digits as text. */
    project: z
      .union([z.number().int().nonnegative(), z.string().regex(PROJECT)])
      .transform((value) => String(value)),
    title: hint,
    status: hint,
    fingerprint: hint,
  })
  .passthrough();
export type PostHogAlertBody = z.infer<typeof alertBodySchema>;

/** The body of the `error` event this adapter publishes; the target is `<project>.<issue>`. */
export const errorEventSchema = z.object({
  /** The event's last part: `created`, `reopened`, `resolved`, `suppressed`, `spiking`, … */
  action: z.string(),
  project: z.string(),
  issue: z.string(),
  title: z.string().optional(),
  status: z.string().optional(),
  fingerprint: z.string().optional(),
  /** The delivery's `webhook-id`: the same across PostHog's retries of one delivery. */
  delivery: z.string(),
  /** When PostHog signed it (ISO 8601). */
  at: z.string(),
});
export type PostHogErrorEvent = z.infer<typeof errorEventSchema>;

/** The events this adapter publishes. */
export const events = {
  error: errorEventSchema,
};
