# @briefkasten/cloudflare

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

Docs: <https://briefkasten.fabrik.computer/docs/self-hosting>

MIT licensed.
