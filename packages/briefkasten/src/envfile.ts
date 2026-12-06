import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

/**
 * Minimal dotenv loader for the briefkasten CLI. Reads `KEY=VALUE` lines
 * from `.env` files so `briefkasten listen --config config/…` works from a
 * fresh shell without `source .env` first.
 *
 * Rules (dotenv-lite):
 * - blank lines and `#` comments are ignored
 * - an optional `export` prefix is allowed
 * - surrounding single or double quotes around the value are stripped
 * - an already-set environment variable always wins (never overridden)
 *
 * @returns the number of environment variables this call set
 */
export async function loadEnvFile(path: string): Promise<number> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    // Missing file is not an error: the CLI just runs with no dotenv.
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
  let count = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const body = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const equals = body.indexOf("=");
    if (equals <= 0) {
      continue;
    }
    const rawKey = body.slice(0, equals).trim();
    const rawValue = body.slice(equals + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawKey)) {
      continue;
    }
    let value = rawValue;
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    // Never clobber a value the user already exported in the shell.
    if (process.env[rawKey] === undefined) {
      process.env[rawKey] = value;
      count += 1;
    }
  }
  return count;
}

/**
 * Finds and loads the first existing `.env` among `candidates`.
 * Returns the number of variables set.
 */
export async function loadFirstEnvFile(candidates: readonly string[]): Promise<number> {
  for (const candidate of candidates) {
    const count = await loadEnvFile(candidate);
    if (count > 0) {
      return count;
    }
  }
  return 0;
}

export function envFileCandidates(configPath: string): string[] {
  const cwd = join(process.cwd(), ".env");
  const absolute = isAbsolute(configPath) ? configPath : join(process.cwd(), configPath);
  const nextToConfig = join(dirname(absolute), ".env");
  return [cwd, nextToConfig];
}
