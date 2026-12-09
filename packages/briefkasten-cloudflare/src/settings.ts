import {
  BriefkastenError,
  ConfigDocument,
  DEFAULT_MAX_BODY_BYTES,
  settingsOf,
  type SecretResolver,
  type Settings,
} from "briefkasten";
import type { Env } from "./runtime";

/**
 * The instance settings of the Cloudflare runtime: a `multi` instance whose tenants a control
 * plane pushes, configured by the Worker's vars and secrets. The secrets port is the Worker's
 * environment: a `{ $env }` reference reads a var or a secret; nothing writes one.
 */

const DEFAULT_KEY_ID = "k1";
const ADMIN = "admin";

/** Reads `{ $env: NAME }` from the Worker's environment. */
export function envSecrets(env: Env): SecretResolver {
  return (value, where) => {
    if (typeof value === "string") {
      return Promise.resolve(value);
    }
    const name = "$env" in value ? value.$env : undefined;
    const found: unknown = name === undefined ? undefined : Reflect.get(env, name);
    if (typeof found !== "string" || found === "") {
      return Promise.reject(
        new BriefkastenError(
          "unavailable",
          `${where}: set it as a Worker secret (wrangler secret put)`,
        ),
      );
    }
    return Promise.resolve(found);
  };
}

/** The control plane's verification keys by id: the current one and, while rotating, the next. */
export function verifyKeys(env: Env): Record<string, string> {
  const keys: Record<string, string> = {};
  if (env.CONFIG_VERIFY_KEY !== undefined && env.CONFIG_VERIFY_KEY !== "") {
    keys[env.CONFIG_VERIFY_KEY_ID ?? DEFAULT_KEY_ID] = env.CONFIG_VERIFY_KEY;
  }
  if (env.CONFIG_VERIFY_KEY_NEXT !== undefined && env.CONFIG_VERIFY_KEY_NEXT !== "") {
    keys[env.CONFIG_VERIFY_KEY_NEXT_ID ?? `${DEFAULT_KEY_ID}-next`] = env.CONFIG_VERIFY_KEY_NEXT;
  }
  return keys;
}

/** The largest hook body the Worker takes. */
export function maxBodyBytes(env: Env): number {
  const parsed = Number(env.MAX_BODY_BYTES);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_BODY_BYTES;
}

export function settingsOfEnv(env: Env): Promise<Settings> {
  const keys = verifyKeys(env);
  const document = ConfigDocument.parse({
    mode: "multi",
    server: env.PUBLIC_URL === undefined ? {} : { publicUrl: env.PUBLIC_URL },
    maxBodyBytes: maxBodyBytes(env),
    ...(Object.keys(keys).length === 0 ? {} : { controlPlane: { keys } }),
    ...(env.ADMIN_TOKEN === undefined || env.ADMIN_TOKEN === ""
      ? {}
      : { tokens: { [ADMIN]: { scope: "admin", token: { $env: "ADMIN_TOKEN" } } } }),
    ...(env.ENDPOINT_SIGNING_KEY === undefined || env.ENDPOINT_SIGNING_KEY === ""
      ? {}
      : { endpoints: { signingKey: { $env: "ENDPOINT_SIGNING_KEY" } } }),
  });
  return settingsOf(document, envSecrets(env));
}
