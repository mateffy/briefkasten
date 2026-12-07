import { describe, expect, it } from "vitest";
import { sha256Hex } from "./crypto";
import {
  DEFAULT_MAX_BODY_BYTES,
  configSubscriber,
  fileTenantOf,
  parseDocument,
  settingsOf,
  shapeOf,
  withShape,
  type ConfigDocument,
  type SecretResolver,
  type SecretValue,
} from "./document";
import { ConfigError } from "./errors";
import { DEFAULT_DELIVERY, NO_LIMITS } from "./model";

/** Resolves `{ $env: X }` to `env:X`, `{ $secret: k }` to `secret:k`, a value to itself. */
const resolve: SecretResolver = (value: SecretValue) =>
  Promise.resolve(
    typeof value === "string"
      ? value
      : "$env" in value
        ? `env:${value.$env}`
        : `secret:${value.$secret}`,
  );

const personal = parseDocument(
  {
    mode: "personal",
    server: { publicUrl: "https://hooks.example", hookPath: "/webhooks/:source" },
    owners: ["me@example.com"],
    projects: {
      fabrik: {
        sources: {
          ada: {
            adapter: "github",
            options: { repos: ["o/r"] },
            secrets: [{ $env: "GH" }, { value: "old", expiresAt: "2026-12-07T00:00:00.000Z" }],
          },
        },
      },
    },
    tokens: { ada: { scope: "subscribe", token: { $env: "TOKEN" } } },
  },
  "test",
);

/** The message a document refused with, "other" for another error, "none" when it was taken. */
function refused(input: unknown): string {
  try {
    parseDocument(input, "f.json");
  } catch (error) {
    return error instanceof ConfigError ? error.message : "other";
  }
  return "none";
}

const tokensOf = async (tokens: unknown) => {
  const document = parseDocument({ mode: "single", tokens }, "t");
  const settings = await settingsOf(document, resolve);
  return (await fileTenantOf(document, settings, resolve)).tokens;
};

describe("parseDocument", () => {
  it("applies the defaults", () => {
    const document = parseDocument({ mode: "single" }, "x");
    expect(document.server).toEqual({ port: 3000 });
    expect(personal.projects?.["fabrik"]?.routes).toEqual([]);
    expect(personal.tokens?.["ada"]).toEqual({
      scope: "subscribe",
      project: null,
      filters: [],
      token: { $env: "TOKEN" },
    });
  });

  it("refuses a source with no secrets", () => {
    expect(
      refused({ mode: "single", sources: { gh: { adapter: "github", secrets: [] } } }),
    ).toMatch(/sources\.gh\.secrets/);
  });

  it("refuses what a mode does not have, naming the file", () => {
    expect(refused({ mode: "single", projects: {} })).toMatch(
      /^f\.json: projects: single mode has one project/,
    );
    expect(refused({ mode: "personal", sources: {} })).toMatch(/personal mode groups sources/);
    expect(refused({ mode: "personal", routes: [] })).toMatch(/personal mode groups sources/);
    expect(refused({ mode: "multi", projects: {} })).toMatch(/keeps its tenants in a store/);
    expect(refused({ mode: "multi", owners: ["a@b.c"] })).toMatch(/keeps its tenants in a store/);
    expect(
      refused({ mode: "multi", tokens: { ci: { scope: "manage", tokenSha256: "a".repeat(64) } } }),
    ).toMatch(/token ci: only admin tokens in multi mode/);
    expect(
      refused({ mode: "single", tokens: { ci: { scope: "admin", tokenSha256: "a".repeat(64) } } }),
    ).toMatch(/token ci: no admin tokens in single mode/);
    expect(refused({ mode: "single", tokens: { ci: { scope: "manage" } } })).not.toBe("none");
    expect(refused({ mode: "multi", tokens: { root: { scope: "admin", token: "t" } } })).toBe(
      "none",
    );
  });
});

