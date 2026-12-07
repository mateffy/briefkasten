import { describe, expect, it } from "vitest";
import { ADAPTERS, PRESETS, adapterRegistry, stripe } from "./index";

describe("the built-in adapters", () => {
  it("are the six with packages of their own and every preset here, each id once", () => {
    const ids = ADAPTERS.map((adapter) => adapter.id);
    expect(ids.slice(0, 6)).toEqual([
      "generic",
      "github",
      "linear",
      "nightwatch",
      "posthog",
      "sentry",
    ]);
    expect(ids).toHaveLength(6 + PRESETS.length);
    expect(new Set(ids).size).toBe(ids.length);
    for (const adapter of ADAPTERS) {
      expect(adapter.preset.docs, adapter.id).toMatch(/^https:\/\//);
      expect(adapter.preset.setup.length, adapter.id).toBeGreaterThan(0);
    }
  });

  it("are found and listed by a registry, which takes others too", async () => {
    const registry = adapterRegistry();
    expect(await registry.resolve("stripe")).toBe(stripe);
    expect(await registry.resolve("none")).toBeUndefined();
    expect(await registry.list()).toHaveLength(ADAPTERS.length);
    expect(await adapterRegistry([stripe]).list()).toEqual([stripe]);
  });
});
