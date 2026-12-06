import { describe, expect, it } from "vitest";
import {
  DEFAULT_GRACE_SECONDS,
  MAX_GRACE_SECONDS,
  MIN_SECRET_LENGTH,
  liveSecrets,
  newSecret,
  rotatedSecrets,
  secretsOf,
  signingSecret,
} from "./secrets";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const bytes = (size: number): Uint8Array => new Uint8Array(size).fill(0xab);

describe("live secrets", () => {
  const secrets = [
    { value: "new", expiresAt: null },
    { value: "rotating", expiresAt: "2026-12-06T13:00:00.000Z" },
    { value: "gone", expiresAt: "2026-12-06T11:00:00.000Z" },
  ];

  it("are the ones that have not expired, newest first", () => {
    expect(liveSecrets(secrets, NOW)).toEqual(["new", "rotating"]);
    expect(signingSecret(secrets, NOW)).toBe("new");
    expect(signingSecret(secrets.slice(2), NOW)).toBeUndefined();
  });
});

describe("rotation", () => {
  it("puts the new secret first and gives the others the grace window", () => {
    const rotated = rotatedSecrets(
      [
        { value: "a", expiresAt: null },
        { value: "b", expiresAt: "2026-12-06T12:30:00.000Z" },
        { value: "c", expiresAt: "2026-12-06T11:00:00.000Z" },
      ],
      "fresh",
      3600,
      NOW,
    );
    expect(rotated).toEqual([
      { value: "fresh", expiresAt: null },
      { value: "a", expiresAt: "2026-12-06T13:00:00.000Z" },
      { value: "b", expiresAt: "2026-12-06T12:30:00.000Z" },
    ]);
  });

  it("drops the others at once with a grace of 0", () => {
    expect(rotatedSecrets([{ value: "a", expiresAt: null }], "fresh", 0, NOW)).toEqual([
      { value: "fresh", expiresAt: null },
    ]);
  });

  it("has a default of a day, at most thirty days, and a minimum secret length", () => {
    expect(DEFAULT_GRACE_SECONDS).toBe(86_400);
    expect(MAX_GRACE_SECONDS).toBe(2_592_000);
    expect(MIN_SECRET_LENGTH).toBe(16);
  });
});

describe("new secrets", () => {
  it("come in the format an adapter asks for", () => {
    expect(newSecret(bytes, "whsec")).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(newSecret(bytes, "base64")).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(newSecret(bytes, "hex")).toBe("ab".repeat(32));
    expect(newSecret(bytes, "token")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("a config's secrets", () => {
  it("are kept newest first, one being rotated out with its expiry", () => {
    expect(
      secretsOf("hook", ["new", { value: "old", expiresAt: "2026-12-07T00:00:00.000Z" }]),
    ).toEqual([
      { value: "new", expiresAt: null },
      { value: "old", expiresAt: "2026-12-07T00:00:00.000Z" },
    ]);
  });

  it("refuses none, and an unset one", () => {
    expect(() => secretsOf("hook", [])).toThrow("the hook source needs a secret");
    expect(() => secretsOf("hook", [undefined])).toThrow("is its environment variable set?");
    expect(() => secretsOf("hook", [""])).toThrow("is its environment variable set?");
  });
});
