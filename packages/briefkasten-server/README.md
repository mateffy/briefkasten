# @briefkasten/server

The [briefkasten](https://www.npmjs.com/package/briefkasten) gateway: it receives the providers'
webhooks, verifies them, keeps the events, and streams them to subscribers over WebSockets or SSE.
It serves the management API that the CLI, the SDK and the MCP tools use. briefkasten cloud runs
the same code.

Most people run it with the CLI (`npm install -g @briefkasten/cli`, then `briefkasten server`).
This package is for running it from your own code.

```bash
npm install @briefkasten/server briefkasten @briefkasten/adapter-github
```

The Node runtime (`@briefkasten/server/node`, Node 22.13 or newer for `node:sqlite`) serves the
gateway of a config file, the one `briefkasten init` writes:

```ts
import { serveInstance } from "@briefkasten/server/node";

const running = await serveInstance({
  configPath: "./briefkasten.config.json",
  port: 8080,
  host: "127.0.0.1",
  // The hooks on a public listener of their own, the management API private:
  webhookPort: 8443,
  webhookHost: "0.0.0.0",
});
console.log(running.hooks); // each source's hook URL
```

The root export, `createGateway`, is the gateway as a `fetch` handler with the stores, config
sources and mailers that need no Node: run it on any runtime that speaks `Request` and
`Response`. `@briefkasten/cloudflare` runs it on Cloudflare Workers.

Docs: <https://briefkasten.fabrik.computer/docs/self-hosting>

MIT licensed.
