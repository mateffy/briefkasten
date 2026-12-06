import { BriefkastenError, recordOf } from "briefkasten";
import type { CommandDef } from "citty";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Deps } from "./deps";
import { cliCommand, text } from "./ops";
import { guarded, pretty } from "./output";

/**
 * `briefkasten skill`: the agent skill this CLI ships (`SKILL.md`). Without options it prints the
 * file as it is; `--install` saves it where Claude Code loads skills from
 * (`~/.claude/skills/briefkasten/SKILL.md`, or `--dir`), and `--path` says where that is.
 */

/** The folder the skill is installed into: `--dir`, or Claude Code's skills folder. */
export function skillDir(deps: Deps, dir: string | undefined): string {
  if (dir === undefined) {
    return join(deps.home, ".claude", "skills", "briefkasten");
  }
  return isAbsolute(dir) ? dir : join(deps.cwd, dir);
}

/** What `--install` did. */
export type Installed = "installed" | "unchanged" | "replaced";

async function readExisting(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Writes the skill to `<dir>/SKILL.md`, making the folders. A different file already there is
 * replaced only with `force`, or when the person says yes on a terminal; with no terminal it is
 * refused.
 */
export async function installSkill(
  deps: Deps,
  path: string,
  dir: string,
  force: boolean,
): Promise<Installed> {
  const existing = await readExisting(path);
  if (existing === deps.skill) {
    return "unchanged";
  }
  if (existing !== undefined && !force) {
    const answer = await deps.io.prompt(`${path} exists and differs. Overwrite it? [y/N] `);
    if (answer === undefined) {
      throw new BriefkastenError(
        "conflict",
        `${path} exists and differs; run with --force to overwrite it`,
      );
    }
    if (!/^y(es)?$/i.test(answer.trim())) {
      throw new BriefkastenError("conflict", `${path} exists and differs; left as it is`);
    }
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path, deps.skill);
  return existing === undefined ? "installed" : "replaced";
}

export function skillCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: {
      name: "skill",
      description: "Print the agent skill (SKILL.md); --install saves it for Claude Code",
    },
    args: {
      install: {
        type: "boolean",
        description: "Write it to ~/.claude/skills/briefkasten/SKILL.md (or --dir)",
      },
      dir: {
        type: "string",
        description: "The skill's folder (default ~/.claude/skills/briefkasten)",
      },
      force: { type: "boolean", description: "Overwrite a different SKILL.md without asking" },
      path: { type: "boolean", description: "Print where --install writes it" },
      json: { type: "boolean", description: "Print JSON (with --install or --path)" },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      const json = record["json"] === true;
      await guarded(deps.io, json, async () => {
        const dir = skillDir(deps, text(record, "dir"));
        const path = join(dir, "SKILL.md");
        if (record["path"] === true) {
          deps.io.out(json ? pretty({ path }) : path);
          return;
        }
        if (record["install"] !== true) {
          // The file ends in one newline, which `out` writes back.
          deps.io.out(deps.skill.replace(/\n$/, ""));
          return;
        }
        const status = await installSkill(deps, path, dir, record["force"] === true);
        if (json) {
          deps.io.out(pretty({ path, status }));
          return;
        }
        deps.io.out(
          status === "unchanged"
            ? `${path} is the current skill already`
            : `${status} the skill at ${path}`,
        );
      });
    },
  });
}
