import { recordOf, type AdapterView } from "briefkasten";
import type { CommandDef } from "citty";
import { withConnection } from "./connect";
import type { Deps } from "./deps";
import { TARGET_ARGS, cliCommand, targetFlags, text } from "./ops";
import { guarded, pretty, table } from "./output";

/**
 * `briefkasten adapters [<adapter>]`: the adapters a target's sources can use, from its
 * `adapters.list`: one line each, or one adapter's setup (its docs, steps, secret, inputs,
 * events and samples).
 */

const SECRET_ORIGINS: Readonly<Record<AdapterView["secret"]["origin"], string>> = {
  generated: "made here: copy it into the provider",
  provider: "made by the provider: paste it here (source add --secret)",
  none: "none: the provider signs with its private key",
};

function details(adapter: AdapterView, out: (line: string) => void): void {
  out(`${adapter.id} (${adapter.name}, ${adapter.category}): ${adapter.form.description}`);
  if (adapter.docs !== "") {
    out(`  docs:    ${adapter.docs}`);
  }
  out(`  secret:  ${adapter.secret.label}, ${SECRET_ORIGINS[adapter.secret.origin]}`);
  const inputs = Object.keys(recordOf(adapter.inputs["properties"]));
  if (inputs.length > 0) {
    out(`  inputs:  ${inputs.join(", ")} (source add --option <name>=<value>)`);
  }
  if (adapter.events.length > 0) {
    out(`  events:  ${adapter.events.join(", ")}`);
  }
  for (const [index, step] of adapter.form.setup.entries()) {
    out(`  ${index + 1}. ${step}`);
  }
  for (const line of table(
    adapter.samples.map((sample) => [`  ${sample.event}`, sample.target ?? "", sample.title]),
  )) {
    out(line);
  }
}

export function adaptersCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: {
      name: "adapters",
      description: "The adapters a source can use, or one adapter's setup",
    },
    args: {
      ...TARGET_ARGS,
      adapter: { type: "positional", required: false, description: "One adapter, e.g. stripe" },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      const json = record["json"] === true;
      await guarded(deps.io, json, async () => {
        const wanted = text(record, "adapter");
        const { adapters } = await withConnection(deps, targetFlags(record), (connection) =>
          connection.caller.call("adapters.list", {}),
        );
        const found = adapters.find((each) => each.id === wanted);
        if (wanted !== undefined && found === undefined) {
          throw new Error(
            `the target has no adapter ${wanted} (it has: ${adapters.map((each) => each.id).join(", ")})`,
          );
        }
        if (json) {
          deps.io.out(pretty(found ?? { adapters }));
          return;
        }
        if (found !== undefined) {
          details(found, (line) => deps.io.out(line));
          return;
        }
        for (const line of table(adapters.map((each) => [each.id, each.name, each.category]))) {
          deps.io.out(line);
        }
      });
    },
  });
}
