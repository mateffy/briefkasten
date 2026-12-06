import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "./errors";
import { configPath, loadConfig, loadConfigFile } from "./load";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "briefkasten-load-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A module config that imports this package's SDK by its source path. */
function writeModule(name: string, body: string): string {
  const sdk = pathToFileURL(join(import.meta.dirname, "sdk.ts")).href;
  const file = join(dir, name);
  writeFileSync(file, `import { defineBriefkasten } from ${JSON.stringify(sdk)};\n${body}\n`);
  return file;
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof ConfigError ? error.message : `other: ${String(error)}`;
  }
  return "none";
}

describe("configPath", () => {
  it("keeps an absolute path and resolves a relative one against the working directory", () => {
    expect(configPath("/etc/bk.json")).toBe("/etc/bk.json");
    expect(configPath("bk.json")).toBe(join(process.cwd(), "bk.json"));
  });
});

describe("loadConfigFile", () => {
  it("loads a JSON document", async () => {
    const file = join(dir, "briefkasten.config.json");
    writeFileSync(file, JSON.stringify({ mode: "single", sources: {} }));
    const loaded = await loadConfigFile(file);
    expect(loaded.kind).toBe("json");
    expect(loaded.path).toBe(file);
    expect(loaded.document.mode).toBe("single");
    expect(loaded.adapters).toEqual([]);
    expect(loaded.app).toBeUndefined();
  });

  it("refuses a JSON file it cannot read or parse, naming it", async () => {
    const file = join(dir, "bad.json");
    writeFileSync(file, "{ nope");
    expect(await refusal(loadConfigFile(file))).toMatch(/^.*bad\.json: /);
    expect(await refusal(loadConfigFile(join(dir, "missing.json")))).toMatch(/missing\.json: /);
    writeFileSync(file, JSON.stringify({ mode: "nope" }));
    expect(await refusal(loadConfigFile(file))).toMatch(/bad\.json: mode/);
  });

  it("loads a module config's document and app", async () => {
    const file = writeModule(
      "briefkasten.config.mjs",
      'export default defineBriefkasten({ mode: "personal", projects: {} });',
    );
    const loaded = await loadConfigFile(file);
    expect(loaded.kind).toBe("module");
    expect(loaded.document.mode).toBe("personal");
    expect(loaded.app?.document).toBe(loaded.document);
  });

  it("refuses a module that does not export a defineBriefkasten result", async () => {
    const file = join(dir, "briefkasten.config.mjs");
    writeFileSync(file, "export default {};\n");
    expect(await refusal(loadConfigFile(file))).toMatch(/must export a defineBriefkasten/);
    writeFileSync(file, "export default 3;\n");
    expect(await refusal(loadConfigFile(file))).toMatch(/must export a defineBriefkasten/);
  });

  it("reads the env file next to the config first", async () => {
    writeFileSync(join(dir, ".env"), "BK_LOAD_TEST_MODE=single\n");
    const file = writeModule(
      "briefkasten.config.mjs",
      "export default defineBriefkasten({ mode: process.env.BK_LOAD_TEST_MODE });",
    );
    try {
      expect((await loadConfigFile(file)).document.mode).toBe("single");
    } finally {
      delete process.env["BK_LOAD_TEST_MODE"];
    }
  });
});

describe("loadConfig", () => {
  it("answers a module config's app", async () => {
    const file = writeModule("c.mjs", 'export default defineBriefkasten({ mode: "single" });');
    expect((await loadConfig(file)).document.mode).toBe("single");
  });

  it("refuses a JSON config: it has no SDK", async () => {
    const file = join(dir, "c.json");
    writeFileSync(file, JSON.stringify({ mode: "single" }));
    expect(await refusal(loadConfig(file))).toMatch(/is a JSON config/);
  });
});
