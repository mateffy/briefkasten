# @briefkasten/server

[![npm](https://img.shields.io/npm/v/@briefkasten/server?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/server)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The briefkasten gateway: it receives webhooks, verifies them, keeps the events, and streams them to subscribers.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Self-hosting docs](https://briefkasten.fabrik.computer/docs/self-hosting) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

The [briefkasten](https://www.npmjs.com/package/briefkasten) gateway: it receives the providers'
webhooks, verifies them, keeps the events, and streams them to subscribers over WebSockets or SSE.
It serves the management API that the CLI, the SDK and the MCP tools use. briefkasten cloud runs
the same code.

By default every connection of a subscriber gets every event. A subscriber's delivery policy can
make its instances competing consumers (mode `one`: round-robin, least-busy, random or sticky by
a key) and ask for delivery receipts, with leases, retries, backoff and dead letters. The
dispatcher keeps its state next to the events: give a subscriber with receipts a SQLite store, so
a restart loses nothing (see the
[concepts](https://briefkasten.fabrik.computer/docs/concepts)).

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

## License

MIT
