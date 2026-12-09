# briefkasten

[![npm](https://img.shields.io/npm/v/briefkasten?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/briefkasten)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The briefkasten SDK: receive verified, typed webhook events in a TypeScript app.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

briefkasten checks each provider's signature, turns the payload into a typed event, and runs your
handlers. This package does it in one of two ways:

- **Client** (`connect`): your app connects out to a briefkasten gateway (briefkasten cloud, or
  one you host) and receives its events over a WebSocket. Your server needs no public URL.
- **Embedded** (`briefkasten()`): briefkasten runs inside your app, and your app receives the
  webhooks itself.

```bash
npm install briefkasten @briefkasten/adapter-github
```

Node 22 or newer, a Cloudflare Worker, or any runtime with `fetch` and WebCrypto. Each provider's
adapter is a package of its own (`@briefkasten/adapter-github`, `-linear`, `-sentry`, `-posthog`,
`-nightwatch`, `-generic`), and `@briefkasten/presets` has the others (Stripe, Slack, GitLab,
Shopify, …).

## Client

```ts
import { connect } from "briefkasten";
import type { GithubEvents } from "@briefkasten/adapter-github";

const inbox = connect<{ github: GithubEvents }>({
  url: process.env.BRIEFKASTEN_GATEWAY ?? "", // the gateway's URL
  token: process.env.BRIEFKASTEN_TOKEN, // a subscriber token, bk_sub_…
  filters: ["github:pull_request.*"], // only these events travel
});

inbox.on("github:pull_request.opened", async (event) => {
  console.log(event.target, event.body.pull_request.title); // typed by the event's name
});
inbox.on("error", (error) => console.warn(error));
```

`connect()` opens a WebSocket at once (SSE when no WebSocket opens) and keeps it open. After a
drop it reconnects with backoff and resumes after the last event it handled (for a subscriber in
mode `one`, the gateway keeps the group's place instead; see below).

| Option      | What it does                                                                  |
| ----------- | ----------------------------------------------------------------------------- |
| `url`       | The gateway: `instance.hooksUrl` in `briefkasten whoami --json`               |
| `token`     | A subscriber token (`briefkasten token create`)                               |
| `filters`   | Patterns; the gateway sends only the events that match one                    |
| `project`   | Only this project's events                                                    |
| `since`     | Start after this event id, for example the last one you stored with `onEvent` |
| `onEvent`   | Runs after each handled event                                                 |
| `transport` | `websocket`, `sse`, or `auto` (the default: a WebSocket, else SSE)            |
| `onGap`     | Events after this id were missed: the gateway no longer had them              |
| `onHello`   | The gateway's hello (a subscriber in mode `one` or with receipts)             |
| `pingMs`    | How often a WebSocket says `ping` (30 000 by default)                         |

On a multi-tenant gateway the URL is the tenant's base, `https://gateway.example/t/acme`: every
stream is `<url>/api/v1/stream`. An `instance` that is not 1–64 of `A-Z a-z 0-9 . _ -` is refused
at once (`bad_request`).

A refused token, or a tenant that was suspended or deleted, ends the connection with a
`BriefkastenError` (`unauthorized`, `tenant_suspended`, `not_found`), which the `error` handlers
receive, and `inbox.closed` resolves with it (with nothing after `close()`), so a process can
exit on it: `const ended = await inbox.closed; if (ended) process.exit(1)`. `await inbox.close()` stops it: it takes no more events, lets the running handlers
finish (at most `drainMs`, 10 s by default), sends their receipts, then closes the connection.

## Delivery modes and receipts

By default every connection of a subscriber gets every event (mode `all`), and the stream is as
it always was. A subscriber's **delivery policy** (set with `briefkasten token create` or
`token update`, in the dashboard, or in the config file) can change that:

- **Mode `one`**: competing consumers. Each event goes to one of the subscriber's connected
  instances, picked `round-robin`, `least-busy`, `random`, or `sticky` by a key such as
  `{target}` (one instance per key, in order). Events that arrive while no instance is connected
  wait for the first one.
- **Receipts**: each event comes as a delivery with a lease. A handler that returns answers
  `done`, one that throws answers `failed`; a failure, a timeout or an instance that is gone for
  longer than 10 s costs an attempt, and the event is retried with the policy's backoff. After
  the last attempt it is a **dead letter**, which `briefkasten dead-letters replay` or `drop`
  takes care of.

```ts
const inbox = connect({
  url: process.env.BRIEFKASTEN_GATEWAY ?? "",
  token: process.env.BRIEFKASTEN_TOKEN,
  receipts: true, // needed for a subscriber with receipts
  instance: process.env.BRIEFKASTEN_INSTANCE, // stable across restarts: keeps its sticky keys
});

inbox.on("orders:order.created", async (event, context) => {
  if (!(await ready())) {
    context.nack({ retryIn: 30 }); // or throw: failed, retried by the policy
    return;
  }
  await fulfil(event.body);
}); // returning answers done
```

| Option        | What it does                                                              |
| ------------- | ------------------------------------------------------------------------- |
| `receipts`    | Answer each delivery; a subscriber with receipts refuses a client without |
| `instance`    | This instance's id (default: the gateway names one per connection)        |
| `prefetch`    | A lower number of events in flight for this instance                      |
| `concurrency` | How many events run at once (default: the prefetch, else 10)              |
| `maxRunMs`    | A handler that runs longer is failed (default 10 × the timeout)           |
| `redactError` | Scrubs an error before its receipt carries it                             |

Receipts travel in batches (one message a second, or per 50 outcomes) and a lease is extended only
for a job that runs longer than half its timeout: 10 events a second cost about one message a
second. Delivery with receipts is at least once, so make a handler that must not run twice
idempotent:

```ts
import { idempotent, redisIdempotency } from "briefkasten";

inbox.on("orders:order.created", (event) =>
  idempotent(event.id, redisIdempotency(redis), () => chargeCustomer(event.body)),
);
```

`memoryIdempotency()` (one process) and `sqlIdempotency(query)` work the same. A second run while
the first holds the key throws `AlreadyRunning`, which retries after the lock's time.

## Embedded

```ts
import { briefkasten } from "briefkasten";
import { github } from "@briefkasten/adapter-github";

export const hooks = briefkasten({
  sources: { github: github({ secrets: [process.env.GITHUB_WEBHOOK_SECRET ?? ""] }) },
});

hooks.on("github:pull_request.opened", async (event, context) => {
  context.log(`#${event.body.pull_request.number} opened in ${event.body.repository.full_name}`);
});
```

A source's name is the last part of its URL: the source `github` takes the deliveries posted to
`/webhooks/github`. Mount the app:

```ts
// Hono, Next.js (app/webhooks/[...source]/route.ts), a Cloudflare Worker: a fetch handler
import { Hono } from "hono";

