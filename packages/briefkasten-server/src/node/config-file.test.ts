import { PUSH_DELIVERY, type SecretStore, type Token } from "briefkasten";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  configDirectory,
  configFile,
  documentConfigSource,
  secretKey,
  secretResolver,
  writeAtomic,
} from "./config-file";

function directory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "briefkasten-config-"));
}

function memorySecrets(
  initial: Record<string, string> = {},
): SecretStore & { readonly values: Record<string, string> } {
  const values = { ...initial };
  return {
    values,
    get: (key) => Promise.resolve(values[key]),
    put: (key, value) => {
      values[key] = value;
      return Promise.resolve();
    },
    delete: (key) => {
      delete values[key];
      return Promise.resolve();
    },
  };
}

const PERSONAL = {
  mode: "personal",
  server: { port: 3000, publicUrl: "https://hooks.example.com" },
  projects: { web: { sources: { gh: { adapter: "github", secrets: [{ $env: "GH_SECRET" }] } } } },
  tokens: { laptop: { scope: "subscribe", token: { $env: "LAPTOP_TOKEN" } } },
};

describe("writeAtomic", () => {
  it("writes through a temporary file, with a mode when given", async () => {
    const dir = await directory();
    const path = join(dir, "f.json");
    await writeAtomic(path, "one");
    await writeAtomic(path, "two", 0o600);
    expect(await readFile(path, "utf8")).toBe("two");
    expect(await readdir(dir)).toEqual(["f.json"]);
  });
});

describe("a config file", () => {
  it("is read, written back when it is JSON and writable, and read-only otherwise", async () => {
    const dir = await directory();
    const path = join(dir, "briefkasten.config.json");
    await writeFile(path, JSON.stringify(PERSONAL));
    const store = configFile(path);
    expect(store.where).toBe(path);
    const { document, adapters } = await store.read();
    expect(document.mode).toBe("personal");
    expect(adapters).toEqual([]);
    expect(await store.readOnly()).toBeUndefined();
    await store.write({ ...document, owners: ["ada@example.com"] });
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ owners: ["ada@example.com"] });
    const gone = join(dir, "gone", "briefkasten.config.json");
    expect(await configFile(gone).readOnly()).toBe(`${gone} is read-only`);
    expect(await configFile(join(dir, "briefkasten.config.ts")).readOnly()).toContain(
      "is a TypeScript config",
    );
  });
});

describe("a config directory", () => {
  it("keeps the settings, one file per project and the tokens, and rewrites only what changed", async () => {
    const dir = await directory();
    await writeFile(join(dir, "briefkasten.json"), JSON.stringify({ mode: "personal" }));
    const store = configDirectory(dir);
    const empty = await store.read();
    expect(empty.document.projects).toEqual({});
    expect(empty.adapters).toEqual([]);
    await mkdir(join(dir, "projects"));
    await writeFile(join(dir, "projects", "web.json"), JSON.stringify({ sources: {} }));
    await writeFile(join(dir, "projects", "notes.txt"), "kept");
    await writeFile(
      join(dir, "tokens.json"),
      JSON.stringify({ laptop: { scope: "subscribe", tokenSha256: "0".repeat(64) } }),
    );
    const { document } = await store.read();
    expect(Object.keys(document.projects ?? {})).toEqual(["web"]);
    expect(document.tokens?.["laptop"]).toMatchObject({ scope: "subscribe" });
    await store.write({ ...document, projects: { api: { sources: {}, routes: [] } } });
    expect((await readdir(join(dir, "projects"))).toSorted()).toEqual(["api.json", "notes.txt"]);
    const { tokens: _tokens, ...withoutTokens } = document;
    await store.write({ ...withoutTokens, projects: {} });
    expect(await readdir(dir)).not.toContain("tokens.json");
    expect(await store.readOnly()).toBeUndefined();
  });

  it("says which file does not parse, and reads settings that are no object as none", async () => {
    const dir = await directory();
    await writeFile(join(dir, "briefkasten.json"), "{");
    await expect(configDirectory(dir).read()).rejects.toThrow(`${join(dir, "briefkasten.json")}:`);
    await writeFile(join(dir, "briefkasten.json"), "null");
    await expect(configDirectory(dir).read()).rejects.toThrow("mode");
    const gone = join(dir, "gone");
    expect(await configDirectory(gone).readOnly()).toBe(`${gone} is read-only`);
  });
});

