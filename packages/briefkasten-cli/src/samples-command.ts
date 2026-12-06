import { recordOf } from "briefkasten";
import type { CommandDef } from "citty";
import { withConnection } from "./connect";
import type { Deps } from "./deps";
import { TARGET_ARGS, targetFlags, text, cliCommand } from "./ops";
import { guarded, pretty, table } from "./output";

/**
 * `briefkasten source samples [<adapter>]`: the sample deliveries `source test` can send, from
 * the target's `adapters.list`: one adapter's, or every adapter's.
 */
export function samplesCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "samples", description: "The sample events source test can send, per adapter" },
    args: {
      ...TARGET_ARGS,
      adapter: {
        type: "positional",
        required: false,
        description: "Only this adapter, e.g. github",
      },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      const json = record["json"] === true;
      await guarded(deps.io, json, async () => {
        const wanted = text(record, "adapter");
        const { adapters } = await withConnection(deps, targetFlags(record), (connection) =>
          connection.caller.call("adapters.list", {}),
        );
        const shown = adapters.filter((each) => wanted === undefined || each.id === wanted);
        if (shown.length === 0) {
          throw new Error(
            wanted === undefined
              ? "the target offers no adapters"
              : `the target has no adapter ${wanted} (it has: ${adapters.map((each) => each.id).join(", ")})`,
          );
        }
        if (json) {
          deps.io.out(pretty({ adapters: shown }));
          return;
        }
        for (const adapter of shown) {
          deps.io.out(`${adapter.id} (${adapter.name})`);
          for (const line of table(
            adapter.samples.map((sample) => [`  ${sample.event}`, sample.title]),
          )) {
            deps.io.out(line);
          }
        }
      });
    },
  });
}
