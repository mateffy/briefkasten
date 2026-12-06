import { describe, expect, it } from "vitest";
import { adapter, github } from "./index";

describe("@briefkasten/adapter-github barrel", () => {
  it("exposes the github builder and definition", () => {
    expect(typeof github).toBe("function");
    expect(adapter.id).toBe("github");
  });

  it("produces a binding with the github id", () => {
    const binding = github({ secrets: ["w"], auth: { kind: "token", token: "t" } });
    expect(binding.id).toBe("github");
    expect(binding.secrets).toEqual([{ value: "w", expiresAt: null }]);
    expect(Object.keys(binding.events)).toEqual(
      expect.arrayContaining(["ping", "push", "pull_request", "issues", "workflow_run"]),
    );
  });
});
