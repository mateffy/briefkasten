import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fakeEnv, fakeNamespace } from "./test/fakes";
import { jurisdictionOf, objectNamed, type Env } from "./runtime";

describe("the runtime's interfaces", () => {
  it("are types only: an environment needs its two object namespaces and a jurisdiction", () => {
    const env: Env = fakeEnv();
    expect(Object.keys(env).toSorted()).toEqual(["DIRECTORY", "JURISDICTION", "TENANTS"]);
  });
});

describe("the jurisdiction", () => {
  it("is eu or fedramp, none only where there are none, and never left unset", () => {
    expect(jurisdictionOf({ JURISDICTION: "eu" })).toBe("eu");
    expect(jurisdictionOf({ JURISDICTION: "fedramp" })).toBe("fedramp");
    expect(jurisdictionOf({ JURISDICTION: "none" })).toBeUndefined();
    expect(() => jurisdictionOf({})).toThrow("not unset");
    expect(() => jurisdictionOf({ JURISDICTION: "mars" })).toThrow("not mars");
  });

  it("makes and finds every object in the Worker's jurisdiction", async () => {
    const namespace = fakeNamespace((name) => ({
      fetch: () => Promise.resolve(new Response(name)),
    }));
    const answer = await objectNamed(namespace, "acme", { JURISDICTION: "eu" }).fetch(
      new Request("https://x/"),
    );
    expect(await answer.text()).toBe("acme");
    objectNamed(namespace, "acme", { JURISDICTION: "none" });
    expect(namespace.reached).toEqual(["eu", "none"]);
    expect(() => namespace.jurisdiction("eu").jurisdiction("eu")).toThrow("inside a jurisdiction");
  });
});

describe("wrangler.toml", () => {
  it("keeps the deployed objects in the EU, and only wrangler dev's outside a jurisdiction", () => {
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    expect([...toml.matchAll(/^JURISDICTION = "(\w+)"$/gm)].map((match) => match[1])).toEqual([
      "eu",
      "none",
    ]);
    expect(toml.indexOf('JURISDICTION = "none"')).toBeGreaterThan(toml.indexOf("[env.dev.vars]"));
  });
});
