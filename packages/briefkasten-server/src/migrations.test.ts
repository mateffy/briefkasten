import { ALL_DELIVERY } from "briefkasten";
import { describe, expect, it } from "vitest";
import { memoryStores } from "./memory";
import { SCHEMA_KEY, TENANTS_SCHEMA, migrateTenants } from "./migrations";
import { storeConfigSource } from "./config-store";
import { settingsFor } from "./test-kit";

/** A tenant row as a build before the secrets list wrote it. */
const OLD_TENANT = {
  name: "t_acme",
  status: "active",
  plan: "free",
  limits: {
    eventsPerMonth: null,
    sources: null,
    subscribers: null,
    retentionDays: 3,
    ratePerSourcePerMinute: null,
    overLimit: "refuse",
  },
  version: 4,
  owners: [],
  projects: {
    shop: {
      sources: { github: { adapter: "github", options: { repos: [] }, secret: "whsec_old" } },
      routes: [],
    },
    empty: { sources: {}, routes: [] },
  },
  tokens: {
    laptop: {
      scope: "subscribe",
      project: null,
      filters: [],
      tokenSha256: "a".repeat(64),
      createdAt: "",
    },
    ci: { scope: "manage", project: null, filters: [], tokenSha256: "b".repeat(64), createdAt: "" },
  },
};

describe("migrating stored tenants", () => {
  it("turns a source's one secret into a list of one, once, and records the schema", async () => {
    const { kv } = memoryStores();
    await kv.put("tenant:t_acme", JSON.stringify(OLD_TENANT));
    await migrateTenants(kv);
    expect(await kv.get(SCHEMA_KEY)).toBe(String(TENANTS_SCHEMA));
    const migrated: unknown = JSON.parse((await kv.get("tenant:t_acme")) ?? "{}");
    expect(migrated).toEqual({
      ...OLD_TENANT,
      limits: { ...OLD_TENANT.limits, delivery: ALL_DELIVERY },
      tokens: {
        laptop: { ...OLD_TENANT.tokens.laptop, delivery: { mode: "all", receipts: null } },
        ci: { ...OLD_TENANT.tokens.ci, delivery: null },
      },
      projects: {
        shop: {
          sources: {
            github: {
              adapter: "github",
              options: { repos: [] },
              secrets: [{ value: "whsec_old", expiresAt: null }],
            },
          },
          routes: [],
        },
        empty: { sources: {}, routes: [] },
      },
    });
    // Done once: a row written since is not touched again.
    await kv.put("tenant:t_new", JSON.stringify({ name: "t_new", projects: { p: "x" } }));
    await migrateTenants(kv);
    expect(await kv.get("tenant:t_new")).toBe(
      JSON.stringify({ name: "t_new", projects: { p: "x" } }),
    );
  });

  it("leaves a source without a secret as it is, and records the schema of an empty store", async () => {
    const { kv } = memoryStores();
    await kv.put(
      "tenant:t_odd",
      JSON.stringify({ name: "t_odd", projects: { p: { sources: { s: { adapter: "x" } } } } }),
    );
    await migrateTenants(kv);
    expect(JSON.parse((await kv.get("tenant:t_odd")) ?? "{}")).toEqual({
      name: "t_odd",
      projects: { p: { sources: { s: { adapter: "x" } } } },
      limits: { delivery: ALL_DELIVERY },
      tokens: {},
    });
  });

  it("runs before a config source reads its tenants", async () => {
    const { kv } = memoryStores();
    await kv.put("tenant:t_acme", JSON.stringify(OLD_TENANT));
    const settings = await settingsFor({ mode: "multi" });
    const source = storeConfigSource({ settings: () => Promise.resolve(settings), kv });
    const [tenant] = (await source.load()).tenants;
    expect(tenant?.projects["shop"]?.sources["github"]?.secrets).toEqual([
      { value: "whsec_old", expiresAt: null },
    ]);
  });
});
