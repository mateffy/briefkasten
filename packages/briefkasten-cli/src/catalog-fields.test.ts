import { describe, expect, it } from "vitest";
import { grace, onlyProject, project, withGrace } from "./catalog-fields";

describe("the shared flags", () => {
  it("read --grace as seconds, 0 as none, and leave it out when not given", () => {
    expect(withGrace({ source: "gh", grace: "1h" })).toEqual({ source: "gh", graceSeconds: 3600 });
    expect(withGrace({ grace: "0" })).toEqual({ graceSeconds: 0 });
    expect(withGrace({ source: "gh" })).toEqual({ source: "gh" });
  });

  it("name their flags", () => {
    expect([grace.arg, project.arg, onlyProject.arg]).toEqual(["grace", "project", "project"]);
  });
});
