/**
 * The Worker's parts: the handler and the Durable Object classes, and nothing else. `worker.ts`,
 * next to `wrangler.toml`, hands them to the runtime, which reads the handler from a default export
 * and takes every export of its entry for a handler or a class.
 */
import { Directory, TenantObject } from "./objects";
import { createWorker } from "./worker";

export { Directory, TenantObject };

/** The Worker's handler. */
export const worker = createWorker();
