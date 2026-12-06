import type { createJiti } from "jiti";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Adapter, AdapterBinding, EventsTable } from "./adapter";
import { parseDocument, type ConfigDocument } from "./document";
import { envFileCandidates, loadFirstEnvFile } from "./envfile";
import { ConfigError } from "./errors";
import { messageOf } from "./messages";
import { recordOf } from "./object";
import type { BriefkastenApp } from "./sdk";

/**
 * Loads a config file: a `briefkasten.config.ts` (or `.mjs`), run through jiti, whose default
 * export is a `defineBriefkasten(...)` result, or a `briefkasten.config.json` document.
 */

export type AnyApp = BriefkastenApp<AdapterBinding<string, EventsTable>>;

export interface LoadedFile {
  /** `module`: a TypeScript or JavaScript config, which only a person edits. */
  readonly kind: "module" | "json";
  readonly path: string;
  readonly document: ConfigDocument;
  /** The adapter definitions a module config brings with its sources. */
  readonly adapters: readonly Adapter<unknown>[];
  /** A module config's app: its typed SDK and listeners. */
  readonly app?: AnyApp;
}

let importer: ReturnType<typeof createJiti> | undefined;

async function importModule(path: string): Promise<unknown> {
  // Loaded when a config file is: a browser bundle of briefkasten never carries jiti.
  importer ??= (await import("jiti")).createJiti(import.meta.url, { moduleCache: false });
  const loaded = await importer.import(path, { default: true });
  return loaded;
}

/** Whether a module's default export is a `defineBriefkasten(...)` result. */
function isApp(value: unknown): value is AnyApp {
  const record = recordOf(value);
  return (
    typeof record["document"] === "object" &&
    Array.isArray(record["adapters"]) &&
    Array.isArray(record["sources"]) &&
    typeof record["hook"] === "function" &&
    typeof record["run"] === "function"
  );
}

/** The absolute path of a config file given relative to the working directory. */
export function configPath(path: string): string {
  return isAbsolute(path) ? path : join(process.cwd(), path);
}

export async function loadConfigFile(path: string): Promise<LoadedFile> {
  const absolute = configPath(path);
  // Fresh-shell convenience: dotenv-lite before the config's env() calls run. Real exported
  // variables always win (loadEnvFile never overrides).
  await loadFirstEnvFile(envFileCandidates(path));
  if (absolute.endsWith(".json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(absolute, "utf8"));
    } catch (error) {
      throw new ConfigError(`${path}: ${messageOf(error)}`);
    }
    return { kind: "json", path: absolute, document: parseDocument(parsed, path), adapters: [] };
  }
  const app = await importModule(absolute);
  if (!isApp(app)) {
    throw new ConfigError(`${path} must export a defineBriefkasten(...) result`);
  }
  return { kind: "module", path: absolute, document: app.document, adapters: app.adapters, app };
}

/** A module config's app, for the commands that run its SDK (`listen`, `run`, `action`). */
export async function loadConfig(path: string): Promise<AnyApp> {
  const loaded = await loadConfigFile(path);
  if (loaded.app === undefined) {
    throw new ConfigError(
      `${path} is a JSON config: listeners and actions need a briefkasten.config.ts`,
    );
  }
  return loaded.app;
}
