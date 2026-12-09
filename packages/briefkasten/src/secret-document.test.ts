import { describe, expect, it } from "vitest";
import { resolvedSecrets, secretEntryOf, storedSecretOf } from "./secret-document";

describe("a file's secrets", () => {
  it("are kept as a value and an expiry, and written back as the value alone unless it expires", () => {
    const rotating = { value: { $env: "OLD" }, expiresAt: "2026-12-08T00:00:00.000Z" };
    expect(storedSecretOf("s")).toEqual({ value: "s", expiresAt: null });
    expect(storedSecretOf(rotating)).toEqual(rotating);
    expect(secretEntryOf({ value: "s", expiresAt: null })).toBe("s");
    expect(secretEntryOf(rotating)).toEqual(rotating);
  });

  it("are read wherever they are kept, each named where it fails", async () => {
    const where: string[] = [];
    const read = await resolvedSecrets(
      [
        { value: "a", expiresAt: null },
        { value: { $env: "B" }, expiresAt: "t" },
      ],
      "web/gh",
      (value, at) => {
        where.push(at);
        return Promise.resolve(typeof value === "string" ? value : "from env");
      },
    );
    expect(read).toEqual([
      { value: "a", expiresAt: null },
      { value: "from env", expiresAt: "t" },
    ]);
    expect(where).toEqual(["web/gh.secrets[0]", "web/gh.secrets[1]"]);
  });
});
