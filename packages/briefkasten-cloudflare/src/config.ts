import {
  BriefkastenError,
  type ConfigSource,
  type KeyValueStore,
  type Settings,
} from "briefkasten";
import { storeConfigSource } from "@briefkasten/server";

/**
 * A tenant's config on Cloudflare: the signed desired config the control plane pushes
 * (`PUT /api/v1/tenants/:tenant/config`), verified by the gateway and kept in the tenant's
 * object, so the object keeps routing while the control plane is away. The control plane owns
 * it: the management API's writes to projects, sources, routes and tokens are refused here.
 */

export const READ_ONLY = "this instance's tenants come from its control plane: change them there";

export function pushedConfigSource(options: {
  readonly settings: () => Promise<Settings>;
  readonly kv: KeyValueStore;
}): ConfigSource {
  return {
    ...storeConfigSource(options),
    readOnly: () => Promise.resolve(READ_ONLY),
    apply: () => Promise.reject(new BriefkastenError("read_only", READ_ONLY)),
  };
}
