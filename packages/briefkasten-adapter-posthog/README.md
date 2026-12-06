# @briefkasten/adapter-posthog

The PostHog adapter for [briefkasten](https://www.npmjs.com/package/briefkasten): PostHog's error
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

// Mount it: a fetch handler, or `hooks.node` for Express and node:http.
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));
```

Docs: <https://briefkasten.fabrik.computer/docs/adapters/posthog>

MIT licensed.
