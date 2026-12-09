import { describe, expect, it } from "vitest";
import { offlinePush } from "./dispatch-kit";
import { T0 } from "./store-contract";

describe("offlinePush", () => {
  it("reaches no network unless a test gives it a fetch", async () => {
    const runtime = { now: () => T0, random: (size: number) => new Uint8Array(size) };
    const push = offlinePush(runtime);
    await expect(push.fetch(new Request("https://hooks.example/acme"))).rejects.toThrow(
      "no network here",
    );
    expect(push.mode()).toBe("personal");
  });
});
