import { API, BriefkastenError, DeviceFlowError } from "briefkasten";
import { describe, expect, it } from "vitest";
import { ROUTES, allowed, bearerOf, errorResponse, namedTenant, pathOf } from "./http";

const MANAGER = {
  kind: "tenant" as const,
  tenant: "t",
  scope: "manage" as const,
  name: "m",
  project: null,
  filters: [],
};

describe("the gateway's HTTP side", () => {
  it("reads a path, a bearer token and a named tenant", () => {
    expect(pathOf(new URL("http://x/"))).toBe("/");
    expect(pathOf(new URL("http://x/a/b//"))).toBe("/a/b");
    expect(bearerOf(new Request("http://x", { headers: { authorization: "Bearer t1" } }))).toBe(
      "t1",
    );
    expect(
      bearerOf(
        new Request("http://x", {
          headers: { "sec-websocket-protocol": "briefkasten.v1, bearer.t2" },
        }),
      ),
    ).toBe("t2");
    expect(bearerOf(new Request("http://x"))).toBeUndefined();
    expect(
      namedTenant(new Request("http://x", { headers: { "briefkasten-tenant": " t_a " } })),
    ).toBe("t_a");
    expect(namedTenant(new Request("http://x"))).toBeUndefined();
  });

  it("answers errors in the API's shape, and a device sign-in's in RFC 8628's", async () => {
    expect(await errorResponse(new BriefkastenError("not_found", "no x")).json()).toEqual({
      error: { code: "not_found", message: "no x" },
    });
    expect(await errorResponse(new DeviceFlowError("slow_down")).json()).toEqual({
      error: "slow_down",
    });
    expect(errorResponse(new Error("boom")).status).toBe(500);
  });

  it("lists literal paths before parameters, and checks who may call", () => {
    expect(ROUTES.findIndex((route) => route.id === "tenants.usage")).toBeLessThan(
      ROUTES.findIndex((route) => route.id === "tenants.delete"),
    );
    expect(allowed(API["auth.methods"], undefined, false)).toBeUndefined();
    expect(() => allowed(API.whoami, undefined, false)).toThrow("a bearer token is required");
    expect(() => allowed(API["tenants.list"], MANAGER, true)).toThrow("this needs an admin token");
    expect(() => allowed(API["tenants.list"], { kind: "admin", name: "r" }, false)).toThrow(
      "only in multi mode",
    );
    expect(() => allowed(API["projects.list"], { ...MANAGER, scope: "subscribe" }, false)).toThrow(
      "a manage token",
    );
    expect(allowed(API["projects.list"], MANAGER, false)).toBe(MANAGER);
  });
});
