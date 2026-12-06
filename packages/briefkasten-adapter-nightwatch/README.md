# @briefkasten/adapter-nightwatch

The Laravel Nightwatch adapter for [briefkasten](https://www.npmjs.com/package/briefkasten):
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

// Mount it: a fetch handler, or `hooks.node` for Express and node:http.
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));
```

Docs: <https://briefkasten.fabrik.computer/docs/adapters/nightwatch>

MIT licensed.
