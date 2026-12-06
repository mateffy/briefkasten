import {
  builtSample,
  type AdapterSample,
  type DeliveryBuilder,
  type DeliveryFields,
  type WebhookDelivery,
} from "briefkasten";
import { signatureOf } from "./signature";
import type { SentryResource } from "./sentry-schemas";

/**
 * Sentry's integration webhooks, typed: a builder per event makes the payload Sentry's resource
 * pages show (invented ids and names) with the fields a caller gives (`number` the issue's id,
 * `title`, `repo` the project's slug, `author` the person who acted), signed the way Sentry signs
 * (`Sentry-Hook-Signature`, HMAC-SHA256 of the raw body with the client secret, lowercase hex),
 * with `Sentry-Hook-Resource`, `Sentry-Hook-Timestamp` (seconds) and `Request-ID`, so it passes
 * the adapter's verification.
 */

const MS_PER_SECOND = 1000;
const NOW = "2026-12-03T12:00:00.000000Z";
const ORG = "acme";
const INSTALLATION = { uuid: "7a9c1e3b-5d7f-4b1d-8f3a-5c7e9b1d3f5a" };
const SENTRY_ACTOR = { type: "application", id: "sentry", name: "Sentry" };
const ISSUE = {
  id: 5813940217,
  shortId: "ACME-SHOP-3F",
  title: "TypeError: Cannot read properties of undefined (reading 'stamp')",
  culprit: "sort-office/route.ts in sortLetters",
  project: { id: "4508123", name: "acme-shop", slug: "acme-shop", platform: "javascript" },
};
const EVENT_ID = "c3e5a7c9e1b34d5f8a1c3e5a7c9e1b3d";

/** Signs a payload as Sentry does, with the resource it is about. */
function signer(resource: SentryResource): WebhookDelivery["sign"] {
  return (payload, context) => {
    const body = JSON.stringify(payload);
    return {
      headers: {
        "content-type": "application/json",
        "request-id": context.id,
        "sentry-hook-resource": resource,
        "sentry-hook-timestamp": String(Math.floor(context.now / MS_PER_SECOND)),
        "sentry-hook-signature": signatureOf(context.secret, new TextEncoder().encode(body)),
      },
      body,
    };
  };
}

/** The person who acted, or Sentry when nobody did. */
function actor(fields: DeliveryFields): Record<string, unknown> {
  return fields.author === undefined
    ? SENTRY_ACTOR
    : { type: "user", id: "2817364", name: fields.author };
}

function issueId(fields: DeliveryFields): string {
  return String(fields.number ?? ISSUE.id);
}

function slug(fields: DeliveryFields): string {
  return fields.repo ?? ISSUE.project.slug;
}

/** `data.issue` as Sentry's issue webhook shows it. */
function issueData(
  fields: DeliveryFields,
  status: Record<string, unknown>,
): Record<string, unknown> {
  const id = issueId(fields);
  const project = slug(fields);
  return {
    url: `https://sentry.io/api/0/organizations/${ORG}/issues/${id}/`,
    web_url: `https://${ORG}.sentry.io/issues/${id}/`,
    project_url: `https://${ORG}.sentry.io/issues/?project=${ISSUE.project.id}`,
    id,
    shortId: ISSUE.shortId,
    title: fields.title ?? ISSUE.title,
    culprit: ISSUE.culprit,
    permalink: `https://${ORG}.sentry.io/issues/${id}/`,
    level: "error",
    statusDetails: {},
    platform: "javascript",
    project: { ...ISSUE.project, name: project, slug: project },
    type: "error",
    metadata: { type: "TypeError", value: "Cannot read properties of undefined (reading 'stamp')" },
    issueType: "error",
    issueCategory: "error",
    priority: "high",
    count: "1",
    userCount: 1,
    firstSeen: NOW,
    lastSeen: NOW,
    assignedTo: null,
    ...status,
  };
}

function issue(
  action: string,
  status: (fields: DeliveryFields) => Record<string, unknown>,
): DeliveryBuilder {
  return (fields = {}) => ({
    adapter: "sentry",
    event: `issue.${action}`,
    payload: {
      action,
      installation: INSTALLATION,
      data: { issue: issueData(fields, status(fields)) },
      actor: actor(fields),
    },
    sign: signer("issue"),
  });
}

