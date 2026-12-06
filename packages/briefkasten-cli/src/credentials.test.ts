import { chmod, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { credentialsPath, credentialStore } from "./credentials";
import { harness } from "./test-kit";

describe("credentialStore", () => {
  it("keeps a credential per target, private", async () => {
    const { deps } = await harness();
    const path = credentialsPath(deps.env, deps.home);
    const store = credentialStore(path);
    expect(await store.get("https://a.example")).toBeUndefined();
    await store.set("https://a.example", { access_token: "a", refresh_token: "r", expires_at: 5 });
    await store.set("https://b.example", { access_token: "b" });
    expect(await store.get("https://a.example")).toEqual({
      access_token: "a",
      refresh_token: "r",
      expires_at: 5,
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await store.delete("https://a.example");
    expect(await store.get("https://a.example")).toBeUndefined();
    expect(await store.get("https://b.example")).toEqual({ access_token: "b" });
  });

  it("makes a file others can read private again, and ignores one it cannot read", async () => {
    const { dir } = await harness();
    const path = join(dir, "credentials.json");
    await writeFile(path, JSON.stringify({ "https://a.example": { access_token: "a" } }));
    await chmod(path, 0o644);
    const store = credentialStore(path);
    expect(await store.get("https://a.example")).toEqual({ access_token: "a" });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await writeFile(path, JSON.stringify({ "https://a.example": { nope: 1 } }), { mode: 0o600 });
    expect(await store.get("https://a.example")).toBeUndefined();
  });
});
