import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Where the CLI keeps its target and credentials. */
export function configDir(env: Readonly<Record<string, string | undefined>>, home: string): string {
  const given = env["BRIEFKASTEN_CONFIG_DIR"];
  if (given !== undefined && given !== "") {
    return given;
  }
  const xdg = env["XDG_CONFIG_HOME"];
  return join(xdg !== undefined && xdg !== "" ? xdg : join(home, ".config"), "briefkasten");
}

/** A JSON file's value, or `undefined` when there is no such file. */
export async function readJson(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  return JSON.parse(text);
}

/** Writes a JSON file atomically (a temporary file renamed over it) with the given mode. */
export async function writeJson(path: string, value: unknown, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

/** A file's mode: its type and permission bits. */
export async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode;
}

/** Whether a path exists. */
export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
