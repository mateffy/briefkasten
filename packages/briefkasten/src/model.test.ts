import { describe, expect, it } from "vitest";
import {
  Limits,
  NO_LIMITS,
  Name,
  Route,
  TenantId,
  Token,
  isName,
  withDefaultProject,
} from "./model";

describe("Name", () => {
  it("accepts a URL segment and refuses anything else", () => {
    expect(isName("acme-shop-2")).toBe(true);
    expect(isName("Acme")).toBe(false);
    expect(isName("-a")).toBe(false);
    expect(Name.safeParse("a".repeat(49)).success).toBe(false);
  });
});

describe("the defaults", () => {
  it("has no limits but a retention", () => {
    expect(Limits.parse(NO_LIMITS)).toEqual(NO_LIMITS);
    expect(NO_LIMITS.eventsPerMonth).toBeNull();
    expect(NO_LIMITS.retentionDays).toBe(3);
  });
});

describe("Route and Token", () => {
  it("parse the control plane's shapes", () => {
    expect(Route.parse({ match: { source: "gh" }, to: ["ada"] }).to).toEqual(["ada"]);
    const token = {
      scope: "subscribe",
      project: null,
      filters: [],
      tokenSha256: "a".repeat(64),
      createdAt: "",
    };
    expect(Token.parse(token).scope).toBe("subscribe");
    expect(Token.safeParse({ ...token, tokenSha256: "A".repeat(64) }).success).toBe(false);
  });
});

describe("TenantId", () => {
  it("is a URL segment: a control plane's t_ ids and plain names", () => {
    expect(TenantId.safeParse("t_hyc93ahxacw4").success).toBe(true);
    expect(TenantId.safeParse("default").success).toBe(true);
    expect(TenantId.safeParse("_t").success).toBe(false);
    expect(TenantId.safeParse("T_1").success).toBe(false);
    expect(TenantId.safeParse("a/b").success).toBe(false);
  });
});

describe("withDefaultProject", () => {
  it("gives a tenant its default project first, empty, and leaves one that has it alone", () => {
    const shape = { projects: { web: { sources: {}, routes: [] } }, tokens: {} };
    expect(Object.keys(withDefaultProject(shape).projects)).toEqual(["default", "web"]);
    const has = withDefaultProject(shape);
    expect(withDefaultProject(has)).toBe(has);
  });
});