describe("shapeOf and withShape", () => {
  it("puts a single document's sources in the implicit project and back", () => {
    const single = parseDocument(
      {
        mode: "single",
        sources: { gh: { adapter: "github", secrets: ["s"] } },
        routes: [{ match: {}, to: ["ci"] }],
      },
      "x",
    );
    const shape = shapeOf(single);
    expect(Object.keys(shape.projects)).toEqual(["default"]);
    expect(shape.projects["default"]?.sources["gh"]?.secrets).toEqual([
      { value: "s", expiresAt: null },
    ]);
    expect(shape.tokens).toEqual({});
    expect(withShape(single, shape)).toEqual(single);
    const bare = withShape(single, {
      projects: { default: { sources: {}, routes: [] } },
      tokens: {},
    });
    expect(bare).toEqual({ mode: "single", server: { port: 3000 }, sources: {} });
  });

  it("reads a single document without sources as an empty project", () => {
    const shape = shapeOf(parseDocument({ mode: "single" }, "x"));
    expect(shape.projects["default"]).toEqual({ sources: {}, routes: [] });
    const written = withShape(parseDocument({ mode: "single" }, "x"), { projects: {}, tokens: {} });
    expect(written.sources).toEqual({});
  });

  it("keeps a personal document's projects and tokens", () => {
    expect(withShape(personal, shapeOf(personal))).toEqual(personal);
    expect(shapeOf(parseDocument({ mode: "personal" }, "x")).projects).toEqual({});
  });
});

describe("settingsOf", () => {
  it("fills the defaults of a bare document", async () => {
    const settings = await settingsOf(parseDocument({ mode: "single" }, "x"), resolve);
    expect(settings.server.hookPath).toBe("/hooks/:source");
    expect(settings.hooks.template).toBe("/hooks/:source");
    expect(settings.store).toEqual({ kind: "memory" });
    expect(settings.limits).toEqual(NO_LIMITS);
    expect(settings.maxBodyBytes).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(settings.mail).toBeUndefined();
    expect(settings.auth).toEqual({ email: false, device: false });
    expect(settings.controlPlane).toBeUndefined();
    expect(settings.admins).toEqual({});
    const multi = await settingsOf(parseDocument({ mode: "multi" }, "x"), resolve);
    expect(multi.admins).toEqual({});
  });

  it("reads the given settings and their secrets", async () => {
    const document = parseDocument(
      {
        mode: "multi",
        store: { kind: "sqlite", path: "/var/bk.db" },
        limits: { eventsPerMonth: 10, retentionDays: 7 },
        maxBodyBytes: 10,
        mail: { kind: "resend", from: "a@b.c", apiKey: { $env: "RESEND" } },
        auth: { email: false, device: true },
        controlPlane: { keys: { k1: "key" }, token: { $secret: "plane" } },
        tokens: { root: { scope: "admin", token: "root-token" } },
      },
      "x",
    );
    const settings = await settingsOf(document, resolve);
    expect(settings.hooks.hasTenant).toBe(true);
    expect(settings.store).toEqual({ kind: "sqlite", path: "/var/bk.db" });
    expect(settings.limits).toEqual({ ...NO_LIMITS, eventsPerMonth: 10, retentionDays: 7 });
    expect(settings.maxBodyBytes).toBe(10);
    expect(settings.mail).toEqual({ kind: "resend", from: "a@b.c", apiKey: "env:RESEND" });
    expect(settings.auth).toEqual({ email: false, device: true });
    expect(settings.controlPlane).toEqual({
      keys: { k1: "key" },
      pullSeconds: 60,
      token: "secret:plane",
    });
    expect(settings.admins["root"]?.tokenSha256).toBe(await sha256Hex("root-token"));
    expect(settings.admins["root"]?.createdAt).toBe("");
  });

  it("reads each kind of mail and a control plane without a token", async () => {
    const mail = async (input: unknown): Promise<unknown> =>
      (await settingsOf(parseDocument({ mode: "single", mail: input }, "x"), resolve)).mail;
    expect(await mail({ kind: "console" })).toEqual({ kind: "console" });
    expect(await mail({ kind: "cloudflare", from: "a@b.c" })).toEqual({
      kind: "cloudflare",
      from: "a@b.c",
    });
    expect(await mail({ kind: "smtp", from: "a@b.c", host: "smtp.x" })).toEqual({
      kind: "smtp",
      from: "a@b.c",
      host: "smtp.x",
      port: 465,
      secure: true,
    });
    expect(
      await mail({
        kind: "smtp",
        from: "a@b.c",
        host: "smtp.x",
        user: "u",
        password: { $env: "P" },
      }),
    ).toMatchObject({ user: "u", password: "env:P" });
    const settings = await settingsOf(
      parseDocument({ mode: "single", mail: { kind: "console" }, controlPlane: { keys: {} } }, "x"),
      resolve,
    );
    expect(settings.auth.email).toBe(true);
    expect(settings.controlPlane).toEqual({ keys: {}, pullSeconds: 60 });
  });
});

