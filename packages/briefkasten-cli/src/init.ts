import { Mode, parseDocument, recordOf } from "briefkasten";
import type { CommandDef } from "citty";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Deps } from "./deps";
import { exists } from "./files";
import { need, text, cliCommand } from "./ops";
import { guarded, pretty } from "./output";

/**
 * `briefkasten init --mode single|personal|multi`: a new `briefkasten.config.json` for the local
 * target. A JSON config is one the CLI and the management API can edit; events are kept in a
 * SQLite file next to it.
 */

const DEFAULT_FILE = "briefkasten.config.json";

/** The smallest valid config of a mode. */
export function initialConfig(mode: Mode, publicUrl: string | undefined): Record<string, unknown> {
  const server = { port: 3000, ...(publicUrl === undefined ? {} : { publicUrl }) };
  const store = { kind: "sqlite", path: "briefkasten.db" };
  const tenant = mode === "single" ? { sources: {} } : mode === "personal" ? { projects: {} } : {};
  const config = { mode, server, store, ...tenant };
  parseDocument(config, "briefkasten init");
  return config;
}

export async function init(
  deps: Deps,
  options: {
    readonly mode: string;
    readonly config?: string | undefined;
    readonly publicUrl?: string | undefined;
  },
): Promise<string> {
  const mode = Mode.safeParse(options.mode);
  if (!mode.success) {
    throw new Error(`--mode is single, personal or multi, not ${options.mode}`);
  }
  const given = options.config ?? DEFAULT_FILE;
  const path = isAbsolute(given) ? given : join(deps.cwd, given);
  if (await exists(path)) {
    throw new Error(`${path} exists: init never overwrites a config`);
  }
  await writeFile(
    path,
    `${JSON.stringify(initialConfig(mode.data, options.publicUrl), null, 2)}\n`,
    {
      flag: "wx",
    },
  );
  return path;
}

export function initCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "init", description: "Write a new briefkasten.config.json (the local target)" },
    args: {
      mode: { type: "string", description: "single, personal or multi" },
      config: { type: "string", description: `Where to write it (default ./${DEFAULT_FILE})` },
      "public-url": { type: "string", description: "Where providers reach the hooks" },
      json: { type: "boolean", description: "Print JSON" },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      const json = record["json"] === true;
      await guarded(deps.io, json, async () => {
        const mode = need(record, "mode", "--mode (single, personal or multi)");
        const path = await init(deps, {
          mode,
          config: text(record, "config"),
          publicUrl: text(record, "public-url"),
        });
        deps.io.out(json ? pretty({ path, mode }) : `wrote ${path} (${mode} mode)`);
      });
    },
  });
}
