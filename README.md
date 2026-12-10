<p align="center">
  <a href="https://briefkasten.fabrik.computer"><img src=".github/assets/banner.png" alt="briefkasten: receive webhooks on servers the internet can't reach" width="100%"></a>
</p>

<h3 align="center">
  <a href="https://briefkasten.fabrik.computer">Website</a>
  &nbsp;·&nbsp;
  <a href="https://briefkasten.fabrik.computer/docs/getting-started">Getting started</a>
  &nbsp;·&nbsp;
  <a href="https://briefkasten.fabrik.computer/docs">Documentation</a>
  &nbsp;·&nbsp;
  <a href="https://briefkasten.fabrik.computer/agent-skill">Agent skill</a>
  &nbsp;·&nbsp;
  <a href="#self-hosting">Self-hosting</a>
</h3>

<p align="center">
  <a href="https://www.npmjs.com/package/briefkasten"><img src="https://img.shields.io/npm/v/briefkasten?style=for-the-badge&labelColor=000000&color=ffcc00&label=npm" alt="Version on npm"></a>
  <a href="https://github.com/mateffy/briefkasten/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/mateffy/briefkasten/ci.yml?branch=main&style=for-the-badge&label=ci&labelColor=000000" alt="CI status"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-22%2B-5aa9ff?style=for-the-badge&labelColor=000000" alt="Node 22 or newer"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-8ff0a4?style=for-the-badge&labelColor=000000" alt="License: MIT"></a>
</p>

---

**A webhook gateway: it receives webhooks at a public URL, verifies them, and delivers them to servers and agents that connect out to it.**

A provider such as GitHub, Stripe or Linear sends webhooks to briefkasten's hook URL. briefkasten checks each signature with the provider's scheme, turns the delivery into a typed event, and keeps it. Your server, your laptop or your coding agent opens a WebSocket (or SSE) connection **out** to briefkasten and receives the events over it. It needs no public address, no open port and no tunnel.

```ts
import { connect } from "briefkasten";
import type { GithubEvents } from "@briefkasten/adapter-github";

const inbox = connect<{ github: GithubEvents }>({
  url: "https://briefkasten-inbox.fabrik.computer", // the gateway: briefkasten cloud, or your own
  token: process.env.BRIEFKASTEN_TOKEN, // a subscriber token, bk_sub_…
});

inbox.on("github:pull_request.closed", async (event) => {
  if (event.body.pull_request.merged) console.log(`merged #${event.body.pull_request.number}`);
});
```

Use the hosted service, [briefkasten cloud](https://briefkasten.fabrik.computer), run the gateway yourself on Node or Cloudflare Workers, or mount briefkasten in your own app. The gateway, the SDK, the CLI and the adapters are all in this repository.

> Status: 0.x. The packages work and briefkasten cloud runs them, but the API can still change between minor versions.

---

## Contents

1. [Why briefkasten](#why-briefkasten)
2. [How it works](#how-it-works)
3. [Three ways to use it](#three-ways-to-use-it)
4. [Quick start](#quick-start)
5. [Agents](#agents)
6. [Adapters](#adapters)
7. [Concepts](#concepts)
8. [Packages](#packages)
9. [Self-hosting](#self-hosting)
10. [Security](#security)
11. [Development and contributing](#development-and-contributing)
12. [License](#license)

---

## Why briefkasten

A webhook is an HTTP request from the provider to you. It can only arrive where the provider can open a connection:

- a server in a private network, behind a firewall or on a tailnet, can't take it;
- a laptop behind NAT, where a coding agent waits for a pull request to be merged, can't take it;
- a server that is down or restarting misses the deliveries of that time, and most providers retry only a few times.

The usual answers are a tunnel, a public endpoint with its own signature checks, or polling the provider's API.

briefkasten turns the direction around. It is the one public endpoint. It takes the webhook, checks its signature at the edge, and stores the event. Your side connects **out** to briefkasten, so the connection goes through any firewall or NAT that allows outbound HTTPS. When the connection drops, the events wait, and the client receives them in order when it reconnects.

<p align="center">
  <img src=".github/assets/hero.gif" alt="A webhook bounces off a private network. briefkasten takes it, the server connects out, and the webhook arrives through that connection. Then an agent on a laptop waits for a merged pull request the same way." width="100%">
</p>

What briefkasten does with each delivery:

| Step    | What happens                                                                                                                                                                                                                       |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verify  | The source's adapter checks the provider's signature (HMAC, a shared token, Ed25519, ECDSA, a JWT or Standard Webhooks), against every live secret of the source. A delivery that fails is refused with `401` and never delivered. |
| Parse   | The adapter names the event (`pull_request.opened`), the target it is about (`acme/shop:pull:42`), and the provider's delivery id, which de-duplicates repeats.                                                                    |
| Store   | The event is kept for the retention period (three days by default), with an id that sorts by time.                                                                                                                                 |
| Deliver | Every connected subscriber whose token, filters and the project's routes allow the event receives it, at least once and in order.                                                                                                  |

---

## How it works

```
  providers                          briefkasten (the gateway)                        your side
                                                                              (no public address needed)

  GitHub ───┐                     ┌──────────────────────────────┐
  Stripe ───┤   POST hook URL     │ 1. verify the signature      │      outbound WebSocket or SSE
  Linear ───┼───────────────────► │ 2. event, target, dedupe id  │ ◄──────────────────────────── server
  Sentry ───┤                     │ 3. store (retention: 3 days) │ ───── events, in order ─────► laptop agent
  your CI ──┘   ◄─ 202 or 401 ─── │ 4. route to subscribers      │ ◄──────────────────────────── CI job
                                  └──────────────────────────────┘
                                   https://…/hooks/<project>/<source>
