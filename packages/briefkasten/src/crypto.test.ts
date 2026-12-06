import { describe, expect, it } from "vitest";
import {
  base62Token,
  canonicalJson,
  constantTimeEqual,
  eventId,
  fromBase64Url,
  randomBytes,
  randomToken,
  sha256Hex,
  sourceSecret,
  toBase64Url,
  toHex,
  userCode,
  verifyEd25519,
} from "./crypto";

const fixed =
  (value: number) =>
  (size: number): Uint8Array =>
    new Uint8Array(size).fill(value);

describe("encodings", () => {
  it("writes hex and round-trips base64url without padding", () => {
    expect(toHex(new Uint8Array([0, 15, 255]))).toBe("000fff");
    const bytes = new Uint8Array([251, 255, 191, 1]);
    const text = toBase64Url(bytes);
    expect(text).not.toMatch(/[+/=]/);
    expect([...fromBase64Url(text)]).toEqual([...bytes]);
  });
});

describe("sha256Hex", () => {
  it("hashes a text", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("random values", () => {
  it("makes a prefixed token from the given randomness", () => {
    expect(randomToken("bk", fixed(0))).toBe(`bk_${toBase64Url(new Uint8Array(32))}`);
  });

  it("makes a token of 40 base62 characters, drawing again for bytes that would skew it", () => {
    expect(base62Token("bk_sub", fixed(0))).toBe(`bk_sub_${"0".repeat(40)}`);
    expect(base62Token("bk_pat", fixed(61))).toBe(`bk_pat_${"z".repeat(40)}`);
    // 250 is over the last whole multiple of 62, so those bytes are drawn again.
    let calls = 0;
    const skewed = (size: number): Uint8Array => {
      calls += 1;
      return new Uint8Array(size).fill(calls === 1 ? 250 : 63);
    };
    expect(base62Token("bk_sub", skewed)).toBe(`bk_sub_${"1".repeat(40)}`);
    expect(calls).toBe(2);
    expect(base62Token("bk_sub", randomBytes)).toMatch(/^bk_sub_[0-9A-Za-z]{40}$/);
  });

  it("makes a source secret a Standard Webhooks one: whsec_ and base64 of 32 bytes", () => {
    expect(sourceSecret(fixed(0))).toBe(`whsec_${btoa("\0".repeat(32))}`);
    expect(sourceSecret(randomBytes)).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
  });

  it("takes the platform's random bytes", () => {
    expect(randomBytes(8)).toHaveLength(8);
  });

  it("makes time-ordered event ids", () => {
    const early = eventId(1000, fixed(255));
    const late = eventId(2000, fixed(0));
    expect(early < late).toBe(true);
    expect(early).toMatch(/^[0-9a-f]{32}$/);
  });

  it("makes a short code in two halves", () => {
    expect(userCode(fixed(0))).toBe("AAAA-AAAA");
    expect(userCode(randomBytes)).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  });
});

describe("constantTimeEqual", () => {
  it("tells equal from different texts", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("abcd", "abc")).toBe(false);
  });
});

describe("canonicalJson", () => {
  it("sorts keys, drops undefined and keeps arrays in order", () => {
    expect(canonicalJson({ b: 1, a: [3, { d: null, c: "x" }], u: undefined })).toBe(
      '{"a":[3,{"c":"x","d":null}],"b":1}',
    );
    expect(canonicalJson("x")).toBe('"x"');
    expect(canonicalJson({ a: 1, aa: 2 })).toBe('{"a":1,"aa":2}');
    expect(canonicalJson({ aa: 2, a: 1 })).toBe('{"a":1,"aa":2}');
  });
});

describe("verifyEd25519", () => {
  it("verifies a real signature and refuses a wrong one or a bad key", async () => {
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    if (!("privateKey" in pair)) {
      throw new Error("no key pair");
    }
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const publicKey = toBase64Url(raw);
    const signature = toBase64Url(
      new Uint8Array(
        await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode("hi")),
      ),
    );
    expect(await verifyEd25519(publicKey, "hi", signature)).toBe(true);
    expect(await verifyEd25519(publicKey, "ho", signature)).toBe(false);
    expect(await verifyEd25519("AAAA", "hi", signature)).toBe(false);
  });
});
