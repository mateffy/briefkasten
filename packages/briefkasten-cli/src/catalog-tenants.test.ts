import { describe, expect, it } from "vitest";
import { TENANT_GROUP } from "./catalog-tenants";

describe("the tenant commands", () => {
  it("cover listing, adding, removing, suspending and resuming a tenant", () => {
    expect(TENANT_GROUP.specs.map((spec) => `${spec.name}:${spec.op}`)).toEqual([
      "ls:tenants.list",
      "add:tenants.create",
      "rm:tenants.delete",
      "suspend:tenants.update",
      "resume:tenants.update",
    ]);
  });
});
