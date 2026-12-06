import { ConfigError } from "./errors";

/**
 * Reads a required environment variable (a non-empty string is required), for a
 * `briefkasten.config.ts`: `secrets: [env("GITHUB_WEBHOOK_SECRET")]`. Throws a ConfigError naming
 * the variable when it is missing.
 */
export function env(name: string, fallback?: string): string {
  const value = process.env[name];
  if (value !== undefined && value.length > 0) {
    return value;
  }
  if (fallback !== undefined && fallback.length > 0) {
    return fallback;
  }
  throw new ConfigError(`environment variable $${name} is required`);
}
