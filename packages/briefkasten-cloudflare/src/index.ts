/**
 * briefkasten on Cloudflare, as a library: the Worker's handler and its Durable Object classes,
 * for a Worker of one's own. This package's `wrangler.toml` deploys `worker.ts`; the README and
 * https://briefkasten.fabrik.computer/docs/self-hosting list the steps.
 */
export { Directory, TenantObject } from "./objects";
export { BUNDLED, bundledAdapters } from "./adapters";
export { INSTANCE, OBJECT_HEADER } from "./tenant";
export { createWorker } from "./worker";
export type { WorkerHandler, WorkerOptions } from "./worker";
export type { Env } from "./runtime";
