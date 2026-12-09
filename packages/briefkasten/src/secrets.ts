import { ConfigError } from "./errors";
import { toBase64Url, toHex } from "./crypto";
import { newWebhookSecret } from "./standard-webhooks";

/**
 * A source's secrets: a list, newest first. A delivery passes when any live one verifies it, so a
 * secret can be rotated without dropping the deliveries still signed with the old one: rotating
 * puts a new secret first and gives the others a grace window (`expiresAt`), after which they no
 * longer count. A provider that signs with several secrets at once (Stripe, Svix) and this list
 * together make rotation work in either order.
 */

/** One of a source's secrets. `expiresAt` (ISO 8601) is set on one being rotated out. */
export interface StoredSecret<S> {
  readonly value: S;
  readonly expiresAt: string | null;
}

export type SourceSecret = StoredSecret<string>;

/** The fewest characters a secret a person provides may have. */
export const MIN_SECRET_LENGTH = 16;

/** How long a rotated-out secret keeps verifying, by default: a day. */
export const DEFAULT_GRACE_SECONDS = 86_400;

/** The longest grace window a rotation may give: thirty days. */
export const MAX_GRACE_SECONDS = 30 * 86_400;

const MS_PER_SECOND = 1000;
const SECRET_BYTES = 32;

/** The secrets that still verify at `now` (epoch ms), newest first. */
export function liveSecrets(secrets: readonly SourceSecret[], now: number): string[] {
  return secrets
    .filter((secret) => secret.expiresAt === null || Date.parse(secret.expiresAt) > now)
    .map((secret) => secret.value);
}

/** The secret a delivery is signed with: the newest live one. */
export function signingSecret(secrets: readonly SourceSecret[], now: number): string | undefined {
  return liveSecrets(secrets, now)[0];
}

/**
 * The list after a rotation to `fresh`: it comes first, and every other live secret expires
 * `graceSeconds` from now (or when it already would, if sooner). Expired ones are dropped, and a
 * grace of 0 drops the others at once.
 */
export function rotatedSecrets<S>(
  secrets: readonly StoredSecret<S>[],
  fresh: S,
  graceSeconds: number,
  now: number,
): StoredSecret<S>[] {
  const until = now + graceSeconds * MS_PER_SECOND;
  const kept = secrets.flatMap((secret): StoredSecret<S>[] => {
    const expires =
      secret.expiresAt === null ? until : Math.min(Date.parse(secret.expiresAt), until);
    return expires > now
      ? [{ value: secret.value, expiresAt: new Date(expires).toISOString() }]
      : [];
  });
  return [{ value: fresh, expiresAt: null }, ...kept];
}

/**
 * The shape a source's secret is made in: `whsec` (Standard Webhooks: `whsec_` and the base64 of
 * 32 random bytes), `token` (base64url, which every token header takes, Telegram's too), `hex`,
 * or `base64`.
 */
export type SecretFormat = "token" | "whsec" | "base64" | "hex";

/** A new secret in the given format. */
export function newSecret(random: (size: number) => Uint8Array, format: SecretFormat): string {
  if (format === "whsec") {
    return newWebhookSecret(random);
  }
  const bytes = random(SECRET_BYTES);
  if (format === "hex") {
    return toHex(bytes);
  }
  if (format === "token") {
    return toBase64Url(bytes);
  }
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/** A secret as a TypeScript config gives it: the value (from `env(...)`), or one being rotated out. */
export type SecretInput =
  | string
  | undefined
  | { readonly value: string | undefined; readonly expiresAt: string };

/**
 * A config's secrets as the source keeps them. Refuses a list with none, and a secret that is
 * unset (an environment variable nobody set).
 */
export function secretsOf(source: string, inputs: readonly SecretInput[]): SourceSecret[] {
  if (inputs.length === 0) {
    throw new ConfigError(`the ${source} source needs a secret: give it secrets: [env("…")]`);
  }
  return inputs.map((input) => {
    const value = typeof input === "object" ? input.value : input;
    if (value === undefined || value === "") {
      throw new ConfigError(
        `the ${source} source needs a secret: is its environment variable set?`,
      );
    }
    return { value, expiresAt: typeof input === "object" ? input.expiresAt : null };
  });
}
