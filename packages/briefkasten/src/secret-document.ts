import { z } from "zod";
import type { StoredSecret } from "./secrets";

/**
 * Secrets as a config document holds them: a value, or a reference to where it is kept, alone or
 * with the expiry of one being rotated out.
 */

/** A secret: the value, an environment variable, or a key in the secret store. */
export const SecretValue = z.union([
  z.string().min(1),
  z.strictObject({ $env: z.string().min(1) }),
  z.strictObject({ $secret: z.string().min(1) }),
]);
export type SecretValue = z.infer<typeof SecretValue>;

/** One of a source's or an endpoint's secrets in a file: the value, or one being rotated out, with its expiry. */
export const SecretEntry = z.union([
  SecretValue,
  z.strictObject({ value: SecretValue, expiresAt: z.iso.datetime({ offset: true }) }),
]);
export type SecretEntry = z.infer<typeof SecretEntry>;

/** Reads a secret wherever it is kept. */
export type SecretResolver = (value: SecretValue, where: string) => Promise<string>;

/** A secret of a file as it is kept: its value and its expiry. */
export function storedSecretOf(entry: SecretEntry): StoredSecret<SecretValue> {
  return typeof entry === "object" && "value" in entry
    ? { value: entry.value, expiresAt: entry.expiresAt }
    : { value: entry, expiresAt: null };
}

/** A kept secret as a file writes it: the value alone, unless it is being rotated out. */
export function secretEntryOf(secret: StoredSecret<SecretValue>): SecretEntry {
  return secret.expiresAt === null
    ? secret.value
    : { value: secret.value, expiresAt: secret.expiresAt };
}

/** Secrets read wherever they are kept, `where` naming them in an error (`<where>.secrets[i]`). */
export async function resolvedSecrets(
  secrets: readonly StoredSecret<SecretValue>[],
  where: string,
  resolve: SecretResolver,
): Promise<StoredSecret<string>[]> {
  const read: StoredSecret<string>[] = [];
  for (const [index, secret] of secrets.entries()) {
    read.push({
      value: await resolve(secret.value, `${where}.secrets[${index}]`),
      expiresAt: secret.expiresAt,
    });
  }
  return read;
}
