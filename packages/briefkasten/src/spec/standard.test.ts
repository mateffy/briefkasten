import { describe, expect, it } from "vitest";
import { Verify } from "./schema";
import { standardHeader, standardId, toleranceOf } from "./standard";

describe("the standard-webhooks scheme", () => {
  it("reads a header under the spec's names, Svix's, or either, an empty one as none", () => {
    const headers = new Headers({ "svix-id": "msg_1", "webhook-timestamp": "" });
    expect(standardHeader(headers, "either", "id")).toBe("msg_1");
    expect(standardHeader(headers, "webhook", "id")).toBeUndefined();
    expect(standardHeader(headers, "either", "timestamp")).toBeUndefined();
  });

  it("names the delivery id and the tolerance of its scheme, and of the others", () => {
    const standard = Verify.parse({ scheme: "standard-webhooks", toleranceSeconds: 60 });
    const headers = new Headers({ "webhook-id": "msg_1" });
    expect(standardId(standard, headers)).toBe("msg_1");
    expect(toleranceOf(standard)).toBe(60);
    const token = Verify.parse({ scheme: "token", in: [{ from: { header: "x" } }] });
    expect(standardId(token, headers)).toBeUndefined();
    expect(toleranceOf(token)).toBeUndefined();
    const hmac = Verify.parse({
      scheme: "hmac",
      signature: { from: { header: "x" } },
      timestamp: { from: { header: "t" } },
    });
    expect(toleranceOf(hmac)).toBe(300);
  });
});
