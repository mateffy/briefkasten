# @briefkasten/adapter-generic

[![npm](https://img.shields.io/npm/v/@briefkasten/adapter-generic?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/adapter-generic)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The generic adapter for briefkasten: any authenticated `POST` becomes an event.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs/adapters/generic) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

Any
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

// A fetch handler (Hono, Next.js, a Worker); `hooks.node` for Express and node:http.
export default { fetch: hooks.fetch };
```

## License

MIT
