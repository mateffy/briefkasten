import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { configDir, readJson, writeJson } from "./files";

/**
 * A sign-in that waits for its next step, kept between runs (`login.json`, mode 600), so an
 * emailed code or a second factor can be given in a later run: `briefkasten login <email>
 * --no-wait` mails the code and keeps the sign-in's id, `briefkasten login --code <code>`
 * finishes it. One sign-in waits at a time; a new one replaces it, as the instance voids the
 * earlier code too.
 */

export const PendingLogin = z.discriminatedUnion("step", [
  z.object({
    step: z.literal("code"),
    url: z.string().min(1),
    email: z.string().min(1),
    login_id: z.string().min(1),
    /** Epoch milliseconds: when the instance stops taking the code. */
    expires_at: z.number(),
  }),
  z.object({
    step: z.literal("mfa"),
    url: z.string().min(1),
    email: z.string().min(1),
    mfa_token: z.string().min(1),
    expires_at: z.number(),
  }),
]);
export type PendingLogin = z.infer<typeof PendingLogin>;

const MODE = 0o600;

export interface PendingStore {
  get(): Promise<PendingLogin | undefined>;
  set(pending: PendingLogin): Promise<void>;
  clear(): Promise<void>;
}

export function pendingPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  return join(configDir(env, home), "login.json");
}

/** The waiting sign-in in its file; a file that does not read as one is no sign-in. */
export function pendingStore(path: string): PendingStore {
  return {
    async get() {
      const parsed = PendingLogin.safeParse(await readJson(path).catch(() => undefined));
      return parsed.success ? parsed.data : undefined;
    },
    set: (pending) => writeJson(path, pending, MODE),
    clear: () => rm(path, { force: true }),
  };
}
