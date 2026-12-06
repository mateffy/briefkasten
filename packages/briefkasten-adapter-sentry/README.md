# @briefkasten/adapter-sentry

The Sentry adapter for [briefkasten](https://www.npmjs.com/package/briefkasten): the webhooks of a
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

// Mount it: a fetch handler, or `hooks.node` for Express and node:http.
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));
```

Docs: <https://briefkasten.fabrik.computer/docs/adapters/sentry>

MIT licensed.
