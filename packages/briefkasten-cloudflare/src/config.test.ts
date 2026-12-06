import { memoryStores } from "@briefkasten/server";
import { settingsOf, ConfigDocument } from "briefkasten";
import { describe, expect, it } from "vitest";
import { READ_ONLY, pushedConfigSource } from "./config";

describe("pushedConfigSource", () => {
  it("keeps tenants the control plane pushes and refuses the management API's writes", async () => {
    const settings = await settingsOf(ConfigDocument.parse({ mode: "multi" }), (value) =>
      Promise.resolve(JSON.stringify(value)),
    );
    const source = pushedConfigSource({
      settings: () => Promise.resolve(settings),
      kv: memoryStores().kv,
    });
    expect(await source.readOnly()).toBe(READ_ONLY);
    await expect(
      source.apply("acme", { kind: "project.create", project: "acme-shop" }),
    ).rejects.toThrow(READ_ONLY);
    expect(source.tenants).toBeDefined();
    expect((await source.load()).tenants).toEqual([]);
  });
});
