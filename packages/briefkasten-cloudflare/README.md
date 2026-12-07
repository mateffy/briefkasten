# @briefkasten/cloudflare

[![npm](https://img.shields.io/npm/v/@briefkasten/cloudflare?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/cloudflare)
[![License: FSL-1.1-MIT](https://img.shields.io/badge/license-FSL--1.1--MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The briefkasten gateway on Cloudflare Workers, with a Durable Object for each tenant.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Self-hosting docs](https://briefkasten.fabrik.computer/docs/self-hosting) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

The [briefkasten](https://www.npmjs.com/package/briefkasten) gateway on Cloudflare Workers, in
`multi` mode: the Worker is the front door, each tenant has its own Durable Object (its events,
config, meter and subscribers' hibernating WebSockets), and a directory object knows which token
belongs to which tenant. Every adapter is bundled.

```bash
npm install @briefkasten/cloudflare
```

Your Worker's entry hands the handler and the Durable Object classes to the runtime:

```ts
// worker.ts
import { Directory, TenantObject, createWorker } from "@briefkasten/cloudflare";

export { Directory, TenantObject };
export default createWorker();
```

```toml
# wrangler.toml
name = "my-briefkasten"
main = "worker.ts"
compatibility_date = "2026-11-01"
compatibility_flags = ["nodejs_compat"]

[vars]
PUBLIC_URL = "https://hooks.example.com"
JURISDICTION = "eu"
CONFIG_VERIFY_KEY_ID = "k1"
MAX_BODY_BYTES = "1048576"

[[durable_objects.bindings]]
name = "TENANTS"
class_name = "TenantObject"

[[durable_objects.bindings]]
name = "DIRECTORY"
class_name = "Directory"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["TenantObject", "Directory"]
```

Set the admin token as a secret (`wrangler secret put ADMIN_TOKEN`) and the control plane's
public key as `CONFIG_VERIFY_KEY`. A `HOOK_LIMITER` rate limit binding and a `USAGE` Analytics
Engine dataset are optional. The `Env` type lists every binding.

```bash
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put CONFIG_VERIFY_KEY
npx wrangler deploy
```

In `multi` mode a tenant's config comes from a control plane: it is pushed to
`PUT /api/v1/tenants/<tenant>/config` with the admin token, signed with Ed25519, and the gateway
verifies it with `CONFIG_VERIFY_KEY`. The management API's writes to projects, sources, routes and
tokens are refused, because the control plane owns them. For one owner without a control plane,
the Node gateway (`briefkasten server`, from `@briefkasten/cli`) is simpler.

## License

This package is licensed under the [Functional Source License, Version 1.1, MIT Future License](LICENSE) (FSL-1.1-MIT), not MIT like the rest of briefkasten.

You may use, copy, modify and run it freely, for yourself or as part of your own product, commercial or not. What you may not do is a "Competing Use": offering it to others as a product or service that substitutes for briefkasten, for example running it as a webhook gateway that you sell as a competitor to briefkasten cloud.

Each version becomes available under the MIT license two years after it is released.

The other briefkasten packages stay MIT. If you want to build your own Cloudflare gateway on `briefkasten` and `@briefkasten/server`, you can; this restriction covers only the code in this package.

Versions of `@briefkasten/cloudflare` up to and including 0.3.2 were published under MIT and keep that license.
