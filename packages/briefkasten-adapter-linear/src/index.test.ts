import { describe, expect, it } from "vitest";
import { adapter, events, linear, signatureOf, toLinearEvent } from "./index";

describe("the package surface", () => {
  it("exposes the builder, the definition, the event table and the pieces a caller needs", () => {
    expect(typeof linear).toBe("function");
    expect(adapter.id).toBe("linear");
    expect(typeof signatureOf).toBe("function");
    expect(typeof toLinearEvent).toBe("function");
    expect(Object.keys(events)).toEqual(["agent_session", "issue"]);
  });

  it("builds a binding whose id and event table a config can rely on", () => {
    const binding = linear({ secret: "secret" });
    expect(binding.id).toBe("linear");
    expect(binding.secret).toBe("secret");
    expect(Object.keys(binding.events)).toEqual(["agent_session", "issue"]);
  });
});
