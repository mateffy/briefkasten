import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configDir, exists, modeOf, readJson, writeJson } from "./files";

describe("configDir", () => {
  it("takes BRIEFKASTEN_CONFIG_DIR, then XDG_CONFIG_HOME, then ~/.config", () => {
    expect(configDir({ BRIEFKASTEN_CONFIG_DIR: "/c" }, "/home/me")).toBe("/c");
    expect(configDir({ XDG_CONFIG_HOME: "/x" }, "/home/me")).toBe("/x/briefkasten");
    expect(configDir({ XDG_CONFIG_HOME: "", BRIEFKASTEN_CONFIG_DIR: "" }, "/home/me")).toBe(
      "/home/me/.config/briefkasten",
    );
  });
});

describe("JSON files", () => {
  it("writes atomically with the mode and reads back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bk-files-"));
    const path = join(dir, "deep", "a.json");
    expect(await readJson(path)).toBeUndefined();
    expect(await exists(path)).toBe(false);
    await writeJson(path, { a: 1 }, 0o600);
    expect(await readJson(path)).toEqual({ a: 1 });
    expect(await exists(path)).toBe(true);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await modeOf(path)).toBe((await stat(path)).mode);
    expect(await readFile(path, "utf8")).toBe('{\n  "a": 1\n}\n');
  });
});
