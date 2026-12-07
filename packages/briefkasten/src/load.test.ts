import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError } from "./errors";
import { configPath, loadConfig, loadConfigFile } from "./load";
import { defineBriefkasten } from "./sdk";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "briefkasten-load-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A module config whose default export is the app the test made with `defineBriefkasten`,
 * handed over in a global. jiti loads the config; the SDK stays the one vitest loaded (a config
 * that imported the SDK's sources would have jiti transpile the whole tree again, slowly, beside
 * vitest's own copy).
 */
const APP_GLOBAL = "__briefkastenLoadTestApp";

function writeModule(name: string, app: unknown): string {
  vi.stubGlobal(APP_GLOBAL, app);
  const file = join(dir, name);
  writeFileSync(file, `export default globalThis.${APP_GLOBAL};\n`);
  return file;
}

/** A module config whose default export has the shape of a `defineBriefkasten(...)` result. */
function writeApp(name: string, document: string): string {
  const file = join(dir, name);
  writeFileSync(
    file,
    `export default { document: ${document}, adapters: [], sources: [], hook() {}, run() {} };\n`,
  );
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
    const app = defineBriefkasten({ mode: "personal", projects: {} });
    const file = writeModule("briefkasten.config.mjs", app);
    const loaded = await loadConfigFile(file);
    expect(loaded.kind).toBe("module");
    expect(loaded.app).toBe(app);
    expect(loaded.document).toBe(app.document);
    expect(loaded.document.mode).toBe("personal");
    expect(loaded.adapters).toBe(app.adapters);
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
    const file = writeApp("briefkasten.config.mjs", "{ mode: process.env.BK_LOAD_TEST_MODE }");
    try {
      expect((await loadConfigFile(file)).document.mode).toBe("single");
    } finally {
      delete process.env["BK_LOAD_TEST_MODE"];
    }
  });
});

describe("loadConfig", () => {
  it("answers a module config's app", async () => {
    const app = defineBriefkasten({ mode: "single" });
    expect(await loadConfig(writeModule("c.mjs", app))).toBe(app);
  });

  it("refuses a JSON config: it has no SDK", async () => {
    const file = join(dir, "c.json");
    writeFileSync(file, JSON.stringify({ mode: "single" }));
    expect(await refusal(loadConfig(file))).toMatch(/is a JSON config/);
  });
});
