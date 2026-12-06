import { describe, expect, it } from "vitest";
import { messageOf } from "./messages";

describe("messageOf", () => {
  it("reads an Error's message and writes anything else as text", () => {
    expect(messageOf(new Error("boom"))).toBe("boom");
    expect(messageOf("plain")).toBe("plain");
    expect(messageOf(7)).toBe("7");
  });
});
