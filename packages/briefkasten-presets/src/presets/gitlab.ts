import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * GitLab (https://docs.gitlab.com/user/project/integrations/webhooks/): the webhook's secret
 * token, sent as plain text in `X-Gitlab-Token`; we make it, the user pastes it into GitLab. An
 * event is the payload's `object_kind` and, where it has one, its action (`merge_request.open`);
 * `X-Gitlab-Event-UUID` names the delivery.
 */
export const gitlab = presetAdapter(
  definePreset({
    id: "gitlab",
    name: "GitLab",
    category: "code",
    description: "Pushes, merge requests, issues and pipelines from a GitLab project or group.",
    verification: "GitLab sends the source's secret token as it is, in `X-Gitlab-Token`.",
    docs: "https://docs.gitlab.com/user/project/integrations/webhooks/",
    setup: [
      "Project or group Settings → Webhooks → Add new webhook, the hook URL as its URL",
      "Paste this source's secret as the Secret token, and choose the triggers",
    ],
    secret: { origin: "generated", format: "token", label: "Secret token" },
    inputs: {},
    spec: {
      verify: { scheme: "token", in: [{ from: { header: "x-gitlab-token" } }] },
      event: { template: "{json:object_kind}[.{json:object_attributes.action}]" },
      target: {
        template: "{json:project.path_with_namespace}",
        byEvent: {
          "merge_request*": "{json:project.path_with_namespace}:mr:{json:object_attributes.iid}",
          "issue*": "{json:project.path_with_namespace}:issue:{json:object_attributes.iid}",
          push: "{json:project.path_with_namespace}:{json:ref}",
          tag_push: "{json:project.path_with_namespace}:{json:ref}",
        },
      },
      dedupe: { id: "{header:x-gitlab-event-uuid}" },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "push",
      "tag_push",
      "merge_request",
      "issue",
      "note",
      "pipeline",
      "build",
      "deployment",
      "release",
    ]),
    targetDescription: "a project, or one of its merge requests: acme/shop:mr:42",
    fixtures: [
      {
        event: "merge_request.open",
        title: "A merge request was opened",
        headers: { "x-gitlab-event": "Merge Request Hook", "x-gitlab-event-uuid": "evt-mr-1" },
        payload: {
          object_kind: "merge_request",
          event_type: "merge_request",
          user: { username: "ada" },
          project: { id: 15, path_with_namespace: "acme/shop" },
          object_attributes: {
            iid: 42,
            title: "Fix the letterbox",
            action: "open",
            state: "opened",
          },
        },
        expect: { event: "merge_request.open", target: "acme/shop:mr:42", dedupe: "evt-mr-1" },
      },
      {
        event: "push",
        title: "Commits were pushed",
        headers: { "x-gitlab-event": "Push Hook", "x-gitlab-event-uuid": "evt-push-1" },
        payload: {
          object_kind: "push",
          ref: "refs/heads/main",
          project: { id: 15, path_with_namespace: "acme/shop" },
          commits: [],
        },
        expect: { event: "push", target: "acme/shop:refs/heads/main", dedupe: "evt-push-1" },
      },
    ],
  }),
);
