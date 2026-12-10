import type { ArgsDef, CommandDef, CommandMeta, SubCommandsDef } from "citty";
import type { Deps } from "./deps";
import { cliCommand } from "./ops";
import { pretty } from "./output";

/**
 * `briefkasten commands`: every command, its flags and its subcommands, read from the command
 * definitions themselves, so a list made from it (the agent skill's check) cannot drift from the
 * CLI. `--json` prints it for machines; without, one line per command.
 */

export interface CatalogueArg {
  readonly name: string;
  readonly description: string;
}

export interface CatalogueFlag extends CatalogueArg {
  readonly type: "string" | "boolean";
}

export interface CatalogueCommand {
  readonly name: string;
  readonly description: string;
  readonly positionals: readonly CatalogueArg[];
  /**
   * The flags, without the dashes. A switch that is on by default, or that says what its negation
   * means, is listed by its negation too (`no-wait`, `no-ack`), the way it is given.
   */
  readonly flags: readonly CatalogueFlag[];
  readonly subcommands: readonly CatalogueCommand[];
}

export interface Catalogue {
  readonly version: string;
  /** Flags every command takes. */
  readonly globalFlags: readonly string[];
  readonly commands: readonly CatalogueCommand[];
}

type Resolvable<T> = T | Promise<T> | (() => T) | (() => Promise<T>);

async function meta(value: Resolvable<CommandMeta> | undefined): Promise<CommandMeta> {
  return (typeof value === "function" ? await value() : await value) ?? {};
}

async function args(value: Resolvable<ArgsDef> | undefined): Promise<ArgsDef> {
  return (typeof value === "function" ? await value() : await value) ?? {};
}

async function subCommands(value: Resolvable<SubCommandsDef> | undefined): Promise<SubCommandsDef> {
  return (typeof value === "function" ? await value() : await value) ?? {};
}

async function command(value: Resolvable<CommandDef>): Promise<CommandDef> {
  return typeof value === "function" ? await value() : await value;
}

/** A command's entry, with its subcommands', from its definition. */
export async function catalogueOf(name: string, definition: CommandDef): Promise<CatalogueCommand> {
  const described = await meta(definition.meta);
  const positionals: CatalogueArg[] = [];
  const flags: CatalogueFlag[] = [];
  for (const [arg, def] of Object.entries(await args(definition.args))) {
    const description = def.description ?? "";
    if (def.type === "positional") {
      positionals.push({ name: arg, description });
    } else if (def.type === "boolean") {
      flags.push({ name: arg, type: "boolean", description });
      if (def.default === true || def.negativeDescription !== undefined) {
        flags.push({
          name: `no-${arg}`,
          type: "boolean",
          description: def.negativeDescription ?? "",
        });
      }
    } else {
      flags.push({ name: arg, type: "string", description });
    }
  }
  const subcommands: CatalogueCommand[] = [];
  for (const [sub, def] of Object.entries(await subCommands(definition.subCommands))) {
    subcommands.push(await catalogueOf(sub, await command(def)));
  }
  return { name, description: described.description ?? "", positionals, flags, subcommands };
}

/** The whole CLI's catalogue, from its root command. */
export async function catalogue(root: CommandDef, version: string): Promise<Catalogue> {
  const entry = await catalogueOf("briefkasten", root);
  return { version, globalFlags: ["help", "version"], commands: entry.subcommands };
}

/** One line per command and subcommand, with its flags. */
export function catalogueLines(commands: readonly CatalogueCommand[], prefix = ""): string[] {
  return commands.flatMap((each) => {
    const name = `${prefix}${each.name}`;
    const flags = each.flags.map((flag) => `--${flag.name}`).join(" ");
    return [
      ...(each.subcommands.length === 0 ? [`${name}${flags === "" ? "" : `  ${flags}`}`] : []),
      ...catalogueLines(each.subcommands, `${name} `),
    ];
  });
}

/** The `commands` command, over the root it lists (given late: the root holds this command). */
export function commandsCommand(deps: Deps, root: () => CommandDef): CommandDef {
  return cliCommand({
    meta: {
      name: "commands",
      description: "List every command and its flags (--json: machine-readable)",
    },
    args: { json: { type: "boolean", description: "Print JSON" } },
    run: async ({ args: given }) => {
      const listed = await catalogue(root(), deps.version);
      if (given["json"] === true) {
        deps.io.out(pretty(listed));
        return;
      }
      for (const line of catalogueLines(listed.commands)) {
        deps.io.out(`briefkasten ${line}`);
      }
    },
  });
}
