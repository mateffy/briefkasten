import { recordOf } from "briefkasten";
import type { CommandDef } from "citty";
import type { Deps } from "./deps";
import { need, paramsOf, text, cliCommand } from "./ops";
import { guarded } from "./output";
import { loadModule } from "./run-command";

/**
 * `briefkasten action <adapter> <name>`: invokes an adapter's action (e.g. github's
 * `dispatchWorkflow`) as a `briefkasten.config.ts` configures it.
 */
export function actionCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "action", description: "Invoke an adapter action, e.g. github dispatchWorkflow" },
    args: {
      adapter: { type: "positional", description: "The adapter, e.g. github", required: false },
      name: {
        type: "positional",
        description: "The action, e.g. dispatchWorkflow",
        required: false,
      },
      address: { type: "string", description: 'The target address, e.g. "octo/repo"' },
      args: { type: "string", description: "The action's arguments as JSON" },
      config: { type: "string", description: "The config (default ./briefkasten.config.ts)" },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      await guarded(deps.io, true, async () => {
        const adapter = need(record, "adapter", "the adapter");
        const name = need(record, "name", "the action's name");
        const address = need(record, "address", "--address");
        const app = await loadModule(deps, text(record, "config"));
        const caller = app.actions[adapter];
        if (caller === undefined) {
          throw new Error(
            `no actions for adapter "${adapter}" (have: ${Object.keys(app.actions).join(", ")})`,
          );
        }
        const result = await caller.call(name, {
          target: address,
          args: paramsOf(text(record, "args")),
        });
        deps.io.out(JSON.stringify({ ok: true, result: result ?? null }));
      });
    },
  });
}
