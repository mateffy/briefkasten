import { describe, expect, it } from "vitest";
import { TENANTS_API } from "./api-tenants";

describe("the tenant operations", () => {
  it("need an admin token", () => {
    expect(Object.values(TENANTS_API).every((each) => each.access === "admin")).toBe(true);
    expect(TENANTS_API["tenants.list"].tenant).toBe(false);
  });
});
