import { describe, expect, it } from "vitest";
import { Directory, directoryClient } from "./directory";
import { fakeNamespace, fakeState } from "./test/fakes";

function client(): ReturnType<typeof directoryClient> {
  return directoryClient({
    DIRECTORY: fakeNamespace(() => new Directory(fakeState())),
    JURISDICTION: "eu",
  });
}

describe("the directory", () => {
  it("knows each tenant, its status and whose tokens are whose", async () => {
    const directory = client();
    await directory.register("acme", { status: "active", tokens: ["a1", "a2"] });
    await directory.register("globex", { status: "active", tokens: ["g1"] });
    await directory.register("acme", { status: "suspended", tokens: ["a3"] });
    expect(await directory.tenants()).toEqual([
      { name: "acme", status: "suspended" },
      { name: "globex", status: "active" },
    ]);
    expect(await directory.tenantOf("a1")).toBeUndefined();
    expect(await directory.tenantOf("a3")).toBe("acme");
    await directory.forget("acme");
    expect(await directory.tenantOf("a3")).toBeUndefined();
    expect(await directory.tenants()).toEqual([{ name: "globex", status: "active" }]);
  });

  it("answers 404 for a route it does not have", async () => {
    const directory = new Directory(fakeState());
    const response = await directory.fetch(new Request("https://directory.internal/elsewhere"));
    expect(response.status).toBe(404);
    expect((await directory.fetch(new Request("https://directory.internal/tokens"))).status).toBe(
      404,
    );
  });

  it("throws when the directory fails", async () => {
    const failing = directoryClient({
      DIRECTORY: fakeNamespace(() => ({
        fetch: () => Promise.resolve(new Response("", { status: 500 })),
      })),
      JURISDICTION: "eu",
    });
    await expect(failing.tenants()).rejects.toThrow("the directory answered 500");
  });
});
