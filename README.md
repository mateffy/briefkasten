# briefkasten

Webhooks for TypeScript apps. briefkasten checks each provider's signature, turns the payload into
a typed event and runs your handlers: embedded in your app, or streamed to it from a gateway, so
your server needs no public URL.

- **Embedded**: briefkasten runs inside your app, and your app receives the webhooks itself.
- **Client**: your app connects out to a briefkasten gateway (briefkasten cloud, or one you host)
  and receives its events over a WebSocket.
- **Gateway**: run the gateway yourself on Node, or on Cloudflare Workers with one Durable Object
  per tenant.

The hosted service is **briefkasten cloud** at <https://briefkasten.fabrik.computer>; the docs are
at <https://briefkasten.fabrik.computer/docs>.

## Packages

| Package                                                                                            | What                                                                   |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [`briefkasten`](https://www.npmjs.com/package/briefkasten)                                         | The SDK: embedded receiver, gateway client, patterns, sending          |
| [`@briefkasten/cli`](https://www.npmjs.com/package/@briefkasten/cli)                               | The `briefkasten` command: manage an instance, listen, send, MCP       |
| [`@briefkasten/server`](https://www.npmjs.com/package/@briefkasten/server)                         | The gateway (`createGateway`), with a Node runtime over `node:sqlite`  |
| [`@briefkasten/cloudflare`](https://www.npmjs.com/package/@briefkasten/cloudflare)                 | The gateway on Cloudflare Workers and Durable Objects                  |
| [`@briefkasten/adapter-github`](https://www.npmjs.com/package/@briefkasten/adapter-github)         | GitHub: HMAC-verified webhooks, typed events and API actions           |
| [`@briefkasten/adapter-linear`](https://www.npmjs.com/package/@briefkasten/adapter-linear)         | Linear: issue and Agent Session webhooks, HMAC-verified                |
| [`@briefkasten/adapter-sentry`](https://www.npmjs.com/package/@briefkasten/adapter-sentry)         | Sentry: issues, errors and alerts, verified with Sentry-Hook-Signature |
| [`@briefkasten/adapter-posthog`](https://www.npmjs.com/package/@briefkasten/adapter-posthog)       | PostHog: Standard Webhooks-signed error tracking alerts                |
| [`@briefkasten/adapter-nightwatch`](https://www.npmjs.com/package/@briefkasten/adapter-nightwatch) | Laravel Nightwatch: HMAC-verified issue webhooks                       |
| [`@briefkasten/adapter-generic`](https://www.npmjs.com/package/@briefkasten/adapter-generic)       | Any authenticated POST becomes an event                                |
| [`@briefkasten/presets`](https://www.npmjs.com/package/@briefkasten/presets)                       | Stripe, Slack, GitLab, Shopify and more as presets; every built-in adapter |

Each package's own README, in [`packages/`](packages), has the details. Node 22 or newer
(22.13 for the CLI and the Node gateway).

## Quick start

### The CLI

```bash
npm install -g @briefkasten/cli

briefkasten login you@example.com     # briefkasten cloud; add a URL for your own gateway
briefkasten source add github --project acme-shop   # prints the hook URL and its secret
briefkasten listen --filter 'github:pull_request.*' --exec ./on-event.sh
```

`briefkasten --help` lists every command; every command takes `--json`.

### The SDK, embedded

```bash
npm install briefkasten @briefkasten/adapter-github
```

```ts
import { briefkasten } from "briefkasten";
import { github } from "@briefkasten/adapter-github";

export const hooks = briefkasten({
  sources: { github: github({ secret: process.env.GITHUB_WEBHOOK_SECRET ?? "" }) },
});

hooks.on("github:pull_request.opened", async (event, context) => {
  context.log(`#${event.body.pull_request.number} opened`);
});

// A fetch handler (Hono, Next.js, Workers), or hooks.node for Express and node:http
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));
```

### The SDK, as a gateway client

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
```

### Self-hosting on Node

```bash
briefkasten init --mode personal --public-url https://hooks.example.com
briefkasten server --port 8080
```

Or from your own code, with `serveInstance` from `@briefkasten/server/node`. See
[`packages/briefkasten-server`](packages/briefkasten-server) and
<https://briefkasten.fabrik.computer/docs/self-hosting>.

### The Cloudflare gateway

```ts
// worker.ts
import { Directory, TenantObject, createWorker } from "@briefkasten/cloudflare";

export { Directory, TenantObject };
export default createWorker();
```

The `wrangler.toml` it needs, and the secrets, are in
[`packages/briefkasten-cloudflare`](packages/briefkasten-cloudflare).

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm fmt:check
pnpm test
```

This repository is generated from the main development tree; see
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
