import { describe, expect, it } from "vitest";
import { personal } from "./test-kit";

describe("the events, usage and tenants handlers", () => {
  it("answer through the gateway like every other handler", async () => {
    const world = await personal();
    const admin = { kind: "admin" as const, name: "root" };
    expect(await world.gateway.call("events.list", {}, admin)).toEqual({ events: [], next: null });
    await expect(world.gateway.call("tenants.list", {}, admin)).resolves.toMatchObject({
      tenants: [{ name: "default" }],
    });
  });
});
