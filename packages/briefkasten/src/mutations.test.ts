import { describe, expect, it } from "vitest";
import { BriefkastenError } from "./errors";
import type { TenantShape, Token } from "./model";
import { applyMutation, type Keep, type Mutation } from "./mutations";

type Shape = TenantShape<{ readonly ref: string }, string>;

const keep: Keep<{ readonly ref: string }, string> = {
  secret: (value, project, source, at) => ({ ref: `${project}/${source}@${at}=${value}` }),
  token: (token) => token.tokenSha256,
  delivery: (token, delivery) => `${token}+${delivery.mode}`,
};

const token: Token = {
  scope: "subscribe",
  project: null,
  filters: [],
  tokenSha256: "a".repeat(64),
  createdAt: "now",
  delivery: { mode: "all", receipts: null },
};

const start: Shape = {
  projects: {
    app: {
      sources: {
        gh: {
          adapter: "github",
          options: { repos: ["o/r"] },
          secrets: [{ value: { ref: "old" }, expiresAt: null }],
        },
      },
      routes: [],
    },
  },
  tokens: { ada: "hash" },
};

function apply(mutation: Mutation, shape: Shape = start): Shape {
  return applyMutation(shape, mutation, keep);
}

function code(mutation: Mutation): string {
  try {
    apply(mutation);
  } catch (error) {
    return error instanceof BriefkastenError ? error.code : "other";
  }
  return "none";
}

describe("applyMutation", () => {
  it("creates and deletes projects", () => {
    const created = apply({ kind: "project.create", project: "new" });
    expect(created.projects["new"]).toEqual({ sources: {}, routes: [] });
    expect(code({ kind: "project.create", project: "app" })).toBe("conflict");
    expect(Object.keys(apply({ kind: "project.delete", project: "app" }).projects)).toEqual([
      "default",
    ]);
    expect(code({ kind: "project.delete", project: "nope" })).toBe("not_found");
  });

  it("keeps the default project: made when a shape has none, never deleted", () => {
    expect(Object.keys(apply({ kind: "project.create", project: "x" }).projects)).toContain(
      "default",
    );
    expect(code({ kind: "project.delete", project: "default" })).toBe("bad_request");
    expect(code({ kind: "project.create", project: "default" })).toBe("conflict");
  });

  it("creates a source with its secret kept by the keeper", () => {
    const created = apply({
      kind: "source.create",
      project: "app",
      source: "lin",
      adapter: "linear",
      options: {},
      secret: "s1",
      at: 5,
    });
    expect(created.projects["app"]?.sources["lin"]).toEqual({
      adapter: "linear",
      options: {},
      secrets: [{ value: { ref: "app/lin@5=s1" }, expiresAt: null }],
    });
    const again = {
      kind: "source.create",
      project: "app",
      source: "gh",
      adapter: "github",
      options: {},
      secret: "x",
      at: 1,
    } as const;
    expect(code(again)).toBe("conflict");
    expect(code({ ...again, project: "nope" })).toBe("not_found");
  });

  it("updates a source's options and secret, or keeps them", () => {
    const options = apply({
      kind: "source.update",
      project: "app",
      source: "gh",
      options: { repos: [] },
    });
    expect(options.projects["app"]?.sources["gh"]).toEqual({
      adapter: "github",
      options: { repos: [] },
      secrets: [{ value: { ref: "old" }, expiresAt: null }],
    });
    const at = Date.parse("2026-12-06T12:00:00.000Z");
    const rotated = apply({
      kind: "source.update",
      project: "app",
      source: "gh",
      rotate: { secret: "new", graceSeconds: 60, at },
    });
    expect(rotated.projects["app"]?.sources["gh"]).toEqual({
      adapter: "github",
      options: { repos: ["o/r"] },
      secrets: [
        { value: { ref: `app/gh@${at}=new` }, expiresAt: null },
        { value: { ref: "old" }, expiresAt: "2026-12-06T12:01:00.000Z" },
      ],
    });
    expect(code({ kind: "source.update", project: "app", source: "nope" })).toBe("not_found");
  });

  it("deletes a source", () => {
    const deleted = apply({ kind: "source.delete", project: "app", source: "gh" });
    expect(deleted.projects["app"]?.sources).toEqual({});
    expect(code({ kind: "source.delete", project: "app", source: "nope" })).toBe("not_found");
  });

  it("sets routes", () => {
    const routes = [{ match: { event: "push" }, to: ["ada"] }];
    expect(apply({ kind: "routes.set", project: "app", routes }).projects["app"]?.routes).toEqual(
      routes,
    );
  });

  it("creates and deletes tokens", () => {
    const created = apply({ kind: "token.create", name: "ci", token });
    expect(created.tokens).toEqual({ ada: "hash", ci: "a".repeat(64) });
    expect(code({ kind: "token.create", name: "ada", token })).toBe("conflict");
    expect(apply({ kind: "token.delete", name: "ada" }).tokens).toEqual({});
    expect(code({ kind: "token.delete", name: "nope" })).toBe("not_found");
  });

  it("leaves the given shape as it was", () => {
    apply({ kind: "project.delete", project: "app" });
    expect(Object.keys(start.projects)).toEqual(["app"]);
  });
});

describe("token.update", () => {
  it("gives a token a new delivery policy, and refuses one that is not there", () => {
    const shape: Shape = { projects: {}, tokens: { workers: "hash" } };
    const one = {
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: null,
      receipts: null,
    } as const;
    expect(
      applyMutation(shape, { kind: "token.update", name: "workers", delivery: one }, keep).tokens,
    ).toEqual({
      workers: "hash+one",
    });
    expect(() =>
      applyMutation(shape, { kind: "token.update", name: "nobody", delivery: one }, keep),
    ).toThrow(BriefkastenError);
  });
});
