import { describe, expect, it } from "vitest";
import { fnv1a64, ownerOf } from "./rendezvous";

describe("rendezvous hashing", () => {
  it("hashes with FNV-1a 64", () => {
    expect(fnv1a64("")).toBe(0xcbf2_9ce4_8422_2325n);
    expect(fnv1a64("a")).toBe(0xaf63_dc4c_8601_ec8cn);
  });

  it("has no owner without instances", () => {
    expect(ownerOf("key", [])).toBeUndefined();
  });

  it("gives a key the same owner whatever the order of the instances", () => {
    const owner = ownerOf("octo/repo:pull:1", ["a", "b", "c"]);
    expect(ownerOf("octo/repo:pull:1", ["c", "a", "b"])).toBe(owner);
  });

  it("moves only the keys of an instance that leaves, and about 1/n to one that joins", () => {
    const keys = Array.from({ length: 3000 }, (_, index) => `key-${index}`);
    const before = new Map(keys.map((key) => [key, ownerOf(key, ["a", "b", "c"])]));
    const left = new Map(keys.map((key) => [key, ownerOf(key, ["a", "c"])]));
    for (const key of keys) {
      if (before.get(key) !== "b") {
        expect(left.get(key)).toBe(before.get(key));
      }
    }
    const joined = keys.filter((key) => ownerOf(key, ["a", "b", "c", "d"]) !== before.get(key));
    expect(joined.every((key) => ownerOf(key, ["a", "b", "c", "d"]) === "d")).toBe(true);
    expect(joined.length / keys.length).toBeGreaterThan(0.2);
    expect(joined.length / keys.length).toBeLessThan(0.3);
  });

  it("breaks a tie by the smaller instance", () => {
    expect(ownerOf("k", ["x", "x"])).toBe("x");
  });
});
