import { describe, expect, it } from "vitest";
import { ConfigError } from "./errors";
import { MODES, hookPath, hookUrl } from "./modes";

describe("MODES", () => {
  it("gives each mode its hook path and defaults", () => {
    expect(MODES.single.hookPath).toBe("/hooks/:source");
    expect(MODES.personal.hookPath).toBe("/hooks/:project/:source");
    expect(MODES.multi.hookPath).toBe("/t/:tenant/hooks/:project/:source");
    expect(MODES.multi.config).toBe("store");
    expect(MODES.single.projects).toBe(false);
  });
});

describe("hookPath", () => {
  it("matches a path and keeps what follows", () => {
    const path = hookPath(MODES.personal.hookPath, "personal");
    expect(path.hasProject).toBe(true);
    expect(path.hasTenant).toBe(false);
    expect(path.match("/hooks/acme-shop/gh")).toEqual({
      project: "acme-shop",
      source: "gh",
      rest: "",
    });
    expect(path.match("/hooks/acme-shop/ci/main/x")).toEqual({
      project: "acme-shop",
      source: "ci",
      rest: "main/x",
    });
    expect(path.match("/hooks/acme-shop")).toBeUndefined();
    expect(path.match("/other/acme-shop/gh")).toBeUndefined();
  });

  it("matches a tenant and decodes segments", () => {
    const path = hookPath(MODES.multi.hookPath, "multi");
    expect(path.match("/t/acme/hooks/p/a%20b")).toEqual({
      tenant: "acme",
      project: "p",
      source: "a b",
      rest: "",
    });
  });

  it("keeps an existing provider's URL shape without the project", () => {
    const path = hookPath("/webhooks/:source", "personal");
    expect(path.hasProject).toBe(false);
    expect(path.match("/webhooks/ada")).toEqual({ source: "ada", rest: "" });
  });

  it("renders the path for an address", () => {
    const path = hookPath(MODES.multi.hookPath, "multi");
    expect(path.render({ tenant: "acme", project: "p", source: "a b" })).toBe(
      "/t/acme/hooks/p/a%20b",
    );
  });

  it("refuses templates that cannot work", () => {
    expect(() => hookPath("/hooks/:who", "single")).toThrow("unknown parameter :who");
    expect(() => hookPath("/hooks/:source/:source", "single")).toThrow("appears twice");
    expect(() => hookPath("/hooks/:project", "personal")).toThrow("must name :source");
    expect(() => hookPath("/hooks/:source", "multi")).toThrow(ConfigError);
    expect(() => hookPath("/t/:tenant/:source", "single")).toThrow("single mode has no :tenant");
    expect(() => hookPath("/hooks/:source", "multi")).toThrow("multi mode needs :tenant");
  });
});

describe("hookUrl", () => {
  it("joins the public URL and the path", () => {
    const path = hookPath("/hooks/:source", "single");
    const address = { tenant: "default", project: "default", source: "gh" };
    expect(hookUrl("https://h.example/", path, address)).toBe("https://h.example/hooks/gh");
    expect(hookUrl(undefined, path, address)).toBe("/hooks/gh");
  });
});
