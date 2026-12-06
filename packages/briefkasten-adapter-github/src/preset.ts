import { definePreset } from "briefkasten";
import { events } from "./github-schemas";

/**
 * GitHub's webhooks as a preset: the receiving side is declarative. A delivery is verified as
 * GitHub documents it (`X-Hub-Signature-256: sha256=<hex>`, HMAC-SHA256 of the raw body), named
 * `<X-GitHub-Event>[.<action>]` (`pull_request.opened`, `push`), checked against its event's
 * schema, and published once per `X-GitHub-Delivery`. An event outside the table is acknowledged
 * (200) and dropped, so GitHub does not retry it.
 *
 * What is code stays in `./github.ts`, through the preset's one door: the target (a check's pull
 * request or its commit), the repository allowlist, the actions and the webhook registration.
 */

const names = Object.keys(events);

export const githubPreset = definePreset({
  id: "github",
  name: "GitHub",
  category: "code",
  description:
    "Pushes, pull requests, issues, comments and CI runs from a repository or an organization.",
  verification:
    "GitHub signs each delivery with HMAC-SHA256 of the body (`X-Hub-Signature-256: sha256=…`), keyed with the source's secret.",
  docs: "https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries",
  setup: [
    "Repository or organization Settings → Webhooks → Add webhook, the hook URL as its Payload URL",
    "Content type application/json, and this source's secret as the Secret",
    "Or give the source auth and registerWebhooks: true, and it registers the webhooks itself",
  ],
  secret: { origin: "generated", format: "whsec", label: "Webhook secret" },
  inputs: {},
  spec: {
    verify: {
      scheme: "hmac",
      signature: {
        from: { header: "x-hub-signature-256" },
        format: { kind: "plain", prefix: "sha256=" },
      },
    },
    event: { template: "{header:x-github-event}[.{json:action}]" },
    dedupe: { id: "{header:x-github-delivery}" },
    filter: { only: names.flatMap((name) => [name, `${name}.*`]) },
    respond: { ignored: { status: 200, fields: { accepted: true } } },
  },
  events,
  checks: {
    payloads: Object.entries(events).flatMap(([name, schema]) => [
      { match: name, label: name, schema },
      { match: `${name}.*`, label: name, schema },
    ]),
  },
  fixtures: [],
});
