import { describe, expect, it } from "vitest";
import { listen } from "./listeners";

describe("listen()", () => {
  it("turns adapter:event into an adapter glob plus an event filter", () => {
    const definition = listen("github:issues", { run: () => undefined });
    expect(definition.on).toBe("*:github:**");
    expect(definition.event).toBe("issues");
    expect(definition.name).toBe("github:issues");
  });

  it("keeps a glob as-is and accepts several addresses", () => {
    const definition = listen(["*:github:**", "*:generic:**"], {
      name: "all",
      run: () => undefined,
    });
    expect(definition.on).toEqual(["*:github:**", "*:generic:**"]);
    expect(definition.event).toBeUndefined();
    expect(definition.name).toBe("all");
  });

  it("keeps a bare name as a glob", () => {
    const definition = listen("github", { run: () => undefined });
    expect(definition.on).toBe("github");
    expect(definition.event).toBeUndefined();
  });

  it("names a listener of no addresses by nothing, and matches it to nothing", () => {
    const definition = listen([], { run: () => undefined });
    expect(definition.on).toEqual([]);
    expect(definition.event).toBeUndefined();
    expect(definition.name).toBe("");
  });
});
