# @briefkasten/adapter-github

The GitHub adapter for [briefkasten](https://www.npmjs.com/package/briefkasten): repository and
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

// Mount it: a fetch handler, or `hooks.node` for Express and node:http.
app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));
```

The event name is GitHub's `X-GitHub-Event` and, where there is one, the payload's `action`. The
body is GitHub's payload, typed by the event's name.

A test delivery, signed the way GitHub signs it:

```ts
import { send } from "briefkasten";

await send({
  url: "https://example.com/webhooks/github",
  secret,
  delivery: github.events.pullRequest.opened({ repo: "acme/shop", number: 42 }),
});
```

Docs: <https://briefkasten.fabrik.computer/docs/adapters/github>

MIT licensed.
