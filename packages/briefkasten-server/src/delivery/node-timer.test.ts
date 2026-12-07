import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeTimer } from "./node-timer";

afterEach(() => {
  vi.useRealTimers();
});

describe("nodeTimer", () => {
  it("keeps one timeout to the earliest deadline, and ticks then", async () => {
    vi.useFakeTimers();
    let now = 0;
    let ticks = 0;
    const timer = nodeTimer(
      () => now,
      () => {
        ticks += 1;
        return Promise.resolve();
      },
    );
    timer.wakeAt(1000);
    timer.wakeAt(5000);
    timer.wakeAt(500);
    now = 400;
    await vi.advanceTimersByTimeAsync(500);
    expect(ticks).toBe(1);
    timer.wakeAt(-10);
    await vi.advanceTimersByTimeAsync(0);
    expect(ticks).toBe(2);
    timer.wakeAt(Number.MAX_SAFE_INTEGER);
    timer.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ticks).toBe(2);
  });
});
