import { describe, expect, expectTypeOf, it } from "vitest";
import type { Deps, Io, OpenLocal, ServeInstance, ServedInstance } from "./deps";
import { harness } from "./test-kit";

describe("the CLI's dependencies", () => {
  it("are what the test kit fakes, so every command runs against fakes", async () => {
    const h = await harness();
    expectTypeOf(h.deps).toEqualTypeOf<Deps>();
    expectTypeOf<Deps["io"]>().toEqualTypeOf<Io>();
    expectTypeOf<Deps["openLocal"]>().toEqualTypeOf<OpenLocal>();
    expectTypeOf<ReturnType<ServeInstance>>().toEqualTypeOf<Promise<ServedInstance>>();
    expect(typeof h.deps.now()).toBe("number");
    expect(h.deps.random()).toBeGreaterThanOrEqual(0);
    expect(h.deps.stopped()).toBeInstanceOf(AbortSignal);
  });
});
