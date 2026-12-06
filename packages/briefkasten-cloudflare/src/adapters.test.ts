import { describe, expect, it } from "vitest";
import { BUNDLED, bundledAdapters } from "./adapters";

describe("bundledAdapters", () => {
  it("finds a bundled adapter by id, and nothing else", async () => {
    const registry = bundledAdapters();
    expect((await registry.resolve("github"))?.id).toBe("github");
    expect(await registry.resolve("unknown")).toBeUndefined();
    expect(BUNDLED.map((adapter) => adapter.id)).toEqual([
      "github",
      "linear",
      "nightwatch",
      "posthog",
      "sentry",
      "generic",
    ]);
  });

  it("takes the adapters it is given", async () => {
    const [first] = BUNDLED;
    const registry = bundledAdapters(first === undefined ? [] : [first]);
    expect(await registry.resolve("linear")).toBeUndefined();
  });
});
