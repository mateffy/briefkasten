# @briefkasten/presets

briefkasten's provider presets: each provider's webhooks as data (how a delivery is verified, and
what event, target and de-duplication id it becomes), on briefkasten's declarative engine.

```ts
import { stripe } from "@briefkasten/presets";
import { presetBuilder, env, defineBriefkasten } from "briefkasten";

const stripeSource = presetBuilder(stripe, stripe.deliveries);
export default defineBriefkasten({
  mode: "single",
  sources: { billing: stripeSource({ secrets: [env("STRIPE_WEBHOOK_SECRET")] }) },
});
```

`ADAPTERS` is every built-in adapter (these presets and the ones with packages of their own:
generic, GitHub, Linear, Nightwatch, PostHog, Sentry); `adapterRegistry()` serves them by id.

| Preset | Scheme |
| --- | --- |
| `gitlab` | `X-Gitlab-Token` |
| `bitbucket` | `X-Hub-Signature: sha256=` (HMAC-SHA256) |
| `vercel` | `x-vercel-signature` (HMAC-SHA1) |
| `render` | Standard Webhooks |
| `cloudflare` | `cf-webhook-auth` |
| `jira` | `X-Hub-Signature: sha256=` |
| `slack-events`, `slack-interactivity`, `slack-commands` | `X-Slack-Signature: v0=` over `v0:<ts>:<body>` |
| `teams` | `Authorization: HMAC <base64>` |
| `discord` | Ed25519 (`X-Signature-Ed25519`) |
| `telegram` | `X-Telegram-Bot-Api-Secret-Token` |
| `stripe` | `Stripe-Signature: t=…,v1=…` |
| `shopify` | `X-Shopify-Hmac-SHA256` (base64) |
| `clerk`, `resend` | Svix (Standard Webhooks, `svix-*`) |
| `openai` | Standard Webhooks |
| `supabase` | `Authorization: Bearer` |
| `standard-webhooks` | Standard Webhooks or Svix |
