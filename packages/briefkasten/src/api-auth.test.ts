import { describe, expect, it } from "vitest";
import { AUTH_API } from "./api-auth";

describe("the sign-in operations", () => {
  it("are public, act on no tenant, and take accept_terms on a first sign-in", () => {
    expect(
      Object.values(AUTH_API)
        .filter((each) => each.access === "public")
        .map((each) => each.id),
    ).toContain("auth.email.verify");
    expect(
      AUTH_API["auth.email.verify"].readInput({
        login_id: "l",
        code: "c",
        accept_terms: true,
        terms_version: "2026-12-04",
        privacy_version: "2026-12-04",
      }).success,
    ).toBe(true);
    expect(AUTH_API.whoami.tenant).toBe(false);
  });
});
