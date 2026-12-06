# @briefkasten/adapter-linear

The Linear adapter for [briefkasten](https://www.npmjs.com/package/briefkasten): Linear's
webhooks, Agent Session events included, verified with `Linear-Signature` (HMAC-SHA256) and a
five-minute timestamp window, as typed events.

```bash
npm install briefkasten @briefkasten/adapter-linear
```

```ts
import { briefkasten } from "briefkasten";
import { linear } from "@briefkasten/adapter-linear";

const hooks = briefkasten({
  sources: { linear: linear({ secrets: [process.env.LINEAR_WEBHOOK_SECRET ?? ""] }) },
});

hooks.on("linear:issue", async (event) => {
  console.log(event.body.action);
});

// Mount it: a fetch handler, or `hooks.node` for Express and node:http.
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));
```

Docs: <https://briefkasten.fabrik.computer/docs/adapters/linear>

MIT licensed.
