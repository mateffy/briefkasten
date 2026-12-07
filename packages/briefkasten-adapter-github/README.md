# @briefkasten/adapter-github

[![npm](https://img.shields.io/npm/v/@briefkasten/adapter-github?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/adapter-github)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The GitHub adapter for briefkasten: GitHub's webhooks as verified, typed events.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs/adapters/github) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

Repository and
organisation webhooks, verified with `X-Hub-Signature-256`, as typed events
(`github:pull_request.opened`, `github:push`, …). It can also register the webhooks of your
repositories, and has typed builders that make and sign GitHub's deliveries for tests.

```bash
npm install briefkasten @briefkasten/adapter-github
```

```ts
import { briefkasten } from "briefkasten";
import { github } from "@briefkasten/adapter-github";

const hooks = briefkasten({
  sources: {
    github: github({ secrets: [process.env.GITHUB_WEBHOOK_SECRET ?? ""], repos: ["acme/shop"] }),
  },
});

hooks.on("github:pull_request.opened", async (event) => {
  console.log(event.body.pull_request.title);
});

// A fetch handler (Hono, Next.js, a Worker); `hooks.node` for Express and node:http.
export default { fetch: hooks.fetch };
```

The event name is GitHub's `X-GitHub-Event` and, where there is one, the payload's `action`. The
body is GitHub's payload, typed by the event's name.

A test delivery, signed the way GitHub signs it:

```ts
import { send } from "briefkasten";

await send({
  url: "https://example.com/webhooks/github",
  secret: process.env.GITHUB_WEBHOOK_SECRET ?? "",
  delivery: github.events.pullRequest.opened({ repo: "acme/shop", number: 42 }),
});
```

## License

MIT
