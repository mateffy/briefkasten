import { runCommand } from "citty";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { initCommand, initialConfig } from "./init";
import { harness } from "./test-kit";

describe("initialConfig", () => {
  it("is the smallest valid config of each mode", () => {
    expect(initialConfig("single", undefined)).toEqual({
      mode: "single",
      server: { port: 3000 },
      store: { kind: "sqlite", path: "briefkasten.db" },
      sources: {},
    });
    expect(initialConfig("personal", "https://h.example")).toMatchObject({
      server: { port: 3000, publicUrl: "https://h.example" },
      projects: {},
    });
    expect(initialConfig("multi", undefined)).not.toHaveProperty("projects");
  });
});

describe("init", () => {
  it("writes the config and never overwrites one", async () => {
    const { deps, io, dir } = await harness();
    await runCommand(initCommand(deps), { rawArgs: ["--mode", "personal"] });
    const path = join(dir, "briefkasten.config.json");
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ mode: "personal" });
    expect(io.out).toEqual([`wrote ${path} (personal mode)`]);
    await runCommand(initCommand(deps), { rawArgs: ["--mode", "personal"] });
    expect(io.err).toEqual([`error: ${path} exists: init never overwrites a config`]);
    await runCommand(initCommand(deps), {
      rawArgs: ["--mode", "single", "--config", join(dir, "s.json"), "--json"],
    });
    expect(JSON.parse(io.out[1] ?? "")).toEqual({ path: join(dir, "s.json"), mode: "single" });
    await runCommand(initCommand(deps), { rawArgs: ["--mode", "single", "--config", "rel.json"] });
    expect(io.out[2]).toBe(`wrote ${join(dir, "rel.json")} (single mode)`);
  });

  it("refuses an unknown mode", async () => {
    const { deps, io } = await harness();
    await runCommand(initCommand(deps), { rawArgs: ["--mode", "huge"] });
    await runCommand(initCommand(deps), { rawArgs: [] });
    expect(io.err).toEqual([
      "error: --mode is single, personal or multi, not huge",
      "error: missing --mode (single, personal or multi)",
    ]);
  });
});