```

1. You create a **source** for each sender. It has an adapter (`github`, `stripe`, …), a hook URL and a secret.
2. You give the provider the hook URL and the secret.
3. A **subscriber** (a server, a laptop, a CI job, an agent) connects to the gateway with a token and a filter, and receives every matching event, live.
4. A subscriber that was away reconnects with the id of the last event it saw (`since`) and gets everything after it first. A filter runs on the gateway, so only matching events travel.

The same flow works whether the gateway is briefkasten cloud, a Node process on your server, or a Cloudflare Worker.

---

## Three ways to use it

|                                | Hosted: briefkasten cloud           | Self-hosted gateway                              | Embedded in your app           |
| ------------------------------ | ----------------------------------- | ------------------------------------------------ | ------------------------------ |
| Where the hook URL is          | `briefkasten-inbox.fabrik.computer` | your domain                                      | your app's own URL             |
| Your server needs a public URL | no                                  | only the gateway does                            | yes                            |
| Events kept for replay         | 3 days                              | as long as you configure                         | in memory, or a store you give |
| You run                        | nothing                             | `briefkasten server`, or a Worker                | your app                       |
| Packages                       | `briefkasten`, `@briefkasten/cli`   | `@briefkasten/server`, `@briefkasten/cloudflare` | `briefkasten` and the adapters |

### The hosted service

[briefkasten cloud](https://briefkasten.fabrik.computer) runs the gateway for you: sign in with your email, create sources, and connect. The free plan has 100,000 events a month, 20 sources and 10 subscribers.

```bash
npm install -g @briefkasten/cli
briefkasten login you@example.com
briefkasten source add github --project acme-shop
briefkasten listen --project acme-shop
```

### Self-hosting the gateway

The gateway is the same code that briefkasten cloud runs. On Node, it runs from one config file:

```bash
briefkasten init --mode personal --public-url https://hooks.example.com
briefkasten server --port 8080
```

On Cloudflare Workers, each tenant gets a Durable Object of its own:

```ts
// worker.ts
import { Directory, TenantObject, createWorker } from "@briefkasten/cloudflare";

export { Directory, TenantObject };
export default createWorker();
```

The details, with a Docker and a systemd setup, are in [Self-hosting](#self-hosting).

### Embedded in your app

When your app has a public URL anyway, mount briefkasten in it. It verifies the deliveries, answers the provider at once, and runs your handlers after the answer:

```ts
import { Hono } from "hono";
import { briefkasten } from "briefkasten";
import { github } from "@briefkasten/adapter-github";

const hooks = briefkasten({
  sources: { github: github({ secrets: [process.env.GITHUB_WEBHOOK_SECRET ?? ""] }) },
});

hooks.on("github:pull_request.opened", async (event) => {
  console.log(event.body.pull_request.title); // typed: GitHub's pull request payload
});

const app = new Hono();
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw)); // the source `github` takes /webhooks/github
```

`hooks.fetch` is a standard fetch handler, so the same line works in Next.js route handlers and Cloudflare Workers. For Express and `node:http`, mount `hooks.node`, before any body parser, because the signature is checked on the raw body:

```ts
import express from "express";

const server = express();
server.use("/webhooks", hooks.node);
server.use(express.json());
```

| Case                                           | Answer                       |
| ---------------------------------------------- | ---------------------------- |
| The signature checks out                       | `202`, then the handlers run |
| The signature is missing or wrong              | `401`, and no handler runs   |
| The path names no source                       | `404`                        |
| The body is larger than `maxBodyBytes` (1 MiB) | `413`                        |

A handler that throws runs again with backoff (`retry: { attempts, backoffMs }`, by default 5 attempts from 1 second). `hooks.replay(id)` runs the handlers for a kept event again.

---

## Quick start

### With the CLI

1. Install the CLI (Node 22.13 or newer) and sign in. There is no password: you get a code by email. The first sign-in creates the account.

   ```bash
   npm install -g @briefkasten/cli
   briefkasten login you@example.com
   ```

   `briefkasten login` signs in to briefkasten cloud. For your own gateway, add its URL: `briefkasten login you@example.com https://hooks.example.com`.

2. Create a project and a source. The source prints its hook URL and its secret, once:

   ```bash
   briefkasten project add acme-shop
   briefkasten source add github --project acme-shop
   ```

   ```text
   source acme-shop/github (github)
     hook URL: https://briefkasten-inbox.fabrik.computer/t/t_4k2m9q/hooks/acme-shop/github
     secret:   whsec_9fK2wQ7dLx…
     The secret is shown only now: paste it into the provider's webhook settings.
   ```

3. Give both to the provider. For GitHub: the repository's **Settings → Webhooks → Add webhook**, the hook URL as the payload URL, `application/json` as the content type, and the secret. `briefkasten adapters <id>` prints where each provider wants them.

4. Send a test event, without waiting for the provider:

   ```bash
   briefkasten source test github --project acme-shop --event pull_request.opened
   ```

5. Receive the events:

   ```bash
   briefkasten listen --project acme-shop
   ```

   `listen` prints one event per line, as JSON, on standard output, and its status lines (`ready`, `gap`, `error`, `timeout`) on standard error. `--format text` prints a line per event for people.

Every command takes `--json`. `briefkasten --help` lists the commands, and `briefkasten commands --json` lists every command with its flags.

### With the SDK

Create a subscriber token for your server, and pass it to `connect`:

```bash
briefkasten token create --name my-server --project acme-shop   # prints bk_sub_…, once
briefkasten whoami --json                                       # instance.hooksUrl: the gateway's URL
```

```bash
npm install briefkasten @briefkasten/adapter-github
```

```ts
import { connect } from "briefkasten";
import type { GithubEvents } from "@briefkasten/adapter-github";

const inbox = connect<{ github: GithubEvents }>({
  url: process.env.BRIEFKASTEN_GATEWAY ?? "", // instance.hooksUrl
  token: process.env.BRIEFKASTEN_TOKEN, // the subscriber token
  project: "acme-shop",
  filters: ["github:pull_request.*"], // only these events travel
});

inbox.on("github:pull_request.opened", async (event) => {
  console.log(event.target, event.body.pull_request.title);
});
inbox.on("error", (error) => console.warn(error));
```

