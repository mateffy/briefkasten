import type { Action, ActionCaller, AdapterBinding, EventsTable } from "./adapter";
import { recordOf } from "./object";

/**
 * Runtime lookup of a source's actions. Actions come from the bindings the
 * adapter declared, so `adapters.github.call("createComment", …)` is
 * validated against that adapter's own input schema.
 */
export function actionCallers(
  bindings: readonly AdapterBinding<string, EventsTable>[],
): Readonly<Record<string, ActionCaller>> {
  const record: Record<string, ActionCaller> = {};
  for (const binding of bindings) {
    record[binding.id] ??= callerFor(bindings, binding.id);
  }
  return record;
}

function callerFor(
  bindings: readonly AdapterBinding<string, EventsTable>[],
  id: string,
): ActionCaller {
  const actions = new Map<string, Action>();
  for (const binding of bindings) {
    if (binding.id !== id) {
      continue;
    }
    for (const [name, action] of Object.entries(binding.actions)) {
      actions.set(name, action);
    }
  }
  const names = [...actions.keys()];
  return {
    names,
    async call(name, input): Promise<unknown> {
      const action = actions.get(name);
      if (action === undefined) {
        throw new Error(
          `briefkasten: unknown action "${name}" for source "${id}" (have: ${names.join(", ") || "none"})`,
        );
      }
      const args = recordOf(input.args);
      const parsed = action.inputSchema.safeParse(args);
      if (!parsed.success) {
        throw new Error(
          `briefkasten: invalid arguments for action "${name}": ${JSON.stringify(parsed)}`,
        );
      }
      return await action.run({ target: input.target, args: recordOf(parsed.data) });
    },
  };
}
