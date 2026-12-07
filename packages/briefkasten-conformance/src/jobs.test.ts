import { describe, expect, it } from "vitest";
import { DEFAULT_JOBS, Lanes, conformanceJobs } from "./jobs";

describe("conformanceJobs", () => {
  it("takes BRIEFKASTEN_CONFORMANCE_JOBS, else the default, and refuses what is no count", () => {
    expect(conformanceJobs(undefined)).toBe(DEFAULT_JOBS);
    expect(conformanceJobs("")).toBe(DEFAULT_JOBS);
    expect(conformanceJobs("64")).toBe(64);
    expect(() => conformanceJobs("0")).toThrow("positive whole number");
    expect(() => conformanceJobs("many")).toThrow("positive whole number");
  });
});

/** A run's work: a moment of waiting. */
function step(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe("Lanes", () => {
  it("runs serial runs together with no other, and parallel ones together with no serial one", async () => {
    const lanes = new Lanes();
    const log: string[] = [];
    const work = (name: string) => async (): Promise<string> => {
      log.push(`+${name}`);
      await step();
      log.push(`-${name}`);
      return name;
    };
    const runs = [
      lanes.run(false, work("p1")),
      lanes.run(true, work("s1")),
      lanes.run(false, work("p2")),
      lanes.run(true, work("s2")),
    ];
    expect(await Promise.all(runs)).toEqual(["p1", "s1", "p2", "s2"]);
    // p1 first; s1 waits for it and keeps p2 out; s2 joins s1; p2 last.
    expect(log).toEqual(["+p1", "-p1", "+s1", "+s2", "-s1", "-s2", "+p2", "-p2"]);
  });

  it("frees its lane when a run fails", async () => {
    const lanes = new Lanes();
    await expect(lanes.run(true, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(await lanes.run(false, () => Promise.resolve(1))).toBe(1);
  });
});
