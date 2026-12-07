import {
  BriefkastenError,
  READERS,
  recordOf,
  zodErrorSummary,
  type OperationId,
} from "briefkasten";
import { defineCommand, type ArgDef, type ArgsDef, type CommandDef } from "citty";
import { withConnection, type TargetFlags } from "./connect";
import type { Deps, Io } from "./deps";
import { guarded, pretty } from "./output";

/**
 * One way to turn a command into a management API call: a command names its operation and
 * which arguments and flags fill which input fields; `--params '<json>'` gives or overrides any
 * field (so an agent never needs a prompt), `--json` prints the answer as it came.
 */

export interface Field {
  /** The flag's or the positional argument's name. */
  readonly arg: string;
  /** The input field it fills; the argument's name by default. */
  readonly field?: string;
  readonly description: string;
  /**
   * `positional` an argument, `string` a flag, `boolean` a switch, `list` a flag that may repeat
   * (or carry commas), `options` a repeatable `key=value` flag that builds an object.
   */
  readonly kind: "positional" | "string" | "boolean" | "list" | "options";
}

export interface OpSpec {
  readonly name: string;
  readonly op: OperationId;
  readonly description: string;
  readonly fields?: readonly Field[];
  /** Input fields the command always sets, e.g. `rotateSecret: true`. */
  readonly fixed?: Readonly<Record<string, unknown>>;
  /** Fills defaults that depend on other fields. */
  readonly prepare?: (input: Readonly<Record<string, unknown>>) => Record<string, unknown>;
  /** The human output; indented JSON when absent. */
  readonly print?: (output: unknown, io: Io) => void;
}

/** The flags of every command that acts on a target. */
export const TARGET_ARGS = {
  target: {
    type: "string",
    description: "local, or an instance's URL (default: the current target)",
    valueHint: "target",
  },
  token: {
    type: "string",
    description: "A bearer token (default: BRIEFKASTEN_TOKEN, else the stored sign-in)",
  },
  config: {
    type: "string",
    description: "The local target's config file (default ./briefkasten.config.json)",
    valueHint: "path",
  },
  tenant: { type: "string", description: "Act on this tenant (an admin token, multi mode)" },
  json: { type: "boolean", description: "Print JSON" },
} as const satisfies ArgsDef;

const PARAMS: ArgDef = {
  type: "string",
  description: "The operation's input as JSON; overrides the flags",
  valueHint: "json",
};

/** A string argument, when given. */
export function text(args: Readonly<Record<string, unknown>>, name: string): string | undefined {
  const value = args[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A string argument the command cannot do without. */
export function need(args: Readonly<Record<string, unknown>>, name: string, label: string): string {
  const value = text(args, name);
  if (value === undefined) {
    throw new BriefkastenError("bad_request", `missing ${label}`);
  }
  return value;
}

/** The flags that pick and reach a target. */
export function targetFlags(args: Readonly<Record<string, unknown>>): TargetFlags {
  return {
    target: text(args, "target"),
    token: text(args, "token"),
    config: text(args, "config"),
    tenant: text(args, "tenant"),
  };
}

/** Every value of a flag that may repeat: `--filter a --filter=b`. */
export function repeated(rawArgs: readonly string[], name: string): string[] {
  const values: string[] = [];
  const flag = `--${name}`;
  // Set by a bare flag: the next argument is its value.
  let valueNext = false;
  for (const each of rawArgs) {
    if (valueNext) {
      values.push(each);
      valueNext = false;
    } else if (each === flag) {
      valueNext = true;
    } else if (each.startsWith(`${flag}=`)) {
      values.push(each.slice(flag.length + 1));
    }
  }
  return values;
}

/** A `key=value` option's value: JSON when it reads as JSON (`true`, `3`, `["a"]`), else text. */
function optionValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** `key=value` values of a repeated flag, as an object. */
export function optionsOf(values: readonly string[], flag: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const each of values) {
    const at = each.indexOf("=");
    if (at <= 0) {
      throw new BriefkastenError("bad_request", `--${flag} takes key=value, not ${each}`);
    }
    result[each.slice(0, at)] = optionValue(each.slice(at + 1));
  }
  return result;
}

/** `--params`: a JSON object, or a clear refusal. */
export function paramsOf(value: string | undefined): Record<string, unknown> {
  if (value === undefined) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new BriefkastenError("bad_request", "--params must be a JSON object");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BriefkastenError("bad_request", "--params must be a JSON object");
  }
  return recordOf(parsed);
}

