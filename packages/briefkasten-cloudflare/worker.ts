/**
 * The Worker's entry, `main` in `wrangler.toml`. The runtime reads the handler from the entry's
 * default export, so this file outside `src/` gives it one; the parts are in `src/entry.ts`.
 */
export { Directory, TenantObject, worker as default } from "./src/entry";
