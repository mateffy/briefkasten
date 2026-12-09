# @briefkasten/presets

[![npm](https://img.shields.io/npm/v/@briefkasten/presets?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/presets)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**briefkasten's provider presets (Stripe, Slack, GitLab, Shopify and more), and the list of every
built-in adapter.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs/adapters) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

A preset is one provider's webhooks as data, on briefkasten's declarative engine: how a delivery
is verified, and what event, target and de-duplication id it becomes. This package has the
presets of the providers without a package of their own: Bitbucket, Clerk, Cloudflare
Notifications, Discord, GitLab, Jira, OpenAI, Render, Resend, Shopify, Slack (events,
interactivity, slash commands), Standard Webhooks, Stripe, Supabase, Microsoft Teams, Telegram and
Vercel.

```bash
npm install briefkasten @briefkasten/presets
```

```ts
import { briefkasten, presetBuilder } from "briefkasten";
import { stripe } from "@briefkasten/presets";

const stripeSource = presetBuilder(stripe, stripe.deliveries);

const hooks = briefkasten({
  sources: { billing: stripeSource({ secrets: [process.env.STRIPE_WEBHOOK_SECRET ?? ""] }) },
});

hooks.on("billing:invoice.paid", async (event) => {
  console.log(event.target); // the Stripe customer
});
```

`standardWebhooks` verifies any sender that signs per [Standard Webhooks](https://www.standardwebhooks.com)
(`webhook-*` or Svix's `svix-*` headers; `v1` with the `whsec_` secret, or `v2a` with the sender's
`whpk_` public key and endpoint id as the `publicKey` and `endpointId` options). Clerk, OpenAI,
Render and Resend use the same scheme.

`ADAPTERS` is every built-in adapter: these presets and the ones with packages of their own
(generic, GitHub, Linear, Nightwatch, PostHog, Sentry). `adapterRegistry()` serves them by id, as
a gateway takes them. The main README has
[the table of all adapters](https://github.com/mateffy/briefkasten#adapters), with how each one
verifies a delivery, and `briefkasten adapters <id>` prints one's setup steps.

## License

MIT
