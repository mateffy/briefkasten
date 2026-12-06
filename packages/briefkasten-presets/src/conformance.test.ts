import { describe, expect, it } from "vitest";
import { testSecret } from "./conformance";

describe("test secrets", () => {
  it("come in each format a preset asks for", () => {
    expect(testSecret("whsec")).toBe(`whsec_${btoa("k".repeat(32))}`);
    expect(testSecret("base64", "z")).toBe(btoa("z".repeat(32)));
    expect(testSecret("hex")).toBe("6b".repeat(32));
    expect(testSecret("token")).toBe(`test-${"k".repeat(32)}`);
  });
});
