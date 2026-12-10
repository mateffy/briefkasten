# @briefkasten/adapter-linear

[![npm](https://img.shields.io/npm/v/@briefkasten/adapter-linear?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/adapter-linear)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The Linear adapter for briefkasten: Linear's webhooks as verified, typed events.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs/adapters/linear) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

Linear's
webhooks (issues, their comments, attachments and relations, and Agent Session events), verified with `Linear-Signature` (HMAC-SHA256) and a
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

// A fetch handler (Hono, Next.js, a Worker); `hooks.node` for Express and node:http.
export default { fetch: hooks.fetch };
```

## License

MIT