describe("secrets", () => {
  it("are values, environment variables or keys in the secret store", async () => {
    const resolve = secretResolver(memorySecrets({ "web/gh": "kept" }), {
      SET: "from-env",
      EMPTY: "",
    });
    expect(await resolve("plain", "x")).toBe("plain");
    expect(await resolve({ $env: "SET" }, "x")).toBe("from-env");
    expect(await resolve({ $secret: "web/gh" }, "x")).toBe("kept");
    await expect(resolve({ $env: "EMPTY" }, "here")).rejects.toThrow(
      "here: the environment variable EMPTY is not set",
    );
    await expect(resolve({ $env: "NONE" }, "here")).rejects.toThrow("NONE is not set");
    await expect(resolve({ $secret: "none" }, "here")).rejects.toThrow(
      "here: no secret none in the secret store",
    );
    expect(secretKey("web", "gh", 5)).toBe("web/gh@5");
  });
});

describe("a document's config source", () => {
  it("loads the settings and the one tenant, its secrets read", async () => {
    const dir = await directory();
    const path = join(dir, "briefkasten.config.json");
    await writeFile(path, JSON.stringify(PERSONAL));
    const source = documentConfigSource({
      store: configFile(path),
      secrets: memorySecrets(),
      env: { GH_SECRET: "gh-secret", LAPTOP_TOKEN: "laptop" },
    });
    const loaded = await source.load();
    expect(loaded.tenants[0]?.projects["web"]?.sources["gh"]?.secrets).toEqual([
      { value: "gh-secret", expiresAt: null },
    ]);
    expect((await source.settings()).mode).toBe("personal");
    expect(await source.adapters()).toEqual([]);
    expect(await source.readOnly()).toBeUndefined();
  });

  it("has no tenants of its own in multi mode", async () => {
    const dir = await directory();
    const path = join(dir, "briefkasten.config.json");
    await writeFile(
      path,
      JSON.stringify({ mode: "multi", tokens: { root: { scope: "admin", token: "x" } } }),
    );
    expect(
      (
        await documentConfigSource({
          store: configFile(path),
          secrets: memorySecrets(),
          env: {},
        }).load()
      ).tenants,
    ).toEqual([]);
  });

  it("writes a change back, a new secret into the secret store, and drops a removed source's", async () => {
    const dir = await directory();
    const path = join(dir, "briefkasten.config.json");
    await writeFile(
      path,
      JSON.stringify({
        mode: "personal",
        projects: {
          web: {},
          env: { sources: { ci: { adapter: "generic", secrets: [{ $env: "CI" }] } } },
        },
      }),
    );
    const secrets = memorySecrets();
    const source = documentConfigSource({ store: configFile(path), secrets, env: {} });
    await source.apply("default", {
      kind: "source.create",
      project: "web",
      source: "gh",
      adapter: "github",
      options: {},
      secret: "s1",
      at: 1,
    });
    expect(secrets.values).toEqual({ "web/gh@1": "s1" });
    expect(JSON.parse(await readFile(path, "utf8")).projects.web.sources.gh).toEqual({
      adapter: "github",
      options: {},
      secrets: [{ $secret: "web/gh@1" }],
    });
    await source.apply("default", {
      kind: "source.update",
      project: "web",
      source: "gh",
      options: { a: 1 },
    });
    await source.apply("default", {
      kind: "source.update",
      project: "web",
      source: "gh",
      rotate: { secret: "s2", graceSeconds: 60, at: Date.parse("2026-12-06T12:00:00.000Z") },
    });
    const rotated = Date.parse("2026-12-06T12:00:00.000Z");
    expect(secrets.values).toEqual({ "web/gh@1": "s1", [`web/gh@${rotated}`]: "s2" });
    expect(JSON.parse(await readFile(path, "utf8")).projects.web.sources.gh.secrets).toEqual([
      { $secret: `web/gh@${rotated}` },
      { value: { $secret: "web/gh@1" }, expiresAt: "2026-12-06T12:01:00.000Z" },
    ]);
    // Rotated again with no grace: the first secret goes from the store too.
    await source.apply("default", {
      kind: "source.update",
      project: "web",
      source: "gh",
      rotate: { secret: "s3", graceSeconds: 0, at: rotated + 1 },
    });
    expect(secrets.values).toEqual({ [`web/gh@${rotated + 1}`]: "s3" });
    const token: Omit<Token, "endpoint"> = {
      scope: "subscribe",
      project: null,
      filters: [],
      tokenSha256: "0".repeat(64),
      createdAt: "now",
      delivery: { mode: "all", receipts: null },
    };
    await source.apply("default", { kind: "token.create", name: "laptop", token });
    expect(JSON.parse(await readFile(path, "utf8")).tokens.laptop).toEqual(token);
    const one = {
      mode: "one",
      strategy: { kind: "random" },
      prefetch: null,
      receipts: null,
    } as const;
    await source.apply("default", { kind: "token.update", name: "laptop", delivery: one });
    expect(JSON.parse(await readFile(path, "utf8")).tokens.laptop.delivery).toEqual(one);
    await source.apply("default", {
      kind: "token.create",
      name: "ops",
      token: { ...token, scope: "manage", delivery: null },
    });
    expect(JSON.parse(await readFile(path, "utf8")).tokens.ops.delivery).toBeUndefined();
    await source.apply("default", { kind: "source.delete", project: "web", source: "gh" });
    expect(secrets.values).toEqual({});
    const ts = documentConfigSource({
      store: configFile(join(dir, "briefkasten.config.ts")),
      secrets,
      env: {},
    });
    await expect(ts.apply("default", { kind: "project.create", project: "x" })).rejects.toThrow(
      "is a TypeScript config",
    );
  });

  it("keeps a push endpoint's secrets in the secret store, rotates them and drops them with it", async () => {
    const dir = await directory();
    const path = join(dir, "briefkasten.config.json");
    await writeFile(path, JSON.stringify({ mode: "single" }));
    const secrets = memorySecrets();
    const source = documentConfigSource({ store: configFile(path), secrets, env: {} });
    const token: Omit<Token, "endpoint"> = {
      scope: "subscribe",
      project: null,
      filters: [],
      tokenSha256: "0".repeat(64),
      createdAt: "now",
      delivery: PUSH_DELIVERY,
    };
    const url = "https://app.example.com/hook";
    await source.apply("default", {
      kind: "token.create",
      name: "hooks",
      token,
      endpoint: { id: "ep_1", url, secret: "whsec_a", at: 1 },
    });
    const tokens = async (): Promise<Record<string, Record<string, unknown>>> =>
      JSON.parse(await readFile(path, "utf8")).tokens;
    expect((await tokens())["hooks"]?.["endpoint"]).toEqual({
      id: "ep_1",
      url,
      secrets: [{ $secret: "@endpoint/hooks@1" }],
    });
    expect(secrets.values).toEqual({ "@endpoint/hooks@1": "whsec_a" });
    const at = Date.parse("2026-12-08T12:00:00.000Z");
    await source.apply("default", {
      kind: "token.update",
      name: "hooks",
      endpoint: { kind: "change", rotate: { secret: "whsec_b", graceSeconds: 60, at } },
    });
    expect((await tokens())["hooks"]?.["endpoint"]).toEqual({
      id: "ep_1",
      url,
      secrets: [
        { $secret: `@endpoint/hooks@${at}` },
        { value: { $secret: "@endpoint/hooks@1" }, expiresAt: "2026-12-08T12:01:00.000Z" },
      ],
    });
    const [loaded] = (await source.load()).tenants;
    expect(loaded?.tokens["hooks"]?.endpoint?.secrets.map((each) => each.value)).toEqual([
      "whsec_b",
      "whsec_a",
    ]);
    await source.apply("default", {
      kind: "token.update",
      name: "hooks",
      endpoint: { kind: "remove" },
    });
    expect((await tokens())["hooks"]?.["endpoint"]).toBeUndefined();
    expect(secrets.values).toEqual({});
    await source.apply("default", {
      kind: "token.update",
      name: "hooks",
      endpoint: { kind: "set", id: "ep_2", url, secret: "whsec_c", at: 2 },
    });
    expect(secrets.values).toEqual({ "@endpoint/hooks@2": "whsec_c" });
    await source.apply("default", {
      kind: "token.update",
      name: "hooks",
      endpoint: { kind: "change", url: "https://app.example.com/v2" },
    });
    expect((await tokens())["hooks"]?.["endpoint"]).toMatchObject({
      url: "https://app.example.com/v2",
    });
  });

  it("reads the process's environment when given none", async () => {
    const dir = await directory();
    const path = join(dir, "briefkasten.config.json");
    await writeFile(path, JSON.stringify({ mode: "single" }));
    expect(
      (await documentConfigSource({ store: configFile(path), secrets: memorySecrets() }).load())
        .tenants,
    ).toHaveLength(1);
  });
});
