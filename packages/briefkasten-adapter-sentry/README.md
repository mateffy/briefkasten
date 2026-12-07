# @briefkasten/adapter-sentry

[![npm](https://img.shields.io/npm/v/@briefkasten/adapter-sentry?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/adapter-sentry)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The Sentry adapter for briefkasten: a Sentry integration's webhooks as verified, typed events.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs/adapters/sentry) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

The webhooks of a
Sentry integration (issues, errors and alerts), verified with `Sentry-Hook-Signature`, as typed
events.

```bash
npm install briefkasten @briefkasten/adapter-sentry
```

```ts
import { briefkasten } from "briefkasten";
import { sentry } from "@briefkasten/adapter-sentry";

const hooks = briefkasten({
  sources: { sentry: sentry({ secrets: [process.env.SENTRY_CLIENT_SECRET ?? ""] }) },
});

hooks.on("sentry:issue.created", async (event) => {
  console.log(event.body.data.issue.title);
});

// A fetch handler (Hono, Next.js, a Worker); `hooks.node` for Express and node:http.
export default { fetch: hooks.fetch };
```

## License

MIT
