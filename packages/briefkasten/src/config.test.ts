import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "./config";
import { ConfigError } from "./errors";

describe("env", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads a set variable", () => {
    vi.stubEnv("BK_TEST_VALUE", "set");
    expect(env("BK_TEST_VALUE")).toBe("set");
  });

  it("falls back when the variable is missing or empty", () => {
    vi.stubEnv("BK_TEST_VALUE", "");
    expect(env("BK_TEST_VALUE", "fallback")).toBe("fallback");
  });

  it("throws a ConfigError naming the variable", () => {
    vi.stubEnv("BK_TEST_VALUE", "");
    expect(() => env("BK_TEST_VALUE")).toThrow(ConfigError);
    expect(() => env("BK_TEST_VALUE", "")).toThrow(
      "environment variable $BK_TEST_VALUE is required",
    );
  });
});
