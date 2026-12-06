/**
 * The cryptography the gateway needs, on WebCrypto only, so it runs the same on Node and on a
 * Cloudflare Worker.
 */

const HEX = 16;
const BYTE = 2;
const TOKEN_BYTES = 32;

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(HEX).padStart(BYTE, "0")).join("");
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** SHA-256 of a text, in lower-case hex: how tokens are kept. */
export async function sha256Hex(text: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text))));
}

/** A new random secret or token, `prefix_` and 32 random bytes in base64url. */
export function randomToken(prefix: string, random: (size: number) => Uint8Array): string {
  return `${prefix}_${toBase64Url(random(TOKEN_BYTES))}`;
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE62_LENGTH = 40;
/** The largest multiple of 62 a byte reaches: bytes from it up are drawn again, so each is uniform. */
const BASE62_LIMIT = 248;

/**
 * A token as the hosted service makes it: `prefix_` and 40 base62 characters (`bk_sub_…` for a
 * subscriber, `bk_pat_…` for a management token), so a token reads the same wherever it was made.
 */
export function base62Token(prefix: string, random: (size: number) => Uint8Array): string {
  let text = "";
  while (text.length < BASE62_LENGTH) {
    for (const byte of random(BASE62_LENGTH)) {
      if (byte < BASE62_LIMIT && text.length < BASE62_LENGTH) {
        text += BASE62.charAt(byte % BASE62.length);
      }
    }
  }
  return `${prefix}_${text}`;
}

/**
 * A source's signing secret: `whsec_` and 32 random bytes in standard base64, a Standard Webhooks
 * secret. Every provider takes it as text; one that signs Standard Webhooks (PostHog) decodes it.
 */
export function sourceSecret(random: (size: number) => Uint8Array): string {
  let binary = "";
  for (const byte of random(TOKEN_BYTES)) {
    binary += String.fromCharCode(byte);
  }
  return `whsec_${btoa(binary)}`;
}

/** The platform's random bytes. */
export function randomBytes(size: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(size));
}

/** Compares two texts in time that depends only on their lengths. */
export function constantTimeEqual(left: string, right: string): boolean {
  const a = utf8(left);
  const b = utf8(right);
  let diff = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

/** JSON with sorted keys and no whitespace: what a signature covers. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return `[${items.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value)
    .filter(([, each]) => each !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonicalJson(each)}`).join(",")}}`;
}

/** Verifies an Ed25519 signature (base64url) with a raw public key (base64url). */
export async function verifyEd25519(
  publicKey: string,
  message: string,
  signature: string,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      fromBase64Url(publicKey),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("Ed25519", key, fromBase64Url(signature), utf8(message));
  } catch {
    return false;
  }
}

/** A time-ordered event id: the time in hex, then random bytes, so ids sort by arrival. */
export function eventId(now: number, random: (size: number) => Uint8Array): string {
  const RANDOM_BYTES = 10;
  const TIME_DIGITS = 12;
  return `${now.toString(HEX).padStart(TIME_DIGITS, "0")}${toHex(random(RANDOM_BYTES))}`;
}

/** A short code a person types, e.g. `XSU1-SI2A`: no 0/O or 1/I to confuse. */
export function userCode(random: (size: number) => Uint8Array): string {
  const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const LENGTH = 8;
  const HALF = 4;
  const chars = [...random(LENGTH)].map((byte) => ALPHABET.charAt(byte % ALPHABET.length));
  return `${chars.slice(0, HALF).join("")}-${chars.slice(HALF).join("")}`;
}
