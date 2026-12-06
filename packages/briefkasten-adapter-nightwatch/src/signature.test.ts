import { describe, expect, it } from "vitest";
import { signatureOf, signaturesEqual } from "./signature";

describe("signatures", () => {
  it("are HMAC-SHA256 of the raw body in lowercase hex, the form PHP's hash_hmac gives", () => {
    const raw = new TextEncoder().encode("The quick brown fox jumps over the lazy dog");
    // The RFC-style test vector PHP's hash_hmac('sha256', …, 'key') gives.
    expect(signatureOf("key", raw)).toBe(
      "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
    );
    expect(signatureOf("other", raw)).not.toBe(signatureOf("key", raw));
  });

  it("compare in constant time and refuse a length mismatch", () => {
    expect(signaturesEqual("abc", "abc")).toBe(true);
    expect(signaturesEqual("abc", "abd")).toBe(false);
    expect(signaturesEqual("abc", "abcd")).toBe(false);
  });
});
