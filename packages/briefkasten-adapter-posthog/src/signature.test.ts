import { describe, expect, it } from "vitest";
import { keyOf, signatureOf, signaturesEqual, signedWith } from "./signature";

const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const KEY = Buffer.alloc(32, 7);

describe("secrets", () => {
  it("are base64 of at least 24 bytes, with or without whsec_", () => {
    expect(keyOf(SECRET)).toEqual(KEY);
    expect(keyOf(KEY.toString("base64"))).toEqual(KEY);
    expect(keyOf(`whsec_${Buffer.alloc(23).toString("base64")}`)).toBeUndefined();
    expect(keyOf("whsec_not base64!")).toBeUndefined();
  });
});

describe("signatures", () => {
  it("match the Standard Webhooks reference vector", () => {
    // From the spec's reference libraries: secret, msg id, timestamp, payload and signature.
    const key = keyOf("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw");
    expect(key).toBeDefined();
    expect(
      signatureOf(
        key ?? Buffer.alloc(0),
        "msg_p5jXN8AQM9LWM0D4loKWxJek",
        "1614265330",
        new TextEncoder().encode('{"test": 2432232314}'),
      ),
    ).toBe("g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("compare in constant time, any of several, and only v1", () => {
    expect(signaturesEqual("abc", "abc")).toBe(true);
    expect(signaturesEqual("abc", "abcd")).toBe(false);
    expect(signedWith("v1,old v1,abc", "abc")).toBe(true);
    expect(signedWith("v1,abc v1,old", "abc")).toBe(true);
    expect(signedWith("v2,abc", "abc")).toBe(false);
    expect(signedWith("", "abc")).toBe(false);
  });
});
