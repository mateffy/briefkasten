# @briefkasten/adapter-posthog

[![npm](https://img.shields.io/npm/v/@briefkasten/adapter-posthog?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/adapter-posthog)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The PostHog adapter for briefkasten: PostHog's error tracking alerts as verified, typed events.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs/adapters/posthog) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

PostHog's error
tracking alerts, signed in the [Standard Webhooks](https://www.standardwebhooks.com) format, as
typed error events. A delivery more than five minutes old is refused.

```bash
npm install briefkasten @briefkasten/adapter-posthog
```

```ts
import { briefkasten } from "briefkasten";
import { posthog } from "@briefkasten/adapter-posthog";

const hooks = briefkasten({
  sources: { posthog: posthog({ secrets: [process.env.POSTHOG_WEBHOOK_SECRET ?? ""] }) },
});

hooks.on("posthog:error", async (event) => {
  console.log(event.body.action, event.body.title);
});

// A fetch handler (Hono, Next.js, a Worker); `hooks.node` for Express and node:http.
export default { fetch: hooks.fetch };
```

## License

MIT
