import { chmod, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { configDir, readJson, writeJson } from "./files";

/**
 * What a sign-in leaves behind, per target URL, in `credentials.json` (mode 600): an access
 * token, and the refresh token that renews it.
 */

export const Credential = z.object({
  access_token: z.string().min(1),
  /** Epoch milliseconds; absent for a token given with `--token`, which does not expire here. */
  expires_at: z.number().optional(),
  refresh_token: z.string().min(1).optional(),
  tenant: z.string().nullable().optional(),
  email: z.string().optional(),
});
export type Credential = z.infer<typeof Credential>;

const File = z.record(z.string(), Credential);
const MODE = 0o600;
/** The permission bits of a mode. */
const PERMISSIONS = 0o777;

export interface CredentialStore {
  get(url: string): Promise<Credential | undefined>;
  set(url: string, credential: Credential): Promise<void>;
  delete(url: string): Promise<void>;
}

export function credentialsPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  return join(configDir(env, home), "credentials.json");
}

/** The credentials file. A file readable by others is made private again when it is read. */
export function credentialStore(path: string): CredentialStore {
  async function all(): Promise<Record<string, Credential>> {
    const value = await readJson(path);
    if (value === undefined) {
      return {};
    }
    const mode = (await stat(path)).mode & PERMISSIONS;
    if (mode !== MODE) {
      await chmod(path, MODE);
    }
    const parsed = File.safeParse(value);
    return parsed.success ? parsed.data : {};
  }
  return {
    async get(url) {
      return (await all())[url];
    },
    async set(url, credential) {
      await writeJson(path, { ...(await all()), [url]: credential }, MODE);
    },
    async delete(url) {
      const rest = Object.fromEntries(Object.entries(await all()).filter(([key]) => key !== url));
      await writeJson(path, rest, MODE);
    },
  };
}
