import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pendingPath, pendingStore, type PendingLogin } from "./pending-login";

const WAITING: PendingLogin = {
  step: "code",
  url: "https://a.example",
  email: "me@a.example",
  login_id: "lgn_1",
  expires_at: 1_600_000,
};

describe("the waiting sign-in", () => {
  it("lives in the CLI's config dir", () => {
    expect(pendingPath({ BRIEFKASTEN_CONFIG_DIR: "/c" }, "/home/me")).toBe("/c/login.json");
  });

  it("is kept private, read back, replaced and cleared", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bk-pending-"));
    const path = join(dir, "config", "login.json");
    const store = pendingStore(path);
    expect(await store.get()).toBeUndefined();
    await store.set(WAITING);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await store.get()).toEqual(WAITING);
    const mfa: PendingLogin = { ...WAITING, step: "mfa", mfa_token: "bk_mfa_1" };
    await store.set(mfa);
    expect(await store.get()).toEqual({
      step: "mfa",
      url: WAITING.url,
      email: WAITING.email,
      mfa_token: "bk_mfa_1",
      expires_at: WAITING.expires_at,
    });
    await store.clear();
    await store.clear();
    expect(await store.get()).toBeUndefined();
  });

  it("reads a file that is not a sign-in as none", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bk-pending-"));
    const path = join(dir, "login.json");
    await writeFile(path, "{ not json");
    expect(await pendingStore(path).get()).toBeUndefined();
    await writeFile(path, JSON.stringify({ step: "code" }));
    expect(await pendingStore(path).get()).toBeUndefined();
  });
});