/** The operation's input from the arguments, the flags and `--params`. */
export function inputOf(
  spec: OpSpec,
  args: Readonly<Record<string, unknown>>,
  rawArgs: readonly string[],
): Record<string, unknown> {
  const input: Record<string, unknown> = { ...spec.fixed };
  for (const field of spec.fields ?? []) {
    const key = field.field ?? field.arg;
    if (field.kind === "boolean") {
      if (typeof args[field.arg] === "boolean") {
        input[key] = args[field.arg];
      }
    } else if (field.kind === "list") {
      const values = repeated(rawArgs, field.arg).flatMap((each) => each.split(","));
      if (values.length > 0) {
        input[key] = values;
      }
    } else if (field.kind === "options") {
      const values = repeated(rawArgs, field.arg);
      if (values.length > 0) {
        input[key] = optionsOf(values, field.arg);
      }
    } else {
      const value = text(args, field.arg);
      if (value !== undefined) {
        input[key] = value;
      }
    }
  }
  const prepared = spec.prepare?.(input) ?? input;
  return { ...prepared, ...paramsOf(text(args, "params")) };
}

function argOf(field: Field): ArgDef {
  if (field.kind === "positional") {
    return { type: "positional", description: field.description, required: false };
  }
  if (field.kind === "boolean") {
    return { type: "boolean", description: field.description };
  }
  return { type: "string", description: field.description };
}

/** Calls an operation with an input, after checking it against the operation's schema. */
export async function invoke(
  deps: Deps,
  flags: TargetFlags,
  op: OperationId,
  input: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const parsed = READERS[op].readInput(input);
  if (!parsed.success) {
    throw new BriefkastenError("bad_request", zodErrorSummary(parsed.error));
  }
  return await withConnection(deps, flags, (connection) => connection.caller.call(op, parsed.data));
}

/** The arguments of a spec's command: the target flags, `--params`, and its fields. */
export function opArgs(spec: OpSpec): ArgsDef {
  const args: ArgsDef = { ...TARGET_ARGS, params: PARAMS };
  for (const field of spec.fields ?? []) {
    args[field.arg] = argOf(field);
  }
  return args;
}

/** Runs a spec's operation with the parsed arguments and prints the answer. */
export async function runOp(
  deps: Deps,
  spec: OpSpec,
  args: Readonly<Record<string, unknown>>,
  rawArgs: readonly string[],
): Promise<void> {
  const json = args["json"] === true;
  await guarded(deps.io, json, async () => {
    const output = await invoke(deps, targetFlags(args), spec.op, inputOf(spec, args, rawArgs));
    if (json || spec.print === undefined) {
      deps.io.out(pretty(output));
    } else {
      spec.print(output, deps.io);
    }
  });
}

/** A command made from a spec. */
/**
 * A command whose arguments are read by name, as a parent's subcommands hold it. Typed by the
 * general `ArgsDef`, which keeps citty's inferred argument types (and their optional members)
 * out of a command's signature.
 */
export function cliCommand(definition: CommandDef): CommandDef {
  return defineCommand(definition);
}

export function opCommand(deps: Deps, spec: OpSpec): CommandDef {
  return defineCommand({
    meta: { name: spec.name, description: spec.description },
    args: opArgs(spec),
    run: ({ args, rawArgs }) => runOp(deps, spec, recordOf(args), rawArgs),
  });
}
