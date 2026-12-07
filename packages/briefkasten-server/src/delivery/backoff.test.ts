import { describe, expect, it } from "vitest";
import { retryDelayMs } from "./backoff";

describe("retryDelayMs", () => {
  const exponential = { kind: "exponential", initialSeconds: 5, maxSeconds: 600 } as const;

  it("doubles from the initial wait up to the maximum", () => {
    expect(retryDelayMs(exponential, 1)).toBe(5000);
    expect(retryDelayMs(exponential, 2)).toBe(10_000);
    expect(retryDelayMs(exponential, 3)).toBe(20_000);
    expect(retryDelayMs(exponential, 20)).toBe(600_000);
    expect(retryDelayMs(exponential, 0)).toBe(5000);
  });

  it("waits the same each time when fixed", () => {
    const fixed = { kind: "fixed", initialSeconds: 1, maxSeconds: 60 } as const;
    expect(retryDelayMs(fixed, 1)).toBe(1000);
    expect(retryDelayMs(fixed, 7)).toBe(1000);
  });

  it("takes a receipt's retryIn, capped at the maximum", () => {
    expect(retryDelayMs(exponential, 1, 120)).toBe(120_000);
    expect(retryDelayMs(exponential, 1, 10_000)).toBe(600_000);
    expect(retryDelayMs(exponential, 1, 0)).toBe(0);
  });
});
