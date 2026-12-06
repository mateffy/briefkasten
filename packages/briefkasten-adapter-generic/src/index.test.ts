import { describe, expect, it } from "vitest";
import { adapter, generic } from "./index";

describe("@briefkasten/adapter-generic barrel", () => {
  it("exposes the generic builder and definition", () => {
    expect(typeof generic).toBe("function");
    expect(adapter.id).toBe("generic");
    const binding = generic({ secret: "s" });
    expect(binding.id).toBe("generic");
    expect(binding.secret).toBe("s");
    expect(Object.keys(binding.events)).toEqual(["hook"]);
  });
});
