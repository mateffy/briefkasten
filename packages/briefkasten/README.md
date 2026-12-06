# briefkasten

Webhooks for TypeScript apps. briefkasten checks each provider's signature, turns the payload
into a typed event and runs your handlers. Use it in one of two ways:

- **Embedded**: briefkasten runs inside your app, and your app receives the webhooks itself.
- **Client**: your app connects out to a briefkasten gateway (briefkasten cloud, or one you host)
  and receives its events over a WebSocket. Your server needs no public URL.

```bash
npm install briefkasten @briefkasten/adapter-github
```

The adapters are `@briefkasten/adapter-github`, `@briefkasten/adapter-linear`,
`@briefkasten/adapter-nightwatch`, `@briefkasten/adapter-posthog`, `@briefkasten/adapter-sentry`
and `@briefkasten/adapter-generic`. The CLI is `@briefkasten/cli`, the gateway to host yourself
`@briefkasten/server` (Node) and `@briefkasten/cloudflare` (Workers). Node 22 or newer.

Docs: <https://briefkasten.fabrik.computer/docs>

## Embedded

```ts
import { briefkasten } from "briefkasten";
import { github } from "@briefkasten/adapter-github";

export const hooks = briefkasten({
  sources: { github: github({ secrets: [process.env.GITHUB_WEBHOOK_SECRET ?? ""] }) },
});

hooks.on("github:pull_request.opened", async (event, context) => {
  // event.body is GitHub's pull request payload, typed
  context.log(`#${event.body.pull_request.number} opened in ${event.body.repository.full_name}`);
});
```

A source's name is the last part of its URL: the source `github` takes the deliveries posted to
`/webhooks/github`. Mount the app:

```ts
// Hono, Next.js (app/webhooks/[...source]/route.ts), a Cloudflare Worker: a fetch handler
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));

// Express or node:http: before express.json(), since signatures are checked on the raw body
app.use("/webhooks", hooks.node);
app.use(express.json());
```

| Case                       | Answer                        |
| -------------------------- | ----------------------------- |
| Signature checks out       | `202`, then your handlers run |
| Signature missing or wrong | `401`, and no handler runs    |
| Unknown source in the path | `404`                         |
| Body too large             | `413`                         |

Handlers run after the answer, one event after another. A handler that throws runs again with
backoff (`retry: { attempts, backoffMs }`, default 5 attempts from 1 s). Events are kept for
`hooks.replay(id)` (in memory by default, or in the `store` you give).

## Client

```ts
import { connect } from "briefkasten";
import type { GithubEvents } from "@briefkasten/adapter-github";

const inbox = connect<{ github: GithubEvents }>({
  url: "https://briefkasten.example",
  token: process.env.BRIEFKASTEN_TOKEN ?? "", // a subscriber token, bk_sub_…
});

inbox.on("github:pull_request.opened", async (event) => {
  await review(event.body.pull_request);
});
inbox.on("error", (error) => console.warn(error));
```

`connect()` opens a WebSocket at once (SSE when no WebSocket opens) and keeps it open. After any
drop it reconnects with backoff and resumes after the last event it handled. Options: `filters`
(only these patterns travel over the wire), `project`, `since` (start after this event id), and
`onEvent` (after each handled event, e.g. to store its id for the next start). A refused token,
or a tenant that was suspended or deleted, ends the connection with a `BriefkastenError`
(`unauthorized`, `tenant_suspended`, `not_found`), said to the `error` handlers.

## Patterns

`on()` and `filters` take a glob over `source:event`, or over the full address
`project:adapter:source:target:event`. `*` matches within one part, `**` across parts:
`github:push`, `github:pull_request.*`, `*:issue.created`, `acme-shop:github:*:acme/shop:**`.
A pattern of exactly two parts is `source:event`. The same patterns work everywhere: in
`createBriefkastenClient`'s `listen`, a gateway's stream, a subscriber token's filters and the
CLI's `--filter` (`addressPattern` says what one means, `matchesFilters` matches).
With a known source, `event.body` is typed by the event's name.

## Sending webhooks

Each adapter has typed builders for its provider's deliveries, made from its samples with the
fields you give, and signs them the way the provider does. `send` posts one, a real delivery that
goes through the receiver's verification:

```ts
import { send, withValues } from "briefkasten";
import { github } from "@briefkasten/adapter-github";

await send({
  url: hookUrl, // the source's hook URL
  secret, // the source's secret
  delivery: github.events.pullRequest.opened({ repo: "acme/shop", number: 42, title: "Fix login" }),
});

// Any value of the payload, by its path:
const draft = withValues(github.events.pullRequest.opened(), { "pull_request.draft": true });
```

From the command line, `briefkasten send <source>` does the same: `--event pull_request.opened`,
`--set pull_request.title="Fix login"`, `--json <payload>`, and for simulated traffic
`--every 5s`, `--count N` and `--random` (random events with random repositories, numbers, titles
and authors). It needs the source's secret: a local config has it, a remote target never shows
it again (`--secret`).

**`send` or `source test`?** `send` posts from where you are to the hook URL, signed with the
secret, like the provider: it tests the whole way in, verification included. `briefkasten source
test` asks the gateway to run a sample through the source itself, with no secret: what the
dashboard and the MCP tools use, and the quick check that routes and subscribers see an event.

## Adapters, presets and the spec

Every built-in adapter is a **preset**: data on one declarative engine (`briefkasten/spec`, on
WebCrypto, so it runs in a Worker, on Node and in a browser). A spec says how a delivery is
verified (a token, Basic auth, an HMAC of the body or of a signed-payload template with a
timestamp, Ed25519, ECDSA or a JWT), which event, target and de-duplication id it becomes (from
headers, JSON paths, form fields or templates), how a handshake is answered, and what is
published. `@briefkasten/presets` lists them all (Stripe, Slack, GitLab, Shopify, Discord, …);
the generic adapter is the spec itself, and a custom source passes its own as `overrides`.

```ts
import { signerOf } from "briefkasten";
import { stripe } from "@briefkasten/presets";

// The inverse of a shared-secret scheme: the headers and body Stripe would post.
const signed = await signerOf(stripe.preset.spec)(
  { type: "invoice.paid", id: "evt_1", data: { object: { customer: "cus_Acme" } } },
  { secret: "whsec_…", now: Date.now(), id: "evt_1" },
);
```

A source has a list of secrets, newest first: rotating one (`source rotate --grace 1h`) keeps the
old one verifying for the grace window, so no delivery is lost while the provider switches.

## Errors

Everything throws a `BriefkastenError` with a `code` (`unauthorized`, `not_found`,
`rate_limited`, …) and the HTTP `status`.

## License

MIT