`connect` opens a WebSocket at once (SSE if no WebSocket opens) and keeps it open. After a drop it reconnects with backoff and resumes after the last event it handled. To resume after a restart of your process too, store the last id with `onEvent` and pass it back as `since`. A refused token, or a tenant that is suspended or deleted, ends the connection with a `BriefkastenError` (`unauthorized`, `tenant_suspended`, `not_found`), which the `error` handlers receive; `inbox.closed` resolves with it (with nothing after `close()`). On a multi-tenant gateway the URL is the tenant's base (`https://gateway.example/t/acme`): every stream is `<url>/api/v1/stream`. `await inbox.close()` stops it: it takes no more events, lets the running handlers finish (at most `drainMs`, 10 s by default), sends their receipts, then closes the connection.

The type parameter maps each source's name to its adapter's event table, so `event.body` is typed by the event's name.

---

## Agents

A coding agent often has to wait for something outside its machine: a merged pull request, a finished CI run, a new error in Sentry. With briefkasten it waits for the webhook instead of polling.

### Wait for one event

`listen --once` exits after the first matching event, and `--timeout` exits with code `124` when nothing came. `--since` replays what already arrived from that time on, so no event slips through between the agent's action and the listener's start:

```bash
T=$(date -u +%Y-%m-%dT%H:%M:%SZ)
gh pr merge 42 --repo acme/shop --squash
briefkasten listen --since "$T" --once --timeout 30m \
  --filter '*:github:*:acme/shop:pull:42:pull_request.closed' > pr-42.json
jq '.body.pull_request.merged' pr-42.json
```

`--count 3` stops after three events. `--since` takes an event id, a duration back from now (`10m`, `2h`) or a time; a duration or a time reads the event history, so it needs a sign-in or a management token, while a subscriber token takes an event id.

### Run a command for each event

`--exec` runs a shell command for each event, one at a time. The command gets the event as JSON on standard input and in `BRIEFKASTEN_EVENT`, and its parts in `BRIEFKASTEN_EVENT_ID`, `BRIEFKASTEN_TYPE`, `BRIEFKASTEN_PROJECT`, `BRIEFKASTEN_ADAPTER`, `BRIEFKASTEN_SOURCE`, `BRIEFKASTEN_TARGET`, `BRIEFKASTEN_TENANT` and `BRIEFKASTEN_AT`:

```bash
# Post a message for each merged pull request
briefkasten listen --filter '*:github:**:pull_request.closed' \
  --exec 'jq -e .body.pull_request.merged >/dev/null && ./notify.sh "$BRIEFKASTEN_TARGET merged"'
```

### Forward events to your own server