const app = new Hono();
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));
```

```ts
// Express or node:http: before express.json(), since signatures are checked on the raw body
import express from "express";

const server = express();
server.use("/webhooks", hooks.node);
server.use(express.json());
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

## Patterns

`on()` and `filters` take a glob over `source:event`, or over the full address
`project:adapter:source:target:event`. `*` matches within one part, `**` across parts:
`github:push`, `github:pull_request.*`, `*:issue.created`, `acme-shop:github:*:acme/shop:**`. A
pattern of exactly two parts is `source:event`. The same patterns work in a gateway's stream, a
subscriber token's filters and the CLI's `--filter` (`addressPattern` says what one means,
`matchesFilters` matches). With a known source, `event.body` is typed by the event's name.

## Sending webhooks

Each adapter has typed builders for its provider's deliveries, made from its samples with the
fields you give, and signed the way the provider signs them. `send` posts one: a real delivery
that goes through the receiver's verification.

```ts
import { send, withValues } from "briefkasten";
import { github } from "@briefkasten/adapter-github";

await send({
  url: "https://hooks.example.com/hooks/acme-shop/github", // the source's hook URL
  secret: process.env.GITHUB_WEBHOOK_SECRET ?? "", // the source's secret
  delivery: github.events.pullRequest.opened({ repo: "acme/shop", number: 42, title: "Fix login" }),
});

// Any value of the payload, by its path:
const draft = withValues(github.events.pullRequest.opened(), { "pull_request.draft": true });
```

## Standard Webhooks

briefkasten speaks [Standard Webhooks](https://www.standardwebhooks.com) in and out: one
implementation (`briefkasten/spec`, on WebCrypto), checked against the spec's test vectors.

- **In:** the `standard-webhooks` preset (in `@briefkasten/presets`) verifies any sender that signs
  that way (Svix and the providers it sends for, OpenAI, Render, PostHog, your own services):
  `webhook-*` or `svix-*` headers, `v1` (HMAC-SHA256 with a `whsec_` secret, several during a
  rotation) or `v2a` (Ed25519 with the sender's `whpk_` public key and endpoint id), a timestamp
  within five minutes, and each `webhook-id` published once. A `webhook-challenge` (the spec's
  endpoint verification) is answered. A custom source uses it with
  `overrides: { verify: { scheme: "standard-webhooks" } }`.
- **Out:** what briefkasten posts to your app is signed the same way, and `verifyWebhook` checks
  it, with the raw body exactly as it came:

```ts
import { verifyWebhook } from "briefkasten";

const body = await request.text();
const verified = await verifyWebhook(request.headers, body, {
  secrets: [process.env.BRIEFKASTEN_ENDPOINT_SECRET ?? ""], // whsec_…, several while rotating
});
if (!verified.ok) return new Response(verified.error, { status: 401 }); // too_old, no_match, …
```

`signWebhook`, `challengeResponse`, `newWebhookSecret` and `newWebhookKeyPair` (`whsk_`/`whpk_`)
are there too. The Go, Python and Rust SDKs have the same `verify`.

## Adapters and the spec

Every built-in adapter is a **preset**: data for one declarative engine (`briefkasten/spec`, on
WebCrypto, so it runs in a Worker, on Node and in a browser). A spec says how a delivery is
verified (a token, Basic auth, an HMAC of the body or of a signed-payload template with a
timestamp, Standard Webhooks, Ed25519, ECDSA or a JWT), which event, target and de-duplication id it becomes, how a
handshake is answered, and what is published. The generic adapter is the spec itself; a custom
source passes its own as `overrides`. The main README lists
[every adapter](https://github.com/mateffy/briefkasten#adapters) and the
[spec's keys](https://github.com/mateffy/briefkasten#the-generic-adapter).

A source has a list of secrets, newest first: rotating one keeps the old one verifying for a grace
period, so no delivery is lost while the provider switches.

## Errors

Everything throws a `BriefkastenError` with a `code` (`unauthorized`, `not_found`,
`rate_limited`, …) and the HTTP `status`. The catalog is at
<https://briefkasten.fabrik.computer/docs/errors>.

## License

MIT
