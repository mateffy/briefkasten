import { describe, expect, it } from "vitest";
import {
  MIN_WHSEC_BYTES,
  decode,
  digest,
  encode,
  hashName,
  hmac,
  keyBytes,
  pemBytes,
} from "./codec";

const bytes = Uint8Array.from([0xfb, 0xff, 0x00, 0x10]);

describe("encodings", () => {
  it("write and read hex, base64 and base64url", () => {
    expect(encode(bytes, "hex")).toBe("fbff0010");
    expect(encode(bytes, "base64")).toBe("+/8AEA==");
    expect(encode(bytes, "base64url")).toBe("-_8AEA");
    for (const encoding of ["hex", "base64", "base64url"] as const) {
      expect([...(decode(encode(bytes, encoding), encoding) ?? [])]).toEqual([...bytes]);
    }
  });

  it("refuse text not written in the encoding", () => {
    expect(decode("abc", "hex")).toBeUndefined();
    expect(decode("", "hex")).toHaveLength(0);
    expect(decode("zz", "hex")).toBeUndefined();
    expect(decode("a-b", "base64")).toBeUndefined();
    expect(decode("a+b", "base64url")).toBeUndefined();
    expect(decode("abcde", "base64")).toBeUndefined();
  });
});

describe("keys", () => {
  it("are a secret's UTF-8, base64, hex, or a Standard Webhooks key", () => {
    expect(new TextDecoder().decode(keyBytes("s3cret", "utf8"))).toBe("s3cret");
    expect([...(keyBytes("+/8AEA==", "base64") ?? [])]).toEqual([...bytes]);
    expect([...(keyBytes("fbff0010", "hex") ?? [])]).toEqual([...bytes]);
    const key = btoa("k".repeat(MIN_WHSEC_BYTES));
    expect(keyBytes(`whsec_${key}`, "whsec")).toHaveLength(MIN_WHSEC_BYTES);
    expect(keyBytes(key, "whsec")).toHaveLength(MIN_WHSEC_BYTES);
    expect(keyBytes("whsec_c2hvcnQ=", "whsec")).toBeUndefined();
    expect(keyBytes("whsec_not base64!", "whsec")).toBeUndefined();
  });

  it("sign with an HMAC and hash with a digest", async () => {
    const key = new TextEncoder().encode("key");
    const message = new TextEncoder().encode("The quick brown fox jumps over the lazy dog");
    expect(encode(await hmac("sha256", key, message), "hex")).toBe(
      "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
    );
    expect(encode(await hmac("sha1", key, message), "hex")).toBe(
      "de7c9b85b8b78aa6bc8a7a36f70a90701c9db4d9",
    );
    expect(encode(await digest("sha256", new TextEncoder().encode("abc")), "hex")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(hashName("sha512")).toBe("SHA-512");
  });

  it("read a PEM block's body", () => {
    expect([
      ...(pemBytes("-----BEGIN PUBLIC KEY-----\n+/8A\nEA==\n-----END PUBLIC KEY-----") ?? []),
    ]).toEqual([...bytes]);
    expect(pemBytes("-----BEGIN PUBLIC KEY-----\n-----END PUBLIC KEY-----")).toBeUndefined();
  });
});
