import { fromBase64Url, toBase64Url, toHex } from "../crypto";
import type { Algorithm, Encoding, KeyFormat } from "./schema";

/**
 * Bytes and the texts they are written as, and the HMAC every symmetric scheme signs with, on
 * WebCrypto alone: the same in a Worker, on Node and in a browser.
 */

const HASHES: Readonly<Record<Algorithm, string>> = {
  sha1: "SHA-1",
  sha256: "SHA-256",
  sha512: "SHA-512",
};

/** The WebCrypto name of a hash. */
export function hashName(algorithm: Algorithm): string {
  return HASHES[algorithm];
}

const HEX_PAIR = /^(?:[0-9a-fA-F]{2})*$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64URL = /^[A-Za-z0-9_-]*={0,2}$/;

/** Bytes as hex, base64 or base64url (unpadded). */
export function encode(bytes: Uint8Array, encoding: Encoding): string {
  if (encoding === "hex") {
    return toHex(bytes);
  }
  const url = toBase64Url(bytes);
  if (encoding === "base64url") {
    return url;
  }
  const base64 = url.replaceAll("-", "+").replaceAll("_", "/");
  return base64 + "=".repeat((4 - (base64.length % 4)) % 4);
}

/** Text as bytes in an encoding, or undefined when it is not written in it. */
export function decode(text: string, encoding: Encoding): Uint8Array<ArrayBuffer> | undefined {
  if (encoding === "hex") {
    if (!HEX_PAIR.test(text)) {
      return undefined;
    }
    return Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  }
  const pattern = encoding === "base64" ? BASE64 : BASE64URL;
  if (!pattern.test(text) || text.replace(/=+$/, "").length % 4 === 1) {
    return undefined;
  }
  return fromBase64Url(text.replace(/=+$/, ""));
}

const WHSEC_PREFIX = "whsec_";
/** The fewest bytes a Standard Webhooks key has. */
export const MIN_WHSEC_BYTES = 24;

/** The key a secret stands for, or undefined when it is not written in the format. */
export function keyBytes(secret: string, format: KeyFormat): Uint8Array<ArrayBuffer> | undefined {
  if (format === "utf8") {
    return new TextEncoder().encode(secret);
  }
  if (format === "hex") {
    return decode(secret, "hex");
  }
  if (format === "base64") {
    return decode(secret, "base64");
  }
  const encoded = secret.startsWith(WHSEC_PREFIX) ? secret.slice(WHSEC_PREFIX.length) : secret;
  const key = decode(encoded, "base64");
  return key !== undefined && key.length >= MIN_WHSEC_BYTES ? key : undefined;
}

/** HMAC of a message with a key. */
export async function hmac(
  algorithm: Algorithm,
  key: Uint8Array<ArrayBuffer>,
  message: Uint8Array,
): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: hashName(algorithm) },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, Uint8Array.from(message)));
}

/** A digest of bytes. */
export async function digest(algorithm: Algorithm, message: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(hashName(algorithm), Uint8Array.from(message)));
}

/** The bytes of a PEM block's body (`-----BEGIN …-----`). */
export function pemBytes(pem: string): Uint8Array<ArrayBuffer> | undefined {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  return body === "" ? undefined : decode(body, "base64");
}
