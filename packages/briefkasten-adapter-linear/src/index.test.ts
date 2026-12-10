import { describe, expect, it } from "vitest";
import { adapter, events, linear, linearPreset, refineDelivery, toLinearEvent } from "./index";

describe("the package surface", () => {
  it("exposes the builder, the definition, the event table and the pieces a caller needs", () => {
    expect(typeof linear).toBe("function");
    expect(adapter.id).toBe("linear");
    expect(adapter.preset).toBe(linearPreset);
    expect(typeof refineDelivery).toBe("function");
    expect(typeof toLinearEvent).toBe("function");
    expect(Object.keys(events)).toEqual([
      "agent_session",
      "issue",
      "comment",
      "attachment",
      "issue_relation",
    ]);
  });

  it("builds a binding whose id and event table a config can rely on", () => {
    const binding = linear({ secrets: ["secret"] });
    expect(binding.id).toBe("linear");
    expect(binding.secrets).toEqual([{ value: "secret", expiresAt: null }]);
    expect(Object.keys(binding.events)).toEqual([
      "agent_session",
      "issue",
      "comment",
      "attachment",
      "issue_relation",
    ]);
  });
});
