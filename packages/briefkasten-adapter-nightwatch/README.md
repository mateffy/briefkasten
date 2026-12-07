# @briefkasten/adapter-nightwatch

[![npm](https://img.shields.io/npm/v/@briefkasten/adapter-nightwatch?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/adapter-nightwatch)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The Laravel Nightwatch adapter for briefkasten: Nightwatch's issue webhooks as verified, typed events.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs/adapters/nightwatch) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

Nightwatch's issue webhooks, verified with `Nightwatch-Signature` (HMAC-SHA256) and a five-minute
timestamp window, as typed error events.

```bash
npm install briefkasten @briefkasten/adapter-nightwatch
```

```ts
import { briefkasten } from "briefkasten";
import { nightwatch } from "@briefkasten/adapter-nightwatch";

const hooks = briefkasten({
  sources: { nightwatch: nightwatch({ secrets: [process.env.NIGHTWATCH_WEBHOOK_SECRET ?? ""] }) },
});

hooks.on("nightwatch:error", async (event) => {
  console.log(event.body.action, event.body.title);
});

// A fetch handler (Hono, Next.js, a Worker); `hooks.node` for Express and node:http.
export default { fetch: hooks.fetch };
```

## License

MIT
