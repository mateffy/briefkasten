import { recordOf } from "briefkasten";
import { isAbsolute, join } from "node:path";
import { configDir, exists, readJson, writeJson } from "./files";

/**
 * A target is where a command acts: `local` (the config file in this directory) or an instance
 * by its URL, like a kubectl context or a gh host. The hosted service is the target when none
 * is chosen.
 */

/** The hosted service (a placeholder domain until it has its own). */
export const BRIEFKASTEN_CLOUD_URL = "https://briefkasten.fabrik.computer";

export const LOCAL = "local";
const JSON_CONFIG = "briefkasten.config.json";
const MODULE_CONFIG = "briefkasten.config.ts";

export type Target =
  | { readonly kind: "local"; readonly config: string }
  | { readonly kind: "remote"; readonly url: string };

export interface TargetInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly cwd: string;
  /** `--target`. */
  readonly flag?: string | undefined;
  /** `--config`. */
  readonly config?: string | undefined;
}

/** A URL without its trailing slashes: how a target is named and its credentials are keyed. */
export function normalizeUrl(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`a target is "local" or an http(s) URL, not ${url}`);
  }
  return url.replace(/\/+$/, "");
}

/** Whether a text is an http(s) URL. */
export function isUrl(text: string): boolean {
  return /^https?:\/\/[^\s]+$/.test(text) && URL.canParse(text);
}

function targetFile(input: Pick<TargetInput, "env" | "home">): string {
  return join(configDir(input.env, input.home), "config.json");
}

/** The target `briefkasten use` chose, if any. */
export async function storedTarget(
  input: Pick<TargetInput, "env" | "home">,
): Promise<string | undefined> {
  const current = recordOf(await readJson(targetFile(input)))["current"];
  return typeof current === "string" ? current : undefined;
}

/** Remembers the current target. */
export async function storeTarget(
  input: Pick<TargetInput, "env" | "home">,
  target: string,
): Promise<string> {
  const value = target === LOCAL ? LOCAL : normalizeUrl(target);
  await writeJson(targetFile(input), { current: value }, 0o600);
  return value;
}

/** The config file of the local target: `--config`, else the JSON config, else the TypeScript one. */
export async function localConfig(cwd: string, given: string | undefined): Promise<string> {
  if (given !== undefined && given !== "") {
    return isAbsolute(given) ? given : join(cwd, given);
  }
  const json = join(cwd, JSON_CONFIG);
  const module = join(cwd, MODULE_CONFIG);
  return !(await exists(json)) && (await exists(module)) ? module : json;
}

/** Where a command acts: `--target`, `BRIEFKASTEN_URL`, the stored target, else the hosted service. */
export async function resolveTarget(input: TargetInput): Promise<Target> {
  const env = input.env["BRIEFKASTEN_URL"];
  const chosen =
    (input.flag !== undefined && input.flag !== "" ? input.flag : undefined) ??
    (env !== undefined && env !== "" ? env : undefined) ??
    (await storedTarget(input)) ??
    cloudUrl(input.env);
  if (chosen === LOCAL) {
    return { kind: "local", config: await localConfig(input.cwd, input.config) };
  }
  return { kind: "remote", url: normalizeUrl(chosen) };
}

/** The hosted service's URL: `BRIEFKASTEN_CLOUD_URL` when set, else the built-in one. */
export function cloudUrl(env: Readonly<Record<string, string | undefined>>): string {
  const given = env["BRIEFKASTEN_CLOUD_URL"];
  return given !== undefined && given !== "" ? given : BRIEFKASTEN_CLOUD_URL;
}
