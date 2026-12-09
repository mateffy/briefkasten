import { describe, expect, it } from "vitest";
import { TOKEN_GROUP } from "./catalog-tokens";

const [create, , update] = TOKEN_GROUP.specs;

describe("the token commands", () => {
  it("name their commands", () => {
    expect(TOKEN_GROUP.specs.map((each) => each.name)).toEqual(["create", "ls", "update", "rm"]);
  });

  it("make a subscriber by default, and give it an endpoint with --endpoint", () => {
    expect(create.prepare({ name: "ci" })).toEqual({ kind: "subscriber", name: "ci" });
    expect(create.prepare({ name: "h", endpoint: "https://app.example.com/hook" })).toEqual({
      kind: "subscriber",
      name: "h",
      endpoint: { url: "https://app.example.com/hook" },
    });
  });

  it("move an endpoint, take it away, or rotate its secret with a grace", () => {
    expect(update.prepare({ id: "h", endpoint: "https://app.example.com/v2" })).toEqual({
      id: "h",
      endpoint: { url: "https://app.example.com/v2" },
    });
    expect(update.prepare({ id: "h", "remove-endpoint": true, endpoint: "x" })).toEqual({
      id: "h",
      endpoint: null,
    });
    expect(update.prepare({ id: "h", rotateSecret: true, grace: "1h" })).toEqual({
      id: "h",
      rotateSecret: true,
      graceSeconds: 3600,
    });
  });
});
