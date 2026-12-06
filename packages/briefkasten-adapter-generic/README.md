# @briefkasten/adapter-generic

The generic adapter for [briefkasten](https://www.npmjs.com/package/briefkasten): any
authenticated `POST` becomes an event. Use it for your own services, CI jobs and providers that
have no adapter of their own.

```bash
npm install briefkasten @briefkasten/adapter-generic
```

```ts
import { briefkasten } from "briefkasten";
import { generic } from "@briefkasten/adapter-generic";

const hooks = briefkasten({
  sources: { ci: generic({ secrets: [process.env.CI_WEBHOOK_SECRET ?? ""] }) },
});

hooks.on("ci:deploy.finished", async (event) => {
  console.log(event.body);
});

// Mount it: a fetch handler, or `hooks.node` for Express and node:http.
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));
```

Docs: <https://briefkasten.fabrik.computer/docs/adapters/generic>

MIT licensed.
