import { describe, expect, it } from "vitest";
import { pick } from "./strategies";

const three = [
  { instance: "a", inFlight: 2 },
  { instance: "b", inFlight: 0 },
  { instance: "c", inFlight: 1 },
];
const never = (): Uint8Array => new Uint8Array(2);

describe("pick", () => {
  it("has nobody to pick without candidates", () => {
    expect(pick("round-robin", [], 4, never)).toEqual({ instance: undefined, next: 4 });
  });

  it("goes round the candidates in order", () => {
    expect(pick("round-robin", three, 0, never)).toEqual({ instance: "a", next: 1 });
    expect(pick("round-robin", three, 1, never)).toEqual({ instance: "b", next: 2 });
    expect(pick("round-robin", three, 5, never)).toEqual({ instance: "c", next: 6 });
  });

  it("takes the least busy, ties broken by round-robin", () => {
    expect(pick("least-busy", three, 0, never).instance).toBe("b");
    const tied = [
      { instance: "a", inFlight: 1 },
      { instance: "b", inFlight: 1 },
    ];
    expect(pick("least-busy", tied, 1, never).instance).toBe("b");
  });

  it("picks at random from the runtime's bytes", () => {
    expect(pick("random", three, 0, () => Uint8Array.from([0, 4])).instance).toBe("b");
    expect(pick("random", three, 0, () => Uint8Array.from([1, 0])).instance).toBe("b");
    expect(pick("random", three, 3, () => new Uint8Array(0))).toEqual({ instance: "a", next: 3 });
  });
});