describe("fileTenantOf", () => {
  it("reads the one tenant with its secrets and hashed tokens", async () => {
    const settings = await settingsOf(personal, resolve);
    const tenant = await fileTenantOf(personal, settings, resolve);
    expect(tenant).toEqual({
      name: "default",
      status: "active",
      plan: "self-hosted",
      limits: NO_LIMITS,
      version: 1,
      owners: ["me@example.com"],
      projects: {
        default: { sources: {}, routes: [] },
        fabrik: {
          sources: {
            ada: {
              adapter: "github",
              options: { repos: ["o/r"] },
              secrets: [
                { value: "env:GH", expiresAt: null },
                { value: "old", expiresAt: "2026-12-07T00:00:00.000Z" },
              ],
            },
          },
          routes: [],
        },
      },
      tokens: {
        ada: {
          scope: "subscribe",
          project: null,
          filters: [],
          tokenSha256: await sha256Hex("env:TOKEN"),
          createdAt: "",
          delivery: { mode: "all", receipts: null },
        },
      },
    });
  });

  it("fills a token's delivery policy with the authoring defaults, and refuses one on a manage token", async () => {
    const tokens = await tokensOf({
      a: { scope: "subscribe", token: "a", delivery: { mode: "one" } },
      b: { scope: "subscribe", token: "b", delivery: { mode: "one", receipts: true } },
      c: { scope: "subscribe", token: "c", delivery: { mode: "all", receipts: { attempts: 2 } } },
      d: { scope: "subscribe", token: "d", delivery: { mode: "one", prefetch: 3, receipts: true } },
      ops: { scope: "manage", token: "o" },
    });
    expect(tokens["a"]?.delivery).toEqual({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: null,
      receipts: null,
    });
    expect(tokens["b"]?.delivery).toEqual({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 10,
      receipts: {
        timeoutSeconds: 30,
        attempts: 5,
        backoff: { kind: "exponential", initialSeconds: 5, maxSeconds: 600 },
        errors: true,
      },
    });
    expect(tokens["c"]?.delivery).toMatchObject({
      mode: "all",
      receipts: { attempts: 2, timeoutSeconds: 30 },
    });
    expect(tokens["d"]?.delivery).toMatchObject({ prefetch: 3 });
    expect(tokens["ops"]?.delivery).toBeNull();
    await expect(
      tokensOf({ ops: { scope: "manage", token: "o", delivery: { mode: "all" } } }),
    ).rejects.toThrow("only a subscribe token has a delivery policy");
  });

  it("keeps a token's given hash and has no owners by default", async () => {
    const document = parseDocument(
      {
        mode: "single",
        tokens: { ci: { scope: "manage", tokenSha256: "c".repeat(64), createdAt: "t" } },
      },
      "x",
    );
    const tenant = await fileTenantOf(document, await settingsOf(document, resolve), resolve);
    expect(tenant.owners).toEqual([]);
    expect(tenant.tokens["ci"]).toMatchObject({ tokenSha256: "c".repeat(64), createdAt: "t" });
  });
});

/** A single-mode document with these tokens. */
function doc(tokens: unknown): ConfigDocument {
  return parseDocument({ mode: "single", tokens }, "t");
}

describe("configSubscriber", () => {
  it("is the one subscribe token given as a value, with its delivery policy", () => {
    expect(configSubscriber(doc({ a: { scope: "subscribe", token: "x" } }))).toEqual({
      token: "x",
      delivery: DEFAULT_DELIVERY,
    });
    expect(
      configSubscriber(
        doc({ a: { scope: "subscribe", token: "x", delivery: { mode: "one", receipts: true } } }),
      )?.delivery,
    ).toMatchObject({ mode: "one", prefetch: 10 });
    expect(
      configSubscriber(doc({ a: { scope: "subscribe", token: { $env: "X" } } })),
    ).toBeUndefined();
    expect(configSubscriber(doc({ a: { scope: "manage", token: "x" } }))).toBeUndefined();
    expect(
      configSubscriber(
        doc({ a: { scope: "subscribe", token: "x" }, b: { scope: "subscribe", token: "y" } }),
      ),
    ).toBeUndefined();
    expect(configSubscriber(parseDocument({ mode: "single" }, "t"))).toBeUndefined();
  });
});
