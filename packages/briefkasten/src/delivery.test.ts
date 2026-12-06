import { describe, expect, it } from "vitest";
import { keptHeaders, readBody } from "./delivery";

function post(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://x/", { method: "POST", body, headers });
}

describe("a delivery as it arrives", () => {
  it("keeps the headers that carry no credential", () => {
    const headers = new Headers({
      authorization: "Bearer s",
      cookie: "c",
      "x-hub-signature-256": "sha256=abc",
      "content-type": "application/json",
    });
    expect(keptHeaders(headers)).toEqual({
      "content-type": "application/json",
      "x-hub-signature-256": "sha256=abc",
    });
  });

  it("reads a body up to the limit, declared or read", async () => {
    expect(new TextDecoder().decode(await readBody(post("abc"), 3))).toBe("abc");
    expect(await readBody(post("abcd"), 3)).toBeUndefined();
    expect(await readBody(post("a", { "content-length": "10" }), 3)).toBeUndefined();
  });
});
