import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Jira Cloud (https://developer.atlassian.com/cloud/jira/platform/webhooks/): with a secret set,
 * `X-Hub-Signature: sha256=<hex>`, HMAC-SHA256 of the body. The event is `webhookEvent`
 * (`jira:issue_updated`), the target the issue's key; `X-Atlassian-Webhook-Identifier` is the
 * same across retries. Connect apps sign with a JWT instead, and are not this preset.
 */
export const jira = presetAdapter(
  definePreset({
    id: "jira",
    name: "Jira Cloud",
    category: "project",
    description: "Issue and comment changes from Jira Cloud.",
    verification:
      "Jira signs each delivery with HMAC-SHA256 of the body (`X-Hub-Signature: sha256=…`), keyed with the source's secret.",
    docs: "https://developer.atlassian.com/cloud/jira/platform/webhooks/",
    setup: [
      "Jira settings → System → WebHooks → Create a WebHook, the hook URL as its URL",
      "Paste this source's secret as the Secret, and choose the events",
    ],
    secret: { origin: "generated", format: "token", label: "Secret" },
    inputs: {},
    spec: {
      verify: {
        scheme: "hmac",
        signature: {
          from: { header: "x-hub-signature" },
          format: { kind: "plain", prefix: "sha256=" },
        },
      },
      event: { template: "{json:webhookEvent}" },
      target: { template: "{json:issue.key|project.key}" },
      dedupe: { id: "{header:x-atlassian-webhook-identifier}" },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "jira:issue_created",
      "jira:issue_updated",
      "jira:issue_deleted",
      "comment_created",
      "comment_updated",
    ]),
    targetDescription: "a Jira issue key, e.g. ACME-12",
    fixtures: [
      {
        event: "jira:issue_updated",
        title: "An issue was updated",
        headers: { "x-atlassian-webhook-identifier": "wh-1" },
        payload: {
          timestamp: 1_796_558_400_000,
          webhookEvent: "jira:issue_updated",
          issue_event_type_name: "issue_generic",
          user: { displayName: "Ada Example" },
          issue: { id: "10002", key: "ACME-12", fields: { summary: "Fix the letterbox" } },
        },
        expect: { event: "jira:issue_updated", target: "ACME-12", dedupe: "wh-1" },
      },
    ],
  }),
);