/** An event of an issue, as `data.error` and `data.event` show it. */
function eventData(fields: DeliveryFields): Record<string, unknown> {
  const id = issueId(fields);
  return {
    event_id: EVENT_ID,
    issue_id: id,
    project: Number(ISSUE.project.id),
    title: fields.title ?? ISSUE.title,
    culprit: ISSUE.culprit,
    level: "error",
    platform: "javascript",
    datetime: NOW,
    environment: "production",
    release: `${slug(fields)}@1.4.0`,
    url: `https://sentry.io/api/0/projects/${ORG}/${slug(fields)}/events/${EVENT_ID}/`,
    web_url: `https://${ORG}.sentry.io/issues/${id}/events/${EVENT_ID}/`,
    issue_url: `https://sentry.io/api/0/issues/${id}/`,
  };
}

const errorCreated: DeliveryBuilder = (fields = {}) => ({
  adapter: "sentry",
  event: "error.created",
  payload: {
    action: "created",
    installation: INSTALLATION,
    data: { error: eventData(fields) },
    actor: SENTRY_ACTOR,
  },
  sign: signer("error"),
});

const RULE = "More than 10 errors in 5 minutes";

const eventAlertTriggered: DeliveryBuilder = (fields = {}) => ({
  adapter: "sentry",
  event: "event_alert.triggered",
  payload: {
    action: "triggered",
    installation: INSTALLATION,
    data: { event: eventData(fields), triggered_rule: RULE },
    actor: SENTRY_ACTOR,
  },
  sign: signer("event_alert"),
});

const METRIC_RULE = { id: "7", name: "Checkout errors", aggregate: "count()", dataset: "events" };

function metricAlert(action: string, title: string, closed: boolean): DeliveryBuilder {
  return (fields = {}) => {
    const name = fields.title ?? METRIC_RULE.name;
    return {
      adapter: "sentry",
      event: `metric_alert.${action}`,
      payload: {
        action,
        installation: INSTALLATION,
        data: {
          description_text: "1000 events in the last 10 minutes\nFilter: level:error",
          description_title: `${title}: ${name}`,
          metric_alert: {
            alert_rule: {
              ...METRIC_RULE,
              name,
              query: "level:error",
              time_window: 10,
              projects: [slug(fields)],
              triggers: [],
            },
            date_closed: closed ? NOW : null,
            date_created: NOW,
            date_detected: NOW,
            date_started: NOW,
            id: String(fields.number ?? 4),
            identifier: String(fields.number ?? 4),
            projects: [slug(fields)],
            status: closed ? 2 : 1,
            title: name,
          },
          web_url: `https://${ORG}.sentry.io/alerts/rules/details/${METRIC_RULE.id}/`,
        },
        actor: SENTRY_ACTOR,
      },
      sign: signer("metric_alert"),
    };
  };
}

/** Sentry's typed event builders: `sentry.events.issue.created({ title })`. */
export const deliveries = {
  issue: {
    created: issue("created", () => ({ status: "unresolved", substatus: "new" })),
    resolved: issue("resolved", () => ({
      status: "resolved",
      substatus: null,
      statusDetails: { inNextRelease: true },
    })),
    assigned: issue("assigned", (fields) => ({
      status: "unresolved",
      substatus: "ongoing",
      assignedTo: {
        type: "user",
        id: "2817364",
        name: fields.author ?? "Ada Example",
        email: "ada@example.com",
      },
    })),
  },
  error: { created: errorCreated },
  eventAlert: { triggered: eventAlertTriggered },
  metricAlert: {
    critical: metricAlert("critical", "Critical", false),
    warning: metricAlert("warning", "Warning", false),
    resolved: metricAlert("resolved", "Resolved", true),
  },
} as const;

export const samples: readonly AdapterSample[] = [
  builtSample("issue.created", "A new issue was created", deliveries.issue.created),
  builtSample("issue.resolved", "Somebody resolved an issue", deliveries.issue.resolved),
  builtSample("issue.assigned", "An issue was assigned to somebody", deliveries.issue.assigned),
  builtSample("error.created", "An error event was received", deliveries.error.created),
  builtSample(
    "event_alert.triggered",
    "An issue alert rule fired",
    deliveries.eventAlert.triggered,
  ),
  builtSample(
    "metric_alert.critical",
    "A metric alert went critical",
    deliveries.metricAlert.critical,
  ),
  builtSample("metric_alert.resolved", "A metric alert resolved", deliveries.metricAlert.resolved),
];