`--forward-to` makes the listener a proxy: each event is POSTed to a server on your machine or network, which receives webhooks at its own URL without a public address. The request is the delivery a push endpoint gets, signed per [Standard Webhooks](https://www.standardwebhooks.com) with a `whsec_` secret (`--sign`, `BRIEFKASTEN_FORWARD_SECRET`, or one the listener makes and prints once), so the server checks it with `verifyWebhook`. `--as raw` posts the event itself, unsigned.

```bash
briefkasten listen --project acme-shop --forward-to http://localhost:3000/webhooks/briefkasten
```

`briefkasten.forward.json` names several targets, each with its own `match` globs, secret, headers and timeout. While forwarding, delivery receipts are on: a 2xx from every target is the event's `done`, and the gateway redelivers a failure. Targets are on the loopback unless `--allow-private`. See the skill's "Forward to a local server" for the whole of it.

### The agent skill

The CLI ships a skill file, `SKILL.md`, that teaches an agent the whole flow: signing in with the user, creating sources and provider webhooks (with `gh api` for GitHub), filters for common GitHub, Linear and Sentry events, waiting for one event, and cleaning up. It also sets the safety rules: never print a secret, never accept terms for the user, create webhooks only where the user asked.

```bash
npx @briefkasten/cli skill --install   # saves it as ~/.claude/skills/briefkasten/SKILL.md
briefkasten skill                      # prints it, in the version that matches the installed CLI
```

`--dir <path>` installs it in another skills folder, and `--path` prints where it goes. The skill is also on the website: <https://briefkasten.fabrik.computer/agent-skill>.

### MCP

Every operation of the management API is also an MCP tool, with the same input schema (`sources.create` becomes `sources_create`). An agent can create projects and sources, send test events, read events and redeliver them. The CLI serves the tools over stdio, for the target it is signed in to:

```json
{
  "mcpServers": {
    "briefkasten": { "command": "briefkasten", "args": ["mcp"] }
  }
}
```

briefkasten cloud also serves them over HTTP, at `https://briefkasten.fabrik.computer/mcp` with a token in the `Authorization` header. Give an agent a management token with only the scopes it needs (`briefkasten token create --kind management --name agent --scope read`). MCP is for managing; to receive events, an agent uses `listen` or `connect`.

---

## Adapters

An adapter knows how one provider signs its webhooks, and what event, target and de-duplication id each delivery becomes. Every built-in adapter is a **preset**: data for one declarative engine (`briefkasten/spec`), which runs on WebCrypto, so the same adapters work on Node, in a Cloudflare Worker and in a browser. `ADAPTERS` from `@briefkasten/presets` lists them all, and `briefkasten adapters` prints them with their setup steps.

<!-- adapters:start -->

briefkasten has 25 built-in adapters.

| Adapter               | Provider                                                                                                                                    | How a delivery is verified                                                                                                                                                                                                                                                                        | Secret from  | Package                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------- |
| `bitbucket`           | [Bitbucket Cloud](https://support.atlassian.com/bitbucket-cloud/docs/manage-webhooks/)                                                      | Bitbucket signs each delivery with HMAC-SHA256 of the body (`X-Hub-Signature: sha256=…`), keyed with the source's secret.                                                                                                                                                                         | briefkasten  | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `clerk`               | [Clerk](https://clerk.com/docs/webhooks/overview)                                                                                           | Clerk sends through Svix: Standard Webhooks signatures (`svix-signature`), keyed with the endpoint's signing secret; the timestamp must be within five minutes.                                                                                                                                   | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `cloudflare`          | [Cloudflare Notifications](https://developers.cloudflare.com/notifications/get-started/configure-webhooks/)                                 | Cloudflare sends the source's secret as it is, in `cf-webhook-auth`.                                                                                                                                                                                                                              | briefkasten  | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `discord`             | [Discord interactions](https://docs.discord.com/developers/interactions/overview)                                                           | Discord signs each interaction with Ed25519 (`X-Signature-Ed25519`) over the timestamp and the body; it is checked with the application's public key.                                                                                                                                             | none         | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `generic`             | [Generic webhook](https://briefkasten.fabrik.computer/docs/adapters/generic)                                                                | Each delivery carries a secret of the source, as `Authorization: Bearer <secret>` or in `x-briefkasten-secret`; the event comes from `x-briefkasten-event`, the target from `x-briefkasten-target`, `?target=` or the path after the hook URL.                                                    | briefkasten  | [`@briefkasten/adapter-generic`](packages/briefkasten-adapter-generic)       |
| `github`              | [GitHub](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)                                                  | GitHub signs each delivery with HMAC-SHA256 of the body (`X-Hub-Signature-256: sha256=…`), keyed with the source's secret.                                                                                                                                                                        | briefkasten  | [`@briefkasten/adapter-github`](packages/briefkasten-adapter-github)         |
| `gitlab`              | [GitLab](https://docs.gitlab.com/user/project/integrations/webhooks/)                                                                       | GitLab sends the source's secret token as it is, in `X-Gitlab-Token`.                                                                                                                                                                                                                             | briefkasten  | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `jira`                | [Jira Cloud](https://developer.atlassian.com/cloud/jira/platform/webhooks/)                                                                 | Jira signs each delivery with HMAC-SHA256 of the body (`X-Hub-Signature: sha256=…`), keyed with the source's secret.                                                                                                                                                                              | briefkasten  | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `linear`              | [Linear](https://linear.app/developers/webhooks)                                                                                            | Linear signs each delivery with HMAC-SHA256 of the body (`Linear-Signature`), keyed with the secret Linear shows you; `webhookTimestamp` must be within five minutes.                                                                                                                             | the provider | [`@briefkasten/adapter-linear`](packages/briefkasten-adapter-linear)         |
| `nightwatch`          | [Nightwatch](https://nightwatch.laravel.com/docs/webhooks.md)                                                                               | Nightwatch signs each delivery with HMAC-SHA256 of the body (`Nightwatch-Signature`), keyed with the secret Nightwatch shows you; the body's `timestamp` must be within five minutes.                                                                                                             | the provider | [`@briefkasten/adapter-nightwatch`](packages/briefkasten-adapter-nightwatch) |
| `openai`              | [OpenAI](https://developers.openai.com/api/docs/guides/webhooks)                                                                            | OpenAI signs each delivery the Standard Webhooks way (`webhook-signature`), keyed with the endpoint's signing secret; the timestamp must be within five minutes.                                                                                                                                  | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `posthog`             | [PostHog](https://posthog.com/docs/cdp/destinations/webhook)                                                                                | PostHog signs each delivery the Standard Webhooks way (`webhook-signature`), keyed with the source's secret; the timestamp must be within five minutes.                                                                                                                                           | briefkasten  | [`@briefkasten/adapter-posthog`](packages/briefkasten-adapter-posthog)       |
| `render`              | [Render](https://render.com/docs/webhooks)                                                                                                  | Render signs each delivery the Standard Webhooks way (`webhook-signature`), keyed with the webhook's signing secret; the timestamp must be within five minutes.                                                                                                                                   | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `resend`              | [Resend](https://resend.com/docs/dashboard/webhooks/verify-webhooks-requests)                                                               | Resend sends through Svix: Standard Webhooks signatures (`svix-signature`), keyed with the webhook's signing secret; the timestamp must be within five minutes.                                                                                                                                   | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `sentry`              | [Sentry](https://docs.sentry.io/organization/integrations/integration-platform/webhooks/)                                                   | Sentry signs each delivery with HMAC-SHA256 of the body (`Sentry-Hook-Signature`), keyed with the integration's client secret.                                                                                                                                                                    | the provider | [`@briefkasten/adapter-sentry`](packages/briefkasten-adapter-sentry)         |
| `shopify`             | [Shopify](https://shopify.dev/docs/apps/build/webhooks/subscribe/https)                                                                     | Shopify signs each delivery with HMAC-SHA256 of the body, base64 (`X-Shopify-Hmac-SHA256`), keyed with the app's client secret.                                                                                                                                                                   | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `slack-commands`      | [Slack slash commands](https://docs.slack.dev/authentication/verifying-requests-from-slack)                                                 | Slack signs each request with HMAC-SHA256 of `v0:<timestamp>:<body>` (`X-Slack-Signature`), keyed with the app's signing secret; the timestamp must be within five minutes.                                                                                                                       | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `slack-events`        | [Slack Events API](https://docs.slack.dev/authentication/verifying-requests-from-slack)                                                     | Slack signs each request with HMAC-SHA256 of `v0:<timestamp>:<body>` (`X-Slack-Signature`), keyed with the app's signing secret; the timestamp must be within five minutes.                                                                                                                       | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `slack-interactivity` | [Slack interactivity](https://docs.slack.dev/authentication/verifying-requests-from-slack)                                                  | Slack signs each request with HMAC-SHA256 of `v0:<timestamp>:<body>` (`X-Slack-Signature`), keyed with the app's signing secret; the timestamp must be within five minutes.                                                                                                                       | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `standard-webhooks`   | [Standard Webhooks / Svix](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)                      | Standard Webhooks signatures (`webhook-signature` or `svix-signature`): `v1`, HMAC-SHA256 of `<id>.<timestamp>.<body>` keyed with the `whsec_` secret, or `v2a`, Ed25519 with the provider's `whpk_` public key; the timestamp must be within five minutes, and a `webhook-id` is published once. | briefkasten  | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `stripe`              | [Stripe](https://docs.stripe.com/webhooks#verify-manually)                                                                                  | Stripe signs each delivery with HMAC-SHA256 of `<t>.<body>` (`Stripe-Signature: t=…,v1=…`), keyed with the endpoint's signing secret; `t` must be within five minutes.                                                                                                                            | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `supabase`            | [Supabase database webhooks](https://supabase.com/docs/guides/database/webhooks)                                                            | Supabase does not sign; the webhook sends the source's secret as `Authorization: Bearer <secret>`, a header you set on it.                                                                                                                                                                        | briefkasten  | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `teams`               | [Microsoft Teams outgoing webhook](https://learn.microsoft.com/microsoftteams/platform/webhooks-and-connectors/how-to/add-outgoing-webhook) | Teams signs each delivery with HMAC-SHA256 of the body (`Authorization: HMAC …`), keyed with the base64-decoded security token Teams shows you.                                                                                                                                                   | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `telegram`            | [Telegram](https://core.telegram.org/bots/api#setwebhook)                                                                                   | Telegram sends the source's secret as it is, in `X-Telegram-Bot-Api-Secret-Token`.                                                                                                                                                                                                                | briefkasten  | [`@briefkasten/presets`](packages/briefkasten-presets)                       |
| `vercel`              | [Vercel](https://vercel.com/docs/webhooks/webhooks-api#securing-webhooks)                                                                   | Vercel signs each delivery with HMAC-SHA1 of the body (`x-vercel-signature`), keyed with the webhook's secret.                                                                                                                                                                                    | the provider | [`@briefkasten/presets`](packages/briefkasten-presets)                       |

<!-- adapters:end -->

"Secret from" says who makes the source's secret. **briefkasten** makes one in the format the provider takes and shows it once; you can also bring your own (`--secret`, 16 characters or more). **The provider** shows you its secret after you create the webhook there; paste it with `briefkasten source set <source> --secret`. **None**: the provider signs with its private key, and the source keeps the provider's public key as an option.

### The generic adapter

`generic` takes any `POST` that carries the source's secret, as `Authorization: Bearer <secret>` or in `x-briefkasten-secret`. Use it for CI jobs, cron check-ins, deploy scripts, your own services, and providers without an adapter:

```bash
briefkasten source add generic --project acme-shop --name deploys

curl -X POST "$HOOK_URL" \
  -H "Authorization: Bearer $SECRET" \
  -H "x-briefkasten-event: deploy.finished" \
  -H "x-briefkasten-target: acme-shop" \
  -H "content-type: application/json" \
  -d '{"version":"v1.4.0","status":"succeeded"}'
```

| Part   | Where it comes from                                                                                                                |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Event  | `x-briefkasten-event`, else `hook`                                                                                                 |
| Target | `x-briefkasten-target`, else `?target=`, else the path after the hook URL (`…/hooks/acme-shop/deploys/main` → `main`), else `hook` |
| Body   | the JSON body, or `{ "text": … }` for any other content                                                                            |

For a sender with its own signature scheme, give the source a spec as `overrides`. It is the same spec every built-in adapter is made of:

| Key                                  | What it sets                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `verify`                             | How a delivery is authenticated. `scheme` is `token`, `basic`, `hmac`, `standard-webhooks`, `ed25519`, `ecdsa` or `jwt`. |
| `event`                              | The event's name: a `template`, a `default`, and `rename`s by name or glob.                                              |
| `target`                             | What the event is about: a `template`, per-event templates (`byEvent`), and a `default`.                                 |
| `dedupe`                             | The provider's delivery id (`id`). A repeat within `ttlSeconds` (a day) is answered and not published.                   |
| `challenges`                         | Handshakes the gateway answers itself, such as Slack's `url_verification` or Discord's `PING`.                           |
| `accepts`, `split`, `filter`, `body` | Content types and methods, batched bodies, events to ignore or keep, and the fields to publish.                          |

A template reads `{header:name}`, `{query:name}`, `{json:a.b[0].c}`, `{form:name}`, `{method}`, `{url}` and `{body}`. `{json:a|b}` takes the first value that is present.

The `verify` schemes:

| Scheme              | What it checks                                                                                                                                                                                              | Options                                                                                                                                                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`             | A shared value equals a secret: the first place in `in` that holds one, after its `prefix`                                                                                                                  | `in: [{ from, prefix }]`                                                                                                                                                                                                                                             |
| `basic`             | `Authorization: Basic`, with a secret as the password                                                                                                                                                       | `username`                                                                                                                                                                                                                                                           |
| `hmac`              | An HMAC of the body, or of a signed-payload template, with a secret                                                                                                                                         | `algorithm` (`sha1`, `sha256`, `sha512`), `encoding` (`hex`, `base64`, `base64url`), `key` (`utf8`, `base64`, `hex`, `whsec`), `signature` (where, and its format: `plain` with a `prefix`, or `pairs` such as `t=…,v1=…`), `signed` (default `{body}`), `timestamp` |
| `standard-webhooks` | [Standard Webhooks](https://www.standardwebhooks.com): `v1` with the source's `whsec_` secrets, `v2a`/`v1a` with the sender's public keys; a `webhook-id` is published once, a `webhook-challenge` answered | `headers` (`webhook`, `svix` or `either`), `publicKeys` (`whpk_…`), `endpointId`, `toleranceSeconds` (300)                                                                                                                                                           |
| `ed25519`, `ecdsa`  | A signature made with the provider's private key                                                                                                                                                            | `publicKey`, `signature`, `signed`, `timestamp`                                                                                                                                                                                                                      |
| `jwt`               | A signed JWT, from a JWKS or HS256 with a secret                                                                                                                                                            | `key`, `algorithms`, `issuer`, `audience`, `claims`                                                                                                                                                                                                                  |

`timestamp` refuses old deliveries: `{ from, unit: "s" | "ms" | "iso", toleranceSeconds: 300 }`. A sender that signs per [Standard Webhooks](https://www.standardwebhooks.com) (or Svix) needs only `verify: { scheme: "standard-webhooks" }`; the `standard-webhooks` preset has it ready, and what briefkasten itself sends is signed the same way (`verifyWebhook` in the SDKs checks it).

A sender that signs the body with HMAC-SHA256 in `X-Signature: sha256=…`, names its events in `$.type`, and sends a timestamp in `X-Timestamp`:

```bash
briefkasten source add generic --project acme-shop --name billing --option overrides='{
  "verify": {
    "scheme": "hmac",
    "signature": { "from": { "header": "x-signature" }, "format": { "kind": "plain", "prefix": "sha256=" } },
    "signed": "{header:x-timestamp}.{body}",
    "timestamp": { "from": { "header": "x-timestamp" }, "toleranceSeconds": 300 }
  },
  "event": { "template": "{json:type}" },
  "target": { "template": "{json:account.id}" },
  "dedupe": { "id": "{header:x-delivery-id}" }
}'
```

In code, the same object goes in the adapter's options: `generic({ secrets: [secret], overrides: { … } })`.

### Secrets and rotation

A source keeps a list of secrets, newest first, and a delivery passes when any live one verifies it. `briefkasten source rotate <source>` makes a new secret and keeps the old ones verifying for a grace period: a day by default, `--grace 1h` for an hour, `--grace 0` to drop them at once, at most 30 days. Deliveries that the provider still signs with the old secret pass until the grace period ends, so nothing is lost while you change the secret at the provider. For a secret the provider makes, `briefkasten source set <source> --secret <new> --grace 1h` does the same.

### Typed builders and test deliveries

Each adapter has typed builders for its provider's deliveries, built from its samples with the fields you set, and signed the way the provider signs them. `send` posts one to a hook URL: a real delivery that goes through verification:

```ts
import { send } from "briefkasten";
import { github } from "@briefkasten/adapter-github";

await send({
  url: "https://hooks.example.com/hooks/acme-shop/github", // the source's hook URL
  secret: process.env.GITHUB_WEBHOOK_SECRET ?? "", // the source's secret
  delivery: github.events.pullRequest.opened({ repo: "acme/shop", number: 42, title: "Fix login" }),
});
```

From the command line: `briefkasten send github --project acme-shop --secret "$SECRET" --event pull_request.opened --set pull_request.title="Fix login"`. `--every 5s`, `--count N` and `--random` simulate traffic. `briefkasten source test` needs no secret instead: it asks the gateway to run a sample through the source, and marks the event `test: true`.

---

## Concepts

### Projects

A **project** groups the sources and routes of one app or team: `acme-shop`. Names are lower-case letters, digits and dashes. Every account has the project `default`, which a command that names no project acts on.

### Sources

A **source** is one webhook sender: a GitHub repository or organisation, a Stripe account, a Linear workspace. It has an adapter, a hook URL and its secrets. A project can have several sources of one adapter (`--name` names each).

The hook URL depends on the gateway's mode:

| Mode       | Tenants                  | Hook URL                               |
| ---------- | ------------------------ | -------------------------------------- |
| `single`   | one, with one project    | `/hooks/<source>`                      |
| `personal` | one owner, with projects | `/hooks/<project>/<source>`            |
| `multi`    | many (briefkasten cloud) | `/t/<tenant>/hooks/<project>/<source>` |

### Subscribers and tokens

A **subscriber** is anything that receives events: a server, a laptop, a CI job, an agent. A CLI that is signed in can listen with its session. Everything else uses a token:

| Token      | Prefix    | For                                    | Limited by                         |
| ---------- | --------- | -------------------------------------- | ---------------------------------- |
| Subscriber | `bk_sub_` | receiving events (`connect`, `listen`) | one project, and filters           |
| Management | `bk_pat_` | the management API, the CLI in CI, MCP | scopes: `read`, `write`, `billing` |
| Admin      |           | a `multi` gateway's tenants            | the whole instance                 |

A token is shown once, stored as its SHA-256, and can be revoked with `briefkasten token rm`.

### Events and their address

Each verified delivery becomes an **event**:

```json
{
  "id": "evt_00mx96rsq00001",
  "tenant": "t_4k2m9q",
  "project": "acme-shop",
  "adapter": "github",
  "source": "github",
  "target": "acme/shop:pull:42",
  "event": "pull_request.opened",
  "at": "2026-12-04T12:00:00.000Z",
  "body": { "action": "opened", "number": 42 }
}
```

The **target** is what the event is about: a repository and pull request, a Linear issue, a Sentry issue. The parts make the event's **address**:

```text
<project>:<adapter>:<source>:<target>:<event>
acme-shop:github:github:acme/shop:pull:42:pull_request.opened
```

Filters, `on()` handlers, token filters and routes all match the address with the same globs:

- `*` matches within one `:`-separated part; `**` matches across parts. A target can contain `:`, so a pattern that names the event after an unknown target needs `**`.
- A pattern with exactly two parts is `source:event`, with any project, adapter and target.

| Pattern                           | Matches                                         |
| --------------------------------- | ----------------------------------------------- |
| `github:pull_request.*`           | every pull request event of the source `github` |
| `*:github:**`                     | every GitHub event, in every project            |
| `*:github:*:acme/shop:pull:42:**` | everything about pull request 42 of `acme/shop` |
| `acme-shop:linear:*:DEV-42:issue` | changes to the Linear issue DEV-42              |
| `*:sentry:**:issue.created`       | new Sentry issues                               |

### Routes

Without routes, every subscriber of a project gets every event its token allows. **Routes** split a project's events between subscribers: each route has a `match` (globs for `source`, `event` and `target`) and the subscribers it goes `to`, by their token names. Once a project has routes, an event goes only to the subscribers that a matching route names; an event that no route matches goes to nobody.

```bash
briefkasten route set --project acme-shop \
  --params '{"routes":[{"match":{"source":"github","event":"pull_request.*"},"to":["review-bot"]}]}'
```

`route set` replaces all of a project's routes; `route ls` shows them.

### Delivery modes and receipts

By default every connection of a subscriber gets every event (mode `all`), at most once per connection. A subscriber's delivery policy can change that:

| Setting      | What it does                                                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `one`        | Competing consumers: each event goes to one connected instance, `round-robin`, `least-busy`, `random` or `sticky` by a key |
| Receipts     | Each event is a delivery with a lease; `done` settles it, a failure, a timeout or a lost instance retries it with backoff  |
| Dead letters | An event out of attempts waits for `briefkasten dead-letters replay` or `drop`                                             |

```bash
briefkasten token create --name workers --params '{"delivery":{"mode":"one",
  "strategy":{"kind":"sticky","key":"{target}"},"prefetch":10,"receipts":{"timeoutSeconds":60,
  "attempts":5,"backoff":{"kind":"exponential","initialSeconds":10,"maxSeconds":900},"errors":true}}}'
briefkasten listen --ack --instance web-1 --exec ./handle.sh   # a non-zero exit fails the event
briefkasten subscriber status workers
```

With receipts, delivery is at least once: the SDK's `idempotent()` keeps a handler from running twice. Receipts are batched, so 10 events a second cost about one message a second. Everything is opt-in: a subscriber without a policy sees the stream as before.

### Replay and retention

Event ids sort by time. A subscriber in mode `all` that reconnects with `since` (the last id it saw, a duration or a time) gets every event after it, in order, and then the live events, with no gap. Delivery is at least once: an event can arrive twice, with the same id.

Events are kept for the retention period, three days by default (`limits.retentionDays` on a self-hosted gateway), then deleted. While an event is kept, `briefkasten event show <id>` shows its headers, body, verification and delivery attempts, and `briefkasten event redeliver <id>` sends it again, to every subscriber or to one.

---

## Packages

| Package                                                                      | What it is                                                                                          |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| [`briefkasten`](packages/briefkasten)                                        | The SDK: `connect` (the client), `briefkasten()` (embedded), patterns, `send`, and the spec engine  |
| [`@briefkasten/cli`](packages/briefkasten-cli)                               | The `briefkasten` command: sign in, manage, listen, send, run a gateway, MCP, the agent skill       |
| [`@briefkasten/server`](packages/briefkasten-server)                         | The gateway as a fetch handler (`createGateway`), and its Node runtime (`@briefkasten/server/node`) |
| [`@briefkasten/cloudflare`](packages/briefkasten-cloudflare)                 | The gateway on Cloudflare Workers, with a Durable Object for each tenant                            |
| [`@briefkasten/presets`](packages/briefkasten-presets)                       | The provider presets (Stripe, Slack, GitLab, Shopify, …), and `ADAPTERS`, every built-in adapter    |
| [`@briefkasten/adapter-github`](packages/briefkasten-adapter-github)         | GitHub: typed events, delivery builders, and API actions                                            |
| [`@briefkasten/adapter-linear`](packages/briefkasten-adapter-linear)         | Linear: issues, their comments and attachments, and Agent Session events                            |
| [`@briefkasten/adapter-sentry`](packages/briefkasten-adapter-sentry)         | Sentry: issues, errors and alerts                                                                   |
| [`@briefkasten/adapter-posthog`](packages/briefkasten-adapter-posthog)       | PostHog: error tracking alerts                                                                      |
| [`@briefkasten/adapter-nightwatch`](packages/briefkasten-adapter-nightwatch) | Laravel Nightwatch: issue webhooks                                                                  |
| [`@briefkasten/adapter-generic`](packages/briefkasten-adapter-generic)       | Any authenticated `POST`, with a configurable spec                                                  |

Each package's README has its own details. Every package needs Node 22 or newer; the CLI and the Node gateway need 22.13 or newer, for `node:sqlite`.

---

## Self-hosting

### On Node

The CLI runs the gateway of one config file:

```bash
npm install -g @briefkasten/cli

briefkasten init --mode personal --public-url https://hooks.example.com
briefkasten project add acme-shop --target local
briefkasten source add github --project acme-shop --target local
briefkasten token create --name my-server --project acme-shop --target local
briefkasten server --port 8080
```

`--target local` acts on the config file directly (`briefkasten use local` makes it the default). `briefkasten server` reads the file when it starts, so restart it after such a change. `init` writes `briefkasten.config.json`:

```json
{
  "mode": "personal",
  "server": { "port": 3000, "publicUrl": "https://hooks.example.com" },
  "store": { "kind": "sqlite", "path": "briefkasten.db" },
  "projects": {
    "acme-shop": {
      "sources": {
        "github": {
          "adapter": "github",
          "options": {},
          "secrets": [{ "$secret": "acme-shop/github@1796573223052" }]
        }
      },
      "routes": []
    }
  },
  "tokens": {
    "my-server": {
      "scope": "subscribe",
      "project": "acme-shop",
      "filters": [],
      "tokenSha256": "4db5…"
    }
  }
}
```

The file holds no secret values, so you can review it in a pull request. A secret is a reference: `{ "$secret": … }` is a key in `briefkasten.secrets.json` next to the config (mode 600, written by the CLI), and `{ "$env": "GITHUB_WEBHOOK_SECRET" }` reads an environment variable. Tokens are stored as their SHA-256.

| Key                          | What it sets                                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `mode`                       | `single`, `personal` or `multi` (see [Sources](#sources))                                                                  |
| `server.port`, `server.host` | The listener for every route (default port 3000)                                                                           |
| `server.webhooks`            | `{ port, host }`: a second listener that serves only the hooks and `/health`                                               |
| `server.publicUrl`           | Where providers reach the hooks; the hook URLs are built from it                                                           |
| `store`                      | `{ "kind": "sqlite", "path": … }` (relative to the config), or `{ "kind": "memory" }`                                      |
| `limits`                     | For example `{ "retentionDays": 14 }`                                                                                      |
| `maxBodyBytes`               | The largest delivery a hook takes (default 1 MiB)                                                                          |
| `owners`, `mail`             | Who may sign in by email code, and how the codes are sent: `resend`, `smtp`, `cloudflare`, or `console` (the server's log) |

To keep the management API private and only the hooks public, give the hooks their own listener:

```bash
briefkasten server --port 8080 --host 127.0.0.1 --webhook-port 8443 --webhook-host 0.0.0.0
```

Then point the CLI and the SDK at your gateway: `briefkasten use https://hooks.example.com`, and `connect({ url: "https://hooks.example.com", token })`.

From your own code, `serveInstance` from `@briefkasten/server/node` serves the same config:

```ts
import { serveInstance } from "@briefkasten/server/node";

const running = await serveInstance({
  configPath: "./briefkasten.config.json",
  port: 8080,
  host: "127.0.0.1",
});
console.log(running.hooks); // each source's hook URL
```

### With Docker

There is no published image yet; this Dockerfile runs the CLI's gateway, with the config, the secrets and the database in a volume:

```dockerfile
FROM node:22-slim
RUN npm install -g @briefkasten/cli
WORKDIR /data
EXPOSE 8080
CMD ["briefkasten", "server", "--config", "/data/briefkasten.config.json", "--port", "8080", "--host", "0.0.0.0"]
```

```bash
docker build -t briefkasten .
docker run -d --name briefkasten -p 8080:8080 -v "$PWD/briefkasten:/data" briefkasten
```

Write the config into `./briefkasten` first (`briefkasten init --config briefkasten/briefkasten.config.json …`).

### With systemd

```ini
# /etc/systemd/system/briefkasten.service
[Unit]
Description=briefkasten webhook gateway
After=network-online.target
Wants=network-online.target

[Service]
User=briefkasten
WorkingDirectory=/var/lib/briefkasten
ExecStart=/usr/bin/env briefkasten server --config /var/lib/briefkasten/briefkasten.config.json --port 8080 --host 127.0.0.1
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now briefkasten
```

Put a TLS proxy (Caddy, nginx) in front of it, or a tunnel to the hook listener only.

### On Cloudflare Workers

`@briefkasten/cloudflare` runs the gateway in `multi` mode: the Worker is the front door, each tenant has a Durable Object of its own (its events, its config, and its subscribers' WebSockets, which hibernate while idle), and a directory object knows which token belongs to which tenant. This is how briefkasten cloud runs.

```bash
npm install @briefkasten/cloudflare
```

```toml
# wrangler.toml
name = "my-briefkasten"
main = "worker.ts"
compatibility_date = "2026-11-01"
compatibility_flags = ["nodejs_compat"]

[vars]
PUBLIC_URL = "https://hooks.example.com"
JURISDICTION = "eu"
CONFIG_VERIFY_KEY_ID = "k1"

[[durable_objects.bindings]]
name = "TENANTS"
class_name = "TenantObject"

[[durable_objects.bindings]]
name = "DIRECTORY"
class_name = "Directory"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["TenantObject", "Directory"]
```

```bash
npx wrangler secret put ADMIN_TOKEN        # a long random token
npx wrangler secret put CONFIG_VERIFY_KEY  # the control plane's Ed25519 public key
npx wrangler deploy
```

In `multi` mode, a tenant's config is pushed to the gateway, signed with Ed25519 (`PUT /api/v1/tenants/<tenant>/config` with the admin token), and the management API's writes to projects and sources are refused. So the Worker needs a control plane of yours that signs and pushes the configs. For one owner, the Node gateway is simpler. The package's [README](packages/briefkasten-cloudflare) lists every binding.

---

## Security

- **Signatures are checked before anything else.** A delivery whose signature doesn't verify is answered `401` and never reaches a subscriber. The gateway keeps it, marked unverified, with the reason, so you can see why (`briefkasten event show <id>`). Signatures are compared in constant time, and the schemes with a timestamp refuse deliveries more than five minutes old by default.
- **Secrets.** A secret briefkasten makes has 32 random bytes and is shown once. The management API never returns a secret again. A self-hosted config file holds references, not values.
- **Tokens** are shown once and stored as their SHA-256. A subscriber token can be limited to one project and to filters; a management token to the scopes it needs.
- **What is stored.** For each event: its address, the payload, the delivery's headers (without the ones that carry credentials: `Authorization`, cookies, `x-briefkasten-secret`), the verification result, and the delivery attempts. Events are deleted after the retention period.
- **Where.** briefkasten cloud stores its data in the EU (Cloudflare Durable Objects in the EU jurisdiction). A self-hosted gateway stores it where you run it.

Please report a vulnerability by email, not in an issue: see [SECURITY.md](SECURITY.md).

---

## Development and contributing

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm fmt:check
pnpm test:coverage
```

This repository is a mirror: briefkasten is developed in a larger development tree, and this repository is generated from it at each release, as the packages are published to npm, crates.io and PyPI. Issues and pull requests are welcome here. A maintainer applies a pull request upstream, and it arrives here with the next release, with you as a co-author. See [CONTRIBUTING.md](CONTRIBUTING.md).

---

## License

All packages are [MIT](LICENSE) licensed, except `@briefkasten/cloudflare` ([`packages/briefkasten-cloudflare`](packages/briefkasten-cloudflare)), which is under the [Functional Source License 1.1 (FSL-1.1-MIT)](packages/briefkasten-cloudflare/LICENSE): you may use it for yourself or inside your own product, but not offer it to others as a competing service. Each version becomes MIT two years after its release. See [its README](packages/briefkasten-cloudflare/README.md#license).
