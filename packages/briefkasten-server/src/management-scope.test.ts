import { describe, expect, it } from "vitest";
import { redacted, timeOf, tokenView } from "./management-scope";

describe("what the management handlers share", () => {
  it("hides secret-looking options, reads times, and shows a token by its kind", () => {
    expect(redacted({ apiToken: "x", password: "p", region: "eu" })).toEqual({
      apiToken: "(hidden)",
      password: "(hidden)",
      region: "eu",
    });
    expect(timeOf(undefined, 5, "from")).toBe(5);
    expect(timeOf("2026-12-01", 5, "from")).toBe(Date.parse("2026-12-01"));
    expect(() => timeOf("soon", 5, "from")).toThrow("from: not a date or time: soon");
    const kept = { project: null, filters: [], tokenSha256: "0".repeat(64), createdAt: "t" };
    expect(
      tokenView("ci", { ...kept, scope: "manage", delivery: null, endpoint: null }, null),
    ).toEqual({
      id: "ci",
      kind: "management",
      name: "ci",
      scopes: ["manage"],
      createdAt: "t",
    });
    expect(
      tokenView(
        "laptop",
        {
          ...kept,
          scope: "subscribe",
          delivery: { mode: "all", receipts: null },
          endpoint: null,
        },
        null,
      ),
    ).toMatchObject({
      kind: "subscriber",
      delivery: { mode: "all", receipts: null },
      endpoint: null,
    });
  });
});
