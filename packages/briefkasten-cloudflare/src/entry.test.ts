import { describe, expect, it } from "vitest";
import { Directory, TenantObject, worker } from "./entry";

describe("the Worker's entry", () => {
  it("has the handler and the two object classes, and nothing else", async () => {
    expect(typeof worker.fetch).toBe("function");
    expect(typeof Directory).toBe("function");
    expect(typeof TenantObject).toBe("function");
    expect(Object.keys(await import("./entry")).toSorted()).toEqual([
      "Directory",
      "TenantObject",
      "worker",
    ]);
  });

  it("is what wrangler's main gives the runtime: the handler as the default export", async () => {
    const main = await import("../worker");
    expect(Object.keys(main).toSorted()).toEqual(["Directory", "TenantObject", "default"]);
    expect(main.default).toBe(worker);
    expect(main.Directory).toBe(Directory);
  });
});
