import type { Backoff } from "briefkasten";
import { describe, expect, it } from "vitest";
import { retryDelayMs } from "./backoff";

/** Random bytes at their lowest and their highest: a jitter's two ends. */
const low = (size: number): Uint8Array => new Uint8Array(size);
const high = (size: number): Uint8Array => new Uint8Array(size).fill(255);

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

  describe("a schedule", () => {
    const schedule: Backoff = { kind: "schedule", seconds: [5, 300, 1800], jitter: 0.1 };

    it("waits its listed times in turn, then the last one again", () => {
      expect(retryDelayMs(schedule, 1)).toBe(5000);
      expect(retryDelayMs(schedule, 2)).toBe(300_000);
      expect(retryDelayMs(schedule, 3)).toBe(1_800_000);
      expect(retryDelayMs(schedule, 9)).toBe(1_800_000);
      expect(retryDelayMs(schedule, 0)).toBe(5000);
    });

    it("moves each wait by up to its jitter, either way", () => {
      expect(retryDelayMs(schedule, 2, undefined, low)).toBe(270_000);
      expect(retryDelayMs(schedule, 2, undefined, high)).toBe(330_000);
    });

    it("caps a receipt's retryIn at its longest wait", () => {
      expect(retryDelayMs(schedule, 1, 100_000)).toBe(1_800_000);
    });
  });
});
