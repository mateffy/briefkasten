import { describe, expect, it } from "vitest";
import { API, READERS, inQuery, operations, pathParameters } from "./api";

describe("the operations", () => {
  it("are listed once each, keyed by their id", () => {
    const list = operations();
    expect(list.length).toBe(Object.keys(API).length);
    for (const [id, operation] of Object.entries(API)) {
      expect(operation.id).toBe(id);
      expect(operation.path.startsWith("/")).toBe(true);
    }
  });

  it("name every path parameter in their input", () => {
    for (const operation of operations()) {
      const shape = Object.keys(operation.input.shape);
      for (const name of pathParameters(operation.path)) {
        expect(shape).toContain(name);
      }
    }
  });

  it("only offer tenant routes to tenant operations", () => {
    expect(API["projects.list"].tenant).toBe(true);
    expect(API["tenants.list"].tenant).toBe(false);
    expect(API["tenants.list"].access).toBe("admin");
  });
});

describe("READERS", () => {
  it("parses inputs with their defaults and coercions", () => {
    const tokens = READERS["tokens.create"].readInput({ kind: "subscriber", name: "ci" });
    expect(tokens.success && tokens.data).toEqual({ kind: "subscriber", name: "ci" });
    expect(READERS["tokens.create"].readInput({ name: "ci" }).success).toBe(false);
    expect(
      READERS["tokens.create"].readInput({ kind: "management", name: "ci", project: "web" })
        .success,
    ).toBe(false);
    const scoped = READERS["tokens.create"].readInput({
      kind: "management",
      name: "ci",
      scopes: ["read", "write"],
    });
    expect(scoped.success && scoped.data.scopes).toEqual(["read", "write"]);
    expect(
      READERS["tokens.create"].readInput({ kind: "management", name: "ci", scopes: ["admin"] })
        .success,
    ).toBe(false);
    expect(
      READERS["tokens.create"].readInput({ kind: "subscriber", name: "ci", scopes: ["read"] })
        .success,
    ).toBe(false);
    const usage24 = READERS["tenants.usage"].readInput({ by: "hour", tenant: "t_hyc93ahxacw4" });
    expect(usage24.success && usage24.data).toEqual({ by: ["hour"], tenant: "t_hyc93ahxacw4" });
    const sources = READERS["sources.list"].readInput({});
    expect(sources.success && sources.data).toEqual({ project: "default" });
    const events = READERS["events.list"].readInput({ limit: "20", verified: "true" });
    expect(events.success && events.data.limit).toBe(20);
    const usage = READERS.usage.readInput({ by: "day,source" });
    expect(usage.success && usage.data.by).toEqual(["day", "source"]);
    const listed = READERS.usage.readInput({ by: ["event"] });
    expect(listed.success && listed.data.by).toEqual(["event"]);
    expect(READERS["events.list"].readInput({ limit: "0" }).success).toBe(false);
  });

  it("parses answers", () => {
    expect(READERS.whoami.readOutput({}).success).toBe(false);
    const methods = READERS["auth.methods"].readOutput({
      instance: "cloud",
      methods: ["token", "email_code"],
    });
    expect(methods.success && methods.data.methods).toEqual(["token", "email_code"]);
    const token = API["auth.token"];
    expect(token.readInput({ grant_type: "refresh_token", refresh_token: "r" }).success).toBe(true);
    expect(token.readInput({ grant_type: "refresh_token", device_code: "d" }).success).toBe(false);
    expect(
      token.readInput({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: "d",
      }).success,
    ).toBe(true);
  });
});

describe("pathParameters and inQuery", () => {
  it("reads a path's parameters", () => {
    expect(pathParameters("/projects/:project/sources/:source")).toEqual(["project", "source"]);
    expect(pathParameters("/whoami")).toEqual([]);
  });

  it("puts GET and DELETE inputs in the query", () => {
    expect(inQuery("GET")).toBe(true);
    expect(inQuery("DELETE")).toBe(true);
    expect(inQuery("POST")).toBe(false);
    expect(inQuery("PATCH")).toBe(false);
  });
});
