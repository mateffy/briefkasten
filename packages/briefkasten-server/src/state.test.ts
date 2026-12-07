import { adapterRegistry } from "@briefkasten/presets";
import { describe, expect, it } from "vitest";
import { echoAdapter, memoryConfig, settingsFor, tenant, tokenFor } from "./test-kit";
import { Instances, allSources, findSource, hookUrlOf, stateOf, tenantOf } from "./state";

async function state(hookPath?: string) {
  const settings = await settingsFor({
    mode: "personal",
    server: {
      port: 3000,
      publicUrl: "https://h.example/",
      ...(hookPath === undefined ? {} : { hookPath }),
    },
    tokens: {},
  });
  return stateOf(
    await memoryConfig(settings, [
      tenant("default", {
        projects: {
          web: {
            sources: {
              hook: { adapter: "echo", options: {}, secrets: [{ value: "a", expiresAt: null }] },
            },
            routes: [],
          },
          api: {
            sources: {
              other: { adapter: "echo", options: {}, secrets: [{ value: "b", expiresAt: null }] },
            },
            routes: [],
          },
        },
        tokens: {
          watcher: await tokenFor("sub", "subscribe"),
          boss: await tokenFor("boss", "admin"),
        },
      }),
    ]).load(),
  );
}

describe("the gateway's state", () => {
  it("knows tenants' tokens by hash, but never a tenant's admin token", async () => {
    const built = await state();
    expect([...built.tokens.values()]).toEqual([
      {
        kind: "tenant",
        tenant: "default",
        scope: "subscribe",
        name: "watcher",
        project: null,
        filters: [],
      },
    ]);
    const hosted = await settingsFor({
      mode: "multi",
      tokens: { root: { scope: "admin", token: "x" } },
    });
    expect([...stateOf({ settings: hosted, tenants: [] }).tokens.values()]).toEqual([
      { kind: "admin", name: "root" },
    ]);
  });

  it("finds a source by its hook address, with or without the project, and lists every source", async () => {
    const built = await state();
    expect(tenantOf(built, undefined)?.name).toBe("default");
    expect(findSource(built, { project: "web", source: "hook" })?.name).toBe("hook");
    expect(findSource(built, { project: "api", source: "hook" })).toBeUndefined();
    expect(findSource(built, { source: "other" })?.project).toBe("api");
    expect(findSource(built, { tenant: "none", source: "hook" })).toBeUndefined();
    expect(allSources(built).map((ref) => `${ref.project}/${ref.name}`)).toEqual([
      "web/hook",
      "api/other",
    ]);
    const ref = allSources(built)[0];
    expect(ref === undefined ? "" : hookUrlOf(built.settings, ref)).toBe(
      "https://h.example/hooks/web/hook",
    );
    const bare = await settingsFor({ mode: "personal" });
    expect(ref === undefined ? "" : hookUrlOf(bare, ref)).toBe("/hooks/web/hook");
  });
});

describe("Instances", () => {
  it("makes an adapter's instance once, and again when the source changes", async () => {
    const built = await state();
    const instances = new Instances(adapterRegistry([echoAdapter()]), Date.now);
    const [ref] = allSources(built);
    if (ref === undefined) {
      throw new Error("a source");
    }
    const first = await instances.get(ref);
    expect(await instances.get(ref)).toBe(first);
    const changed = await instances.get({
      ...ref,
      source: { ...ref.source, secrets: [{ value: "new", expiresAt: null }] },
    });
    expect(changed).not.toBe(first);
    // A rotated-out secret that expired is no longer one the instance verifies with.
    const expired = await instances.get({
      ...ref,
      source: {
        ...ref.source,
        secrets: [
          { value: "new", expiresAt: null },
          { value: "old", expiresAt: "2000-01-01T00:00:00.000Z" },
        ],
      },
    });
    expect(expired).toBe(changed);
    await expect(instances.adapterOf("echo", { label: 3 })).rejects.toThrow(
      "invalid options for echo",
    );
    await expect(instances.adapterOf("none", {})).rejects.toThrow("unknown adapter none");
  });
});
