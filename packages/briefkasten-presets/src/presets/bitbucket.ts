import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Bitbucket Cloud (https://support.atlassian.com/bitbucket-cloud/docs/manage-webhooks/): with a
 * secret set, `X-Hub-Signature: sha256=<hex>`, HMAC-SHA256 of the raw body. The event is
 * `X-Event-Key` (`repo:push`, `pullrequest:created`), the delivery `X-Request-UUID`.
 */
export const bitbucket = presetAdapter(
  definePreset({
    id: "bitbucket",
    name: "Bitbucket Cloud",
    category: "code",
    description: "Pushes and pull requests from a Bitbucket Cloud repository.",
    verification:
      "Bitbucket signs each delivery with HMAC-SHA256 of the body (`X-Hub-Signature: sha256=…`), keyed with the source's secret.",
    docs: "https://support.atlassian.com/bitbucket-cloud/docs/manage-webhooks/",
    setup: [
      "Repository settings → Webhooks → Add webhook, the hook URL as its URL",
      "Paste this source's secret as the Secret, and choose the triggers",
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
      event: { template: "{header:x-event-key}" },
      target: { template: "{json:repository.full_name}[:pr:{json:pullrequest.id}]" },
      dedupe: { id: "{header:x-request-uuid}" },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "repo:push",
      "pullrequest:created",
      "pullrequest:updated",
      "pullrequest:fulfilled",
      "pullrequest:rejected",
      "pullrequest:comment_created",
    ]),
    targetDescription: "a repository, or one of its pull requests: acme/shop:pr:7",
    fixtures: [
      {
        event: "pullrequest:created",
        title: "A pull request was opened",
        headers: { "x-event-key": "pullrequest:created", "x-request-uuid": "req-1" },
        payload: {
          repository: { full_name: "acme/shop", name: "shop" },
          pullrequest: { id: 7, title: "Fix the letterbox", state: "OPEN" },
          actor: { display_name: "Ada Example" },
        },
        expect: { event: "pullrequest:created", target: "acme/shop:pr:7", dedupe: "req-1" },
      },
      {
        event: "repo:push",
        title: "Commits were pushed",
        headers: { "x-event-key": "repo:push", "x-request-uuid": "req-2" },
        payload: { repository: { full_name: "acme/shop" }, push: { changes: [] } },
        expect: { event: "repo:push", target: "acme/shop", dedupe: "req-2" },
      },
    ],
  }),
);
